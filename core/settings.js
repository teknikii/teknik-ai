'use strict';
const db = require('./db');
// history: how a chat's earlier messages go to the model. recent = how many of the newest messages are sent
// word for word (0 = all of them); summarize = older ones are replaced by a rolling summary made by the Quick
// model (off: they are left out). Tool approvals are always sent word for word.
const HISTORY_DEFAULTS = { recent: 0, summarize: false };
// permissions (docs/plans/permission-modes.md): default_mode for chats outside a project and projects that never
// picked one; model_check asks the Quick model about commands Auto's rules cannot place; bypass_ok is set once the
// owner has read the Bypass warning (Shift+Tab only cycles into Bypass after that).
const PERMISSIONS_DEFAULTS = { default_mode: 'auto', model_check: false, bypass_ok: false };
const PERMISSION_MODES = ['ask', 'edits', 'auto', 'plan', 'bypass'];
const DEFAULTS = { instructions: '', auto_approve: [], default_model: 'main', aliases: {}, history: HISTORY_DEFAULTS, default_computer: null, share_computer_models: true, permissions: PERMISSIONS_DEFAULTS, browser_sites: [] };
// Old role ids saved before the 2026-12 rename read as the new ones.
const OLD_ROLE = { teknik: 'main', 'teknik-code': 'coder', 'teknik-fast': 'quick' };
const APPROVABLE = ['pc_shell', 'pc_write_file'];
// A computer name (contracts section 31): conversations.meta.computer, settings.default_computer, `<tool>@<name>`.
const { COMPUTER_NAME } = require('./computer-name');
// An auto_approve entry: `pc_shell` (every computer) or `pc_shell@vps` (only that computer).
function approvable(entry) {
  if (typeof entry !== 'string') return false;
  const at = entry.indexOf('@');
  if (at < 0) return APPROVABLE.includes(entry);
  return APPROVABLE.includes(entry.slice(0, at)) && COMPUTER_NAME.test(entry.slice(at + 1));
}
// browser_sites (Phase 18): hosts where the browser_* tools act without asking (a new-site visit, a submit button).
// A password or card field still asks. Lower-case host names, a subdomain counts as its site.
const SITE = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;
function cleanSite(v) { const h = String(v || '').trim().toLowerCase().replace(/^\*\./, '').replace(/\.$/, ''); return SITE.test(h) ? h : null; }
// Whether a call of `tool` on computer `computer` (or null) runs without asking.
function autoApproved(s, tool, computer) {
  const list = (s && s.auto_approve) || [];
  return list.includes(tool) || (!!computer && list.includes(`${tool}@${computer}`));
}

// share_computer_models (owner only, contracts section 31): while true, the computers of the Core's owner
// (TEKNIK_OWNER) serve their models to every user of this Core. Kept here so model routing can read it at once:
// {ownerId, share}, read on first use and updated by patch(). Not read yet: null (routing then shares nothing).
const ownerName = () => process.env.TEKNIK_OWNER || 'owner';
let sharing = null;
async function modelSharing() {
  if (sharing && sharing.ownerId !== null) return sharing;
  const r = await db.query('SELECT id, settings FROM users WHERE name = $1', [ownerName()]);
  const row = r.rows[0];
  sharing = { ownerId: row ? String(row.id) : null, share: !(row && row.settings && row.settings.share_computer_models === false) };
  return sharing;
}
const modelSharingNow = () => sharing;

async function get(userId) {
  if (!sharing) await modelSharing().catch(() => {});
  const r = await db.query('SELECT settings FROM users WHERE id = $1', [userId]);
  const out = { ...DEFAULTS, ...(r.rows[0] ? r.rows[0].settings : {}) };
  out.history = { ...HISTORY_DEFAULTS, ...(out.history || {}) };
  out.permissions = { ...PERMISSIONS_DEFAULTS, ...(out.permissions || {}) };
  if (OLD_ROLE[out.default_model]) out.default_model = OLD_ROLE[out.default_model];
  if (out.aliases) {
    // Mappings saved under old role names show under the new role id.
    const a = { ...out.aliases };
    for (const [old, role] of Object.entries(OLD_ROLE)) if (a[old] && !a[role]) { a[role] = a[old]; delete a[old]; }
    out.aliases = a;
  }
  return out;
}

async function patch(userId, body) {
  const cur = await get(userId);
  const next = { ...cur };
  if (typeof body.instructions === 'string') next.instructions = body.instructions.slice(0, 8000);
  if (Array.isArray(body.auto_approve)) next.auto_approve = [...new Set(body.auto_approve.filter(approvable))];
  if (Array.isArray(body.browser_sites)) next.browser_sites = [...new Set(body.browser_sites.map(cleanSite).filter(Boolean))].slice(0, 500);
  if ('default_computer' in body) {
    const v = body.default_computer;
    if (v !== null && (typeof v !== 'string' || !COMPUTER_NAME.test(v))) throw Object.assign(new Error('default_computer is a computer name (letters, numbers, . _ @ -, up to 80) or null'), { status: 400, type: 'invalid_request' });
    next.default_computer = v; // a computer that is not connected now is fine: it may be offline
  }
  let shareChanged = false;
  if ('share_computer_models' in body) {
    if (typeof body.share_computer_models !== 'boolean') throw Object.assign(new Error('share_computer_models is true or false'), { status: 400, type: 'invalid_request' });
    const u = await db.query('SELECT name FROM users WHERE id = $1', [userId]);
    if (!u.rows[0] || u.rows[0].name !== ownerName()) throw Object.assign(new Error('only the owner can share their computers\' models'), { status: 403, type: 'forbidden' });
    next.share_computer_models = body.share_computer_models;
    shareChanged = true;
  }
  if (body.permissions && typeof body.permissions === 'object') {
    const pm = { ...cur.permissions };
    if (body.permissions.default_mode !== undefined) {
      if (!PERMISSION_MODES.includes(body.permissions.default_mode)) throw Object.assign(new Error(`permissions.default_mode is one of ${PERMISSION_MODES.join(', ')}`), { status: 400, type: 'invalid_request' });
      pm.default_mode = body.permissions.default_mode;
    }
    if (body.permissions.model_check !== undefined) pm.model_check = !!body.permissions.model_check;
    if (body.permissions.bypass_ok !== undefined) pm.bypass_ok = !!body.permissions.bypass_ok;
    next.permissions = pm;
  }
  if (typeof body.default_model === 'string' && body.default_model) next.default_model = (OLD_ROLE[body.default_model] || body.default_model).slice(0, 100);
  if (body.history && typeof body.history === 'object') {
    const h = { ...cur.history };
    if (body.history.recent !== undefined) {
      const n = Number(body.history.recent);
      if (!Number.isInteger(n) || n < 0 || n > 10000 || (n > 0 && n < 4)) throw Object.assign(new Error('history.recent is 0 (all) or 4 to 10000 messages'), { status: 400, type: 'invalid_request' });
      h.recent = n;
    }
    if (body.history.summarize !== undefined) h.summarize = !!body.history.summarize;
    next.history = h;
  }
  if (body.aliases && typeof body.aliases === 'object') {
    // {main: {provider_id, model} | null}: which provider:model a role uses when no Engine serves it.
    const config = require('./config');
    const aliases = { ...(cur.aliases || {}) };
    for (let [name, v] of Object.entries(body.aliases)) {
      if (!config.models.aliases[name]) throw Object.assign(new Error(`unknown alias ${name}`), { status: 400, type: 'invalid_request' });
      // Store under the role id (main, coder, quick); old names (teknik, ...) are accepted on input.
      const role = config.models.aliases[name].role || name;
      for (const [old, r] of Object.entries(OLD_ROLE)) if (r === role) delete aliases[old];
      name = role;
      if (v === null) { delete aliases[name]; continue; }
      const pid = Number(v && v.provider_id) || 0;
      const ok = await db.query('SELECT 1 FROM providers WHERE id = $1 AND user_id = $2', [pid, userId]);
      if (!ok.rowCount || !v.model) throw Object.assign(new Error(`alias ${name} needs a provider_id you own and a model`), { status: 400, type: 'invalid_request' });
      aliases[name] = { provider_id: pid, model: String(v.model).slice(0, 200) };
    }
    next.aliases = aliases;
  }
  await db.query('UPDATE users SET settings = $2 WHERE id = $1', [userId, next]);
  if (shareChanged) sharing = { ownerId: String(userId), share: next.share_computer_models };
  return next;
}

module.exports = { get, patch, modelSharing, modelSharingNow, DEFAULTS, HISTORY_DEFAULTS, PERMISSIONS_DEFAULTS, PERMISSION_MODES, APPROVABLE, COMPUTER_NAME, approvable, autoApproved, cleanSite };
