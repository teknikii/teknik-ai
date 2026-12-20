'use strict';
// Own-AI (no Core) mode for the `teknik` command. One backend for every command that works without a Core:
// packages/local-core (the same code the app runs in the browser) over packages/local-store (files in
// $TEKNIK_HOME/local), with the provider from the user's own-AI profile.
//
// The hook for commands (teknik chat, teknik ask, teknik chats, ...): `await clientFor(ctx)` returns the Core client
// for a Core profile and a LocalCore for an own-AI profile. Both have the same methods:
//   get(path) post(path, body) patch(path, body) del(path) request(method, path, body)
//   sse('POST', '/api/conversations/<id>/messages', {content, model?}, {signal}) -> async iterator of {event, data}
// with the Core's paths and answers (start, delta, reasoning, tool_call, tool_result, error, done), so a command is
// written once. `client.local` is true for the own-AI one. Paths a Core alone has throw exit 4 ("needs a Teknik Core").
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const crypto = require('crypto');
const { CliError, EXIT, needsCore } = require('../errors');
const { loadProviders } = require('../providers');
const { dirs } = require('../config');

// packages/local-core and packages/local-store sit next to packages/cli in the repo, and in vendor/ of an installed
// copy (the installer ships them like vendor/providers).
const ROOT = path.join(__dirname, '..');
const find = (name) => [path.join(ROOT, '..', name), path.join(ROOT, 'vendor', name)].find((d) => fs.existsSync(path.join(d, 'index.js')));

let coreMod = null;
async function loadLocalCore() {
  if (coreMod) return coreMod;
  const dir = find('local-core');
  if (!dir) throw new CliError('Own-AI mode is missing from this install of teknik (local-core). Reinstall it, or run it from a Teknik checkout.');
  coreMod = await import(pathToFileURL(path.join(dir, 'index.js')).href);
  return coreMod;
}

function localStoreModule() {
  const dir = find('local-store');
  if (!dir) throw new CliError('Own-AI mode is missing from this install of teknik (local-store). Reinstall it, or run it from a Teknik checkout.');
  return require(path.join(dir, 'index.js'));
}

// Path the OpenCode plugin's `store` option points at (teknik code in own-AI mode).
function storeModulePath() {
  const dir = find('local-store');
  return dir ? path.join(dir, 'index.js') : null;
}

const storeDir = (env = process.env) => path.join(dirs(env).data, 'local');

function openStore(env = process.env) { return localStoreModule().openStore(storeDir(env)); }

// The provider for streamChat from an own-AI profile ({name, provider:{preset, kind, base_url, model}, provider_key}).
function providerOf(name, prof, secrets = {}, presets = []) {
  const pv = prof.provider || {};
  const preset = presets.find((p) => p.id === pv.preset);
  return { id: name, name: (preset && preset.name) || pv.preset || name, kind: pv.kind || (preset && preset.kind) || 'openai',
    baseUrl: pv.base_url || '', apiKey: secrets.provider_key || '', model: pv.model || null, models: [] };
}

// The settings object local-core expects ({providers, activeProvider, settings}): every own-AI profile is a provider
// (so `--model <profile>::<model>` reaches another one), the active profile is the active provider, and settings
// (instructions, default model, tools) live in the store's settings.json, shared by all own-AI profiles.
function configAdapter({ config, profile, store, presets }) {
  const models = new Map();
  const build = () => {
    const c = config.load();
    const providers = [];
    for (const [n, p] of Object.entries(c.cli.profiles)) {
      if (p.kind !== 'local') continue;
      const pv = providerOf(n, p, c.creds.profiles[n] || {}, presets);
      pv.models = models.get(n) || [];
      providers.push(pv);
    }
    if (profile && !profile.name) { // a one-off profile with no name (not stored)
      providers.unshift({ ...providerOf('this', profile, profile, presets), models: models.get('this') || [] });
    }
    return { providers, activeProvider: profile ? profile.name || 'this' : null, settings: store.settings() };
  };
  return {
    load: build,
    update(fn) {
      const cfg = build();
      fn(cfg);
      for (const p of cfg.providers) if (Array.isArray(p.models) && p.models.length) models.set(p.id, p.models);
      store.updateSettingsFile((f) => { f.settings = { ...f.settings, ...cfg.settings }; });
      return cfg;
    },
  };
}

class LocalApiError extends CliError {
  constructor(message, status = 500, type = 'error') {
    const exit = type === 'not_available_locally' ? EXIT.needsCore : status === 400 && /no_provider|no_model/.test(type) ? EXIT.setup : EXIT.failed;
    super(message, { type, exit, status });
  }
}

// A Core-shaped client served on this computer.
class LocalCore {
  constructor({ backend, store, cfg, core, profile }) {
    this.local = true;
    this.base = 'local';
    this.backend = backend;
    this.store = store;
    this.cfg = cfg;
    this.core = core;
    this.profile = profile;
  }

  async request(method, p, body) {
    try { return await this.backend.request(method, p, body); } catch (e) {
      if (e && e.type === 'not_available_locally') throw needsCore(featureOf(p));
      throw e;
    }
  }
  get(p) { return this.request('GET', p); }
  post(p, body = {}) { return this.request('POST', p, body); }
  patch(p, body = {}) { return this.request('PATCH', p, body); }
  del(p) { return this.request('DELETE', p); }

  // Only the message stream exists locally. Events arrive as the model writes; the iterator ends after done/error.
  async *sse(method, p, body, opts = {}) {
    const m = String(p).split('?')[0].match(/^\/api\/conversations\/([^/]+)\/messages$/);
    if (method !== 'POST' || !m) throw needsCore(featureOf(p));
    const queue = []; let wake = null; let finished = false; let failure = null;
    const push = (ev) => { queue.push(ev); if (wake) { wake(); wake = null; } };
    const run = this.backend.streamMessage(decodeURIComponent(m[1]), body || {}, { signal: opts.signal, onEvent: (event, data) => push({ event, data }) })
      .catch((e) => { failure = e; })
      .finally(() => { finished = true; if (wake) { wake(); wake = null; } });
    for (;;) {
      if (queue.length) { yield queue.shift(); continue; }
      if (finished) break;
      await new Promise((r) => { wake = r; });
    }
    await run;
    if (failure) throw failure;
  }

  exportAll() { return this.backend.exportAll(); }
  importAll(data) { return this.backend.importAll(data); }
}

// What a path is, for the "needs a Teknik Core" message.
function featureOf(p) {
  const s = String(p || '');
  const table = [[/\/api\/images|generate_image/, 'Images'], [/\/api\/audio/, 'Voice'], [/web_search|fetch_url|\/api\/search/, 'Web search'],
    [/\/api\/crew/, 'Crew'], [/\/api\/schedules/, 'Schedules'], [/\/api\/connect/, 'Connectors'], [/\/api\/approvals/, 'Approvals'],
    [/\/api\/engines/, 'Computers'], [/\/api\/keys/, 'API keys'], [/\/api\/cloud/, 'Core backups']];
  for (const [re, name] of table) if (re.test(s)) return name;
  return 'That';
}

// Opens own-AI mode for a resolved profile (config.require()). profile.kind must be 'local', unless anyProfile is
// set: then the store opens for any profile (sync, export and import work on the store without a provider).
async function openLocal({ config, profile, env = process.env, anyProfile = false }) {
  if (!profile || profile.kind !== 'local') {
    if (!anyProfile) throw new CliError('Own-AI mode needs an own-AI profile. Run `teknik setup --own-ai`.', { type: 'not_set_up', exit: EXIT.setup });
    profile = null;
  }
  const [providers, core] = await Promise.all([loadProviders(), loadLocalCore()]);
  const store = openStore(env);
  const cfg = configAdapter({ config, profile, store, presets: providers.PRESETS || [] });
  const backend = core.createLocalBackend({ store, config: cfg, streamChat: providers.streamChat, listModels: providers.listModels,
    ApiError: LocalApiError, uuid: () => crypto.randomUUID() });
  return new LocalCore({ backend, store, cfg, core, profile });
}

// The hook: the right client for this run's profile.
async function clientFor(ctx, opts = {}) {
  const profile = ctx.config.require(ctx.flags && ctx.flags.profile);
  if (profile.kind === 'local') return openLocal({ config: ctx.config, profile, env: ctx.env });
  return require('../core').forProfile(profile, opts);
}

module.exports = { clientFor, openLocal, openStore, storeDir, storeModulePath, loadLocalCore, LocalCore, configAdapter, providerOf, featureOf };
