'use strict';
const db = require('./db');
const DEFAULTS = { instructions: '', auto_approve: [], default_model: 'teknik' };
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
  await db.query('UPDATE users SET settings = $2 WHERE id = $1', [userId, next]);
  return next;
}

module.exports = { get, patch, DEFAULTS };
