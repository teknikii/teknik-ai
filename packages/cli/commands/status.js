'use strict';
// teknik status / whoami: which profile is in use, whether the Core answers and who you are there, the computers
// joined to it (with the same no-sandbox warning the app shows), and Teknik Core on this computer when installed.
const fs = require('fs');
const path = require('path');
const { forProfile, CoreError } = require('../core');
const { dirs } = require('../config');
const { EXIT, notSetUp } = require('../errors');
const { computerModels } = require('../lib/model-count');

// Teknik Core installed on this computer (node/teknik-engine.js keeps engine.json, or node.json before the rename).
function thisComputer(env) {
  const dir = dirs(env).config;
  const file = env.TEKNIK_ENGINE_CONFIG || [path.join(dir, 'engine.json'), path.join(dir, 'node.json')].find((f) => fs.existsSync(f));
  if (!file || !fs.existsSync(file)) return null;
  let c = {};
  try { c = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return { core_installed: true, error: `${file} is not valid JSON` }; }
  const backend = String(c.backend || 'http://127.0.0.1:8080').replace(/\/+$/, '');
  return { core_installed: true, name: c.name || null, joined: c.core || null, endpoint: `${backend}/v1` };
}

function computers(st) {
  return ((st && (st.engines || st.nodes)) || []).map((n) => ({
    name: n.name, version: n.version || null, models: computerModels(n).count, // model files, not roles (lib/model-count.js)
    workspace: (n.capabilities && n.capabilities.workspace) || null,
    sandbox: (n.capabilities && n.capabilities.sandbox) || null,
  }));
}

const status = {
  name: 'status',
  summary: 'Show the profile in use, the Core, your computers and this computer',
  usage: 'teknik status [--profile <name>]',
  flags: {},
  features: ['status.sandbox-warning', 'computer.endpoint'],
  async run(ctx) {
    const { config, flags, env } = ctx;
    const p = config.active(flags.profile);
    const here = thisComputer(env);
    if (!p) {
      if (here) ctx.note(`Teknik Core runs on this computer (local AI endpoint ${here.endpoint}).`);
      throw notSetUp();
    }
    const out = { profile: p.name, kind: p.kind, one_off: !!p.oneOff, profiles: config.profileNames(), this_computer: here };
    if (p.kind === 'local') {
      out.provider = p.provider || null;
      out.key_set = !!p.provider_key;
      out.needs_core = ['web search', 'images', 'voice', 'Crew', 'schedules', 'connectors'];
      return out;
    }
    out.core = p.core;
    out.signed_in = !!p.api_key;
    out.scopes = p.scopes === undefined ? null : p.scopes;
    out.key_id = p.key_id === undefined ? null : p.key_id;
    if (!p.api_key) { ctx.exitCode = EXIT.setup; out.reachable = null; out.warnings = [`Not signed in. Run \`teknik login${p.name ? ` --profile ${p.name}` : ''}\`.`]; return out; }
    const core = forProfile(p, { timeoutMs: 15000 });
    try {
      const me = await core.get('/api/me');
      out.reachable = true;
      out.user = (me.user && me.user.name) || null;
    } catch (e) {
      if (!(e instanceof CoreError)) throw e;
      out.reachable = e.type !== 'unreachable';
      out.error = { message: e.message, type: e.type, code: e.exit, status: e.status || null };
      ctx.exitCode = e.exit;
      return out;
    }
    const warnings = [];
    try {
      const st = await core.get('/api/status');
      out.version = st.version || null;
      out.default_model = st.default_model || null;
      out.models = (st.models || []).filter((m) => m.available !== false).length;
      out.features = st.features || null;
      out.computers = computers(st);
      for (const c of out.computers) if (c.sandbox === 'none') warnings.push(`${c.name}: no sandbox. Hands-on commands run with your full user access. See docs/security.md (pc-sandbox) to turn it on.`);
    } catch (e) {
      if (!(e instanceof CoreError)) throw e;
      out.status_error = { message: e.message, type: e.type, status: e.status || null };
    }
    out.warnings = warnings;
    return out;
  },
  human(r, ctx) {
    const { paint, render } = ctx;
    const pairs = [['Profile', r.one_off ? 'TEKNIK_CORE (this run only)' : `${r.profile}${r.profiles.length > 1 ? `  (of ${r.profiles.join(', ')})` : ''}`]];
    if (r.kind === 'local') {
      pairs.push(['Uses', 'your own AI']);
      pairs.push(['Provider', r.provider ? `${r.provider.preset || 'custom'} at ${r.provider.base_url}` : 'not set']);
      pairs.push(['Model', (r.provider && r.provider.model) || 'not chosen']);
      pairs.push(['API key', r.key_set ? 'saved' : 'none']);
    } else {
      pairs.push(['Core', r.core]);
      if (r.reachable === false) pairs.push(['Reachable', paint.red('no')]);
      if (r.user) pairs.push(['Signed in as', `${r.user}${r.scopes ? ` (${r.scopes.join(', ')})` : ' (full access)'}`]);
      else if (!r.signed_in) pairs.push(['Signed in', paint.yellow('no')]);
      if (r.error) pairs.push(['Problem', paint.red(r.error.message)]);
      if (r.version) pairs.push(['Core version', r.version]);
      if (r.models !== undefined) pairs.push(['Models', `${r.models}${r.default_model ? ` (default ${r.default_model})` : ''}`]);
      if (r.computers) pairs.push(['Computers', r.computers.length ? r.computers.map((c) => c.name).join(', ') : 'none online']);
    }
    if (r.this_computer) pairs.push(['This computer', `Teknik Core installed${r.this_computer.endpoint ? `, local AI endpoint ${r.this_computer.endpoint}` : ''}`]);
    const lines = [render.kv(pairs, paint)];
    for (const w of r.warnings || []) lines.push(paint.yellow(`Warning: ${w}`));
    if (r.kind === 'local') lines.push(paint.dim(`Needs a Teknik Core: ${r.needs_core.join(', ')}.`));
    return lines.join('\n');
  },
};

const whoami = {
  name: 'whoami',
  summary: 'Show who you are signed in as',
  usage: 'teknik whoami [--profile <name>]',
  flags: {},
  features: ['settings.account'],
  async run(ctx) {
    const p = ctx.config.require(ctx.flags.profile);
    if (p.kind === 'local') return { profile: p.name, kind: 'local', user: null, core: null };
    const me = await forProfile(p).get('/api/me');
    return { profile: p.name, kind: 'core', core: p.core, user: (me.user && me.user.name) || null, via: me.via || null, scopes: p.scopes === undefined ? null : p.scopes };
  },
  human(r) {
    if (r.kind === 'local') return `Profile "${r.profile}" uses your own AI; there is no account.`;
    return `${r.user || 'unknown'} on ${r.core}`;
  },
};

module.exports = [status, whoami];
module.exports.thisComputer = thisComputer;
