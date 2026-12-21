'use strict';
// Permission modes in Core (docs/plans/permission-modes.md). The decision itself lives in packages/permissions (an ES
// module shared with the app, the Code view and the terminal); this loads it and answers where a conversation's mode
// comes from: a chat in a project uses the project's mode, a chat outside one its own (meta.permission_mode), else
// the owner's default (Settings > Permissions, Auto unless changed).
const db = require('./db');

// The same ids as packages/permissions MODES (test/permission-modes-core.test.js checks they match).
const MODE_IDS = ['ask', 'edits', 'auto', 'plan', 'bypass'];
const DEFAULT_MODE = 'auto';
const isMode = (m) => typeof m === 'string' && MODE_IDS.includes(m);

let lib = null;
const ready = import('../packages/permissions/index.js').then((m) => { lib = m; return m; });
async function load() { return lib || ready; }

// {mode, source: 'project' | 'chat' | 'default', project_id}
async function modeFor(conv, settings) {
  const fallback = (settings && settings.permissions && isMode(settings.permissions.default_mode)) ? settings.permissions.default_mode : DEFAULT_MODE;
  if (conv && conv.project_id) {
    const r = await db.query('SELECT permission_mode FROM projects WHERE id = $1', [conv.project_id]);
    const m = r.rows[0] && r.rows[0].permission_mode;
    return isMode(m) ? { mode: m, source: 'project', project_id: conv.project_id } : { mode: fallback, source: 'default', project_id: conv.project_id };
  }
  const m = conv && conv.meta && conv.meta.permission_mode;
  return isMode(m) ? { mode: m, source: 'chat', project_id: null } : { mode: fallback, source: 'default', project_id: null };
}

// Sets a conversation's mode where it lives: on its project when it has one, else on the chat. Returns modeFor().
async function setModeFor(conv, mode, settings) {
  if (!isMode(mode)) throw Object.assign(new Error(`permission mode is one of ${MODE_IDS.join(', ')}`), { status: 400, type: 'invalid_request' });
  if (conv.project_id) await db.query('UPDATE projects SET permission_mode = $2, updated_at = now() WHERE id = $1', [conv.project_id, mode]);
  else {
    const r = await db.query(`UPDATE conversations SET meta = COALESCE(meta, '{}'::jsonb) || jsonb_build_object('permission_mode', $2::text) WHERE id = $1 RETURNING meta`, [conv.id, mode]);
    conv.meta = r.rows[0] ? r.rows[0].meta : { ...(conv.meta || {}), permission_mode: mode };
  }
  return modeFor(conv, settings);
}

// Auto with settings.permissions.model_check: a command the rules could not place goes to the Quick model, alone
// (never the conversation), and runs only when it answers exactly SAFE. Any error or doubt keeps the question.
async function modelCheck(userId, command, root, { signal } = {}) {
  const P = await load();
  const upstream = require('./upstream');
  try {
    const timeout = AbortSignal.timeout(15000);
    const up = await upstream.send('/v1/chat/completions', { model: 'quick', messages: P.modelCheckMessages(command, { root }), stream: false, max_tokens: 5, temperature: 0 },
      signal || timeout, { userId });
    if (up.status >= 400) return false;
    let body = ''; for await (const ch of up.body) body += Buffer.from(ch).toString('utf8');
    const j = JSON.parse(body);
    return P.modelCheckSafe(j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content);
  } catch { return false; }
}

// Browser and computer steps (Phase 18). Their own rules (core/browser.js classify, core/browser-endpoint.js gate) know
// what the permission library cannot see: a site not visited yet, a control that submits, a password or card field,
// a browser to download first. base: {needs, reason, sensitive, install}. The mode then decides:
//   password, card or payment: always asks, in every mode (Bypass too); Plan refuses.
//   Plan: reads pages, looks at the screen and opens pages; anything that acts is refused.
//   Bypass: everything else runs.
//   Auto: asks only where the step's own rules ask (new site, submit, download).
//   Ask and Accept edits: asks where either asks (so every click, type and computer action).
function handsDecision(P, mode, name, args, base = {}) {
  const sensitive = base.sensitive ? (/card/i.test(base.reason || '') ? 'card' : /pay|buy|order/i.test(base.reason || '') ? 'payment' : 'password') : undefined;
  const v = P.explain(mode, { tool: name, args: args || {} }, sensitive ? { sensitive } : {});
  const ask = (reason) => ({ ...v, decision: 'ask', reason: reason || v.reason });
  if (v.category === 'browser-sensitive') return v;
  if (mode === 'plan') return v.decision === 'deny' ? v : base.install ? ask(base.reason) : v;
  if (mode === 'bypass') return { ...v, decision: 'allow', reason: 'Bypass' };
  if (mode === 'auto') return base.needs ? ask(base.reason) : { ...v, decision: 'allow' };
  return base.needs || v.decision === 'ask' ? ask(base.needs ? base.reason : v.reason) : v;
}

module.exports = { handsDecision, modelCheck, MODE_IDS, DEFAULT_MODE, isMode, load, ready, modeFor, setModeFor };
