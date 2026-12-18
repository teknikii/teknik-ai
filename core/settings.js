'use strict';
const db = require('./db');
const DEFAULTS = { instructions: '', auto_approve: [], default_model: 'teknik', aliases: {} };
const APPROVABLE = ['pc_shell', 'pc_write_file'];

async function get(userId) {
  const r = await db.query('SELECT settings FROM users WHERE id = $1', [userId]);
  return { ...DEFAULTS, ...(r.rows[0] ? r.rows[0].settings : {}) };
}

async function patch(userId, body) {
  const cur = await get(userId);
  const next = { ...cur };
  if (typeof body.instructions === 'string') next.instructions = body.instructions.slice(0, 8000);
  if (Array.isArray(body.auto_approve)) next.auto_approve = body.auto_approve.filter((t) => APPROVABLE.includes(t));
  if (typeof body.default_model === 'string' && body.default_model) next.default_model = body.default_model.slice(0, 100);
  if (body.aliases && typeof body.aliases === 'object') {
    // {teknik: {provider_id, model} | null}: which provider:model an alias uses when no node serves it.
    const config = require('./config');
    const aliases = { ...(cur.aliases || {}) };
    for (const [name, v] of Object.entries(body.aliases)) {
      if (!config.models.aliases[name]) throw Object.assign(new Error(`unknown alias ${name}`), { status: 400, type: 'invalid_request' });
      if (v === null) { delete aliases[name]; continue; }
      const pid = Number(v && v.provider_id) || 0;
      const ok = await db.query('SELECT 1 FROM providers WHERE id = $1 AND user_id = $2', [pid, userId]);
      if (!ok.rowCount || !v.model) throw Object.assign(new Error(`alias ${name} needs a provider_id you own and a model`), { status: 400, type: 'invalid_request' });
      aliases[name] = { provider_id: pid, model: String(v.model).slice(0, 200) };
    }
    next.aliases = aliases;
  }
  await db.query('UPDATE users SET settings = $2 WHERE id = $1', [userId, next]);
  return next;
}

module.exports = { get, patch, DEFAULTS };
