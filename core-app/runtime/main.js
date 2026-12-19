#!/usr/bin/env node
'use strict';
// Teknik Core desktop runtime. Started by the Tauri shell as a Node sidecar (or by hand for development):
//   node core-app/runtime/main.js --data <user data dir> [--resources <folder with core/ app/ node/ ...>]
// It runs:
//   - the engine (llama.cpp + llama-swap) and the local AI endpoint
//   - in "local" mode: Teknik Core itself (embedded PGlite database), with this computer's model runtime linked to it
//   - in "attach" mode: this computer joins another Teknik Core on a server (paired by code) and runs its models
//   - a control API for the dashboard and tray (127.0.0.1, per-run token)
// Shell protocol: JSON lines. stdout: {"event":"ready",...} {"event":"status","text":...} {"event":"open","url":...}
//                 stdin:  {"cmd":"start"|"stop"|"restart"|"open"|"quit"}
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');

function arg(name, def) { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : def; }
const RES = path.resolve(arg('resources', path.join(__dirname, '..', '..')));
const DATA = path.resolve(arg('data', process.env.TEKNIK_CORE_DATA || path.join(os.homedir(), '.teknik-core')));

const hardware = require('./engine/hardware');
const catalog = require('./engine/catalog');
const { Engine } = require('./engine/manager');
const { createSettings } = require('./settings');
const { createProxy } = require('./proxy');
const { createControl } = require('./control');

const emit = (obj) => { try { process.stdout.write(`${JSON.stringify(obj)}\n`); } catch { /* shell gone */ } };

class App extends EventEmitter {
  constructor(opts = {}) {
    super();
    this.data = opts.data || DATA;
    this.res = opts.resources || RES;
    this.settings = createSettings(this.data);
    this.hw = opts.hw || hardware.detect();
    this.stats = { lastTps: null, lastPromptTps: null, tokensOut: 0, requests: 0, lastAt: null };
    this.engine = new Engine({ dataDir: this.data, hw: this.hw, settings: () => this.settings.get(), saveSettings: (p) => this.settings.patch(p),
      swapPort: opts.swapPort || this.settings.get().swapPort, binDir: opts.binDir, releases: opts.releases });
    this.proxy = createProxy({ engine: this.engine, settings: () => this.settings.get(), stats: this.stats });
    this.workspace = opts.workspace || path.join(os.homedir(), 'TeknikWork');
    this.core = null; this.node = null; this.coreUrl = null;
    this.engine.on('state', (st) => {
      this.pushStatus();
      // Tell the Core right away which models this computer now serves (instead of the 30 s refresh).
      if (this.node && (st.status === 'running' || st.status === 'stopped')) this.node.refreshModels().catch(() => {});
    });
    this.engine.on('models', () => { if (this.node) this.node.refreshModels().catch(() => {}); });
  }

  log(m) { this.engine.log(m); }

  async init() {
    this.internalPort = await this.proxy.listenInternal();
    this.endpoint = await this.proxy.applyPublic().catch((e) => { this.log(`local AI endpoint not started: ${e.message}`); return null; });
    const s = this.settings.get();
    if (s.mode === 'local') await this.startLocalCore();
    if (s.mode === 'attach' && s.attach.token) this.startNodeLink(s.attach.core, s.attach.token);
    if (s.mode && s.engine.autoStart && this.engine.installed().length) this.engine.start().catch((e) => this.log(`engine: ${e.message}`));
  }

  // ---------- local Core ----------
  async startLocalCore() {
    if (this.core) return;
    const s = this.settings.get();
    const host = s.core.lan ? '0.0.0.0' : '127.0.0.1';
    const lanIp = Object.values(os.networkInterfaces()).flat().find((i) => i && i.family === 'IPv4' && !i.internal);
    Object.assign(process.env, {
      TEKNIK_DB: 'pglite', TEKNIK_PGLITE_DIR: path.join(this.data, 'db'), TEKNIK_FILES_DIR: path.join(this.data, 'files'),
      TEKNIK_ENV_FILE: path.join(this.data, 'core.env'), TEKNIK_HOST: host, TEKNIK_PORT: String(s.core.port),
      TEKNIK_PUBLIC_URL: s.core.lan && lanIp ? `http://${lanIp.address}:${s.core.port}` : `http://127.0.0.1:${s.core.port}`,
      TEKNIK_DESKTOP_SECRET: this.desktopSecret || (this.desktopSecret = crypto.randomBytes(32).toString('base64url')),
    });
    const C = (m) => require(path.join(this.res, 'core', m));
    const config = C('config.js');
    if (C('secrets.js').ensureSecretKey()) this.log('created the encryption key for this Core');
    C('push.js').ensureVapidKeys();
    const db = C('db.js');
    const applied = await db.migrate();
    if (applied.length) this.log(`database ready (${applied.length} migrations)`);
    const auth = C('auth.js');
    await auth.ensureUser('owner');
    const server = C('server.js').createServer();
    await C('schedules.js').start();
    try { C('connectors/watchers.js').start(); } catch (e) { this.log(`watchers: ${e.message}`); }
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(config.port, config.host, resolve); });
    this.core = { server, db, auth, C };
    this.coreUrl = `http://127.0.0.1:${s.core.port}`;
    this.log(`Teknik Core running at ${this.coreUrl}${s.core.lan ? ` (and ${process.env.TEKNIK_PUBLIC_URL} on your network)` : ''}`);
    // This computer is the Core's node: reuse a saved token, or make one.
    let tok = s.localNodeToken;
    const valid = tok && (await db.query('SELECT 1 FROM node_tokens WHERE hash = $1 AND revoked_at IS NULL', [auth.sha256(tok)])).rowCount;
    if (!valid) { tok = await auth.createNodeToken(`${os.hostname()} (this computer)`); this.settings.patch({ localNodeToken: tok }); }
    this.startNodeLink(this.coreUrl, tok);
  }

  async stopLocalCore() {
    if (!this.core) return;
    const { server, db, C } = this.core; this.core = null;
    try { C('schedules.js').stop(); } catch { /* ok */ }
    try { C('connectors/watchers.js').stop(); } catch { /* ok */ }
    try { C('nodes.js').closeAll(); } catch { /* ok */ }
    await new Promise((r) => { server.close(() => r()); server.closeAllConnections?.(); });
    await db.pool.end().catch(() => {});
  }

  // ---------- node link (local Core or a server Core) ----------
  startNodeLink(core, token) {
    if (this.node) this.node.stop();
    const { startNode } = require(path.join(this.res, 'node', 'teknik-engine.js'));
    const s = this.settings.get();
    this.node = startNode({ core: core.replace(/\/$/, ''), token, backend: `http://127.0.0.1:${this.internalPort}`, name: s.mode === 'attach' ? s.attach.name : `${os.hostname()} (this computer)`,
      workspace: this.workspace, tools: true, sandbox: 'auto', mcp: true }, { onStatus: () => this.pushStatus() });
  }

  // ---------- setup ----------
  async setupLocal() {
    this.settings.patch({ mode: 'local' });
    await this.startLocalCore();
    this.emit('changed');
    return this.snapshot();
  }

  async setupAttach({ core, code, name }) {
    let url;
    try { url = new URL(/^https?:\/\//.test(core || '') ? core : `https://${core}`); } catch { throw Object.assign(new Error('that server address is not valid'), { status: 400 }); }
    const base = url.origin;
    const r = await fetch(`${base}/api/nodes/pair`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, name: name || os.hostname() }), signal: AbortSignal.timeout(15000) })
      .catch((e) => { throw Object.assign(new Error(`could not reach ${base}: ${e.message}`), { status: 502 }); });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(j.error ? j.error.message : `pairing failed (HTTP ${r.status})`), { status: r.status === 401 ? 400 : r.status });
    await this.stopLocalCore();
    this.settings.patch({ mode: 'attach', attach: { core: base, token: j.token, name: j.name } });
    this.startNodeLink(base, j.token);
    this.emit('changed');
    return this.snapshot();
  }

  async disconnect() {
    if (this.node) { this.node.stop(); this.node = null; }
    this.settings.patch({ mode: null, attach: { ...this.settings.get().attach, token: null } });
    this.emit('changed');
    return this.snapshot();
  }

  async setPassword(pw) {
    if (!this.core) throw Object.assign(new Error('only for a Core running on this computer'), { status: 400 });
    if (!pw || String(pw).length < 10) throw Object.assign(new Error('use at least 10 characters'), { status: 400 });
    await this.core.auth.setPassword('owner', String(pw));
    return { ok: true };
  }

  async updateSettings(b) {
    const s = this.settings.get();
    const next = {};
    if (b.endpoint) next.endpoint = { ...s.endpoint, ...pick(b.endpoint, ['enabled', 'lan', 'requireKey', 'port']) };
    if (b.endpoint && b.endpoint.newKey) next.endpoint.key = `tke_${crypto.randomBytes(18).toString('base64url')}`;
    if (b.engine) next.engine = { ...s.engine, ...pick(b.engine, ['autoStart', 'backend']) };
    if (b.core) next.core = { ...s.core, ...pick(b.core, ['lan', 'port']) };
    if (b.tuning && typeof b.tuning === 'object') next.tuning = { ...s.tuning, ...b.tuning };
    if (b.roles && typeof b.roles === 'object') next.roles = { ...s.roles, ...b.roles };
    if (b.autostartAsked !== undefined) next.autostartAsked = !!b.autostartAsked;
    this.settings.patch(next);
    if (next.endpoint) this.endpoint = await this.proxy.applyPublic().catch((e) => { this.log(`local AI endpoint: ${e.message}`); return null; });
    if ((next.tuning || next.roles || (next.engine && 'backend' in b.engine)) && this.engine.state.status === 'running') await this.engine.restart();
    return this.snapshot();
  }

  async openUrl() {
    const s = this.settings.get();
    if (s.mode === 'attach') return s.attach.core;
    if (!this.core) return null;
    return `${this.coreUrl}/api/auth/desktop?t=${encodeURIComponent(this.core.C('api/desktop.js').makeToken(this.desktopSecret))}`;
  }

  // ---------- status ----------
  snapshot() {
    const s = this.settings.get();
    const roles = this.engine.roles();
    const live = hardware.live(hardware.realSys, this.hw);
    const ep = this.endpoint;
    const lanIp = Object.values(os.networkInterfaces()).flat().find((i) => i && i.family === 'IPv4' && !i.internal);
    return {
      version: require(path.join(__dirname, '..', 'package.json')).version,
      mode: s.mode, hardware: this.hw, live, engine: { ...this.engine.state, installed: this.engine.engineInstalled() },
      models: { installed: this.engine.installed(), default: roles.main, roles, recommended: catalog.recommend(this.hw) },
      speed: { ...this.stats },
      core: s.mode === 'local' ? { url: this.coreUrl, running: !!this.core, lan: s.core.lan, lanUrl: s.core.lan && lanIp ? `http://${lanIp.address}:${s.core.port}` : null } : null,
      attach: s.mode === 'attach' ? { core: s.attach.core, name: s.attach.name } : null,
      node: this.node ? this.node.status() : null,
      endpoint: { enabled: s.endpoint.enabled, lan: s.endpoint.lan, requireKey: s.endpoint.requireKey, key: s.endpoint.key,
        url: ep ? `http://127.0.0.1:${ep.port}/v1` : null, lanUrl: ep && ep.host === '0.0.0.0' && lanIp ? `http://${lanIp.address}:${ep.port}/v1` : null },
      settings: { autoStart: s.engine.autoStart, backend: s.engine.backend, tuning: s.tuning, ports: { core: s.core.port, endpoint: s.endpoint.port }, autostartAsked: s.autostartAsked },
    };
  }

  statusText() {
    const st = this.engine.state.status;
    const main = this.engine.roles().main;
    // The Main model may not be in the curated catalog (Hugging Face pick, adopted file): fall back to its id.
    const name = main ? ((catalog.byId(main) || {}).name || main) : 'no model';
    if (st === 'running') return `Running: ${name}${this.stats.lastTps ? `, ${this.stats.lastTps} tok/s` : ''}`;
    if (st === 'starting') return `Starting ${name}...`;
    if (st === 'error') return 'AI stopped with an error';
    return 'AI is stopped';
  }
  pushStatus() {
    // A status line must never take the runtime down (it once crash-looped on an unknown model id).
    let text = 'Teknik Core';
    try { text = this.statusText(); } catch (e) { this.log(`status: ${e.message}`); }
    emit({ event: 'status', text, state: this.engine.state.status });
  }

  async shutdown() {
    if (this.node) this.node.stop();
    await this.engine.stop().catch(() => {});
    await this.stopLocalCore().catch(() => {});
    this.proxy.close();
  }
}

function pick(o, keys) { const out = {}; for (const k of keys) if (o && k in o) out[k] = o[k]; return out; }

async function main() {
  const app = new App();
  const control = createControl(app);
  const controlPort = await control.listen(Number(arg('control-port', 0)));
  await app.init();
  emit({ event: 'ready', control: `http://127.0.0.1:${controlPort}`, token: control.token, data: app.data });
  app.pushStatus();
  // Commands from the tray (one JSON object per line on stdin).
  let buf = '';
  process.stdin.on('data', async (c) => {
    buf += c; let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      let m; try { m = JSON.parse(line); } catch { continue; }
      try {
        if (m.cmd === 'start' || m.cmd === 'stop' || m.cmd === 'restart') await app.engine[m.cmd]();
        else if (m.cmd === 'open') emit({ event: 'open', url: await app.openUrl() });
        else if (m.cmd === 'quit') { await app.shutdown(); process.exit(0); }
      } catch (e) { app.log(`${m.cmd}: ${e.message}`); app.pushStatus(); }
    }
  });
  process.stdin.on('end', async () => { await app.shutdown(); process.exit(0); }); // the shell went away
  const stop = async () => { await app.shutdown(); process.exit(0); };
  process.on('SIGTERM', stop); process.on('SIGINT', stop);
}

if (require.main === module) main().catch((e) => { emit({ event: 'fatal', message: e.message }); console.error(e); process.exit(1); });
module.exports = { App };
