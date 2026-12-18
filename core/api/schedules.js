'use strict';
const db = require('../db');
const schedules = require('../schedules');
const { json, error, readJson } = require('../http');

const COLS = 'id, name, cron, prompt, model, enabled, conversation_id, last_run_at, last_status, next_run_at, running';

async function own(req, id) {
  const r = await db.query(`SELECT * FROM schedules WHERE id = $1 AND user_id = $2`, [Number(id) || 0, req.user.userId]);
  return r.rows[0] || null;
}

function validate(b, partial) {
  const out = {};
  if (!partial || 'name' in b) { out.name = String(b.name || '').trim().slice(0, 100); if (!out.name) throw Object.assign(new Error('name required'), { status: 400 }); }
  if (!partial || 'prompt' in b) { out.prompt = String(b.prompt || '').trim().slice(0, 8000); if (!out.prompt) throw Object.assign(new Error('prompt required'), { status: 400 }); }
  if (!partial || 'cron' in b) {
    out.cron = String(b.cron || '').trim();
    try { out.next_run_at = schedules.checkCron(out.cron); } catch (e) { throw Object.assign(new Error(e.message), { status: 400 }); }
  }
  if ('model' in b) out.model = b.model ? String(b.model).slice(0, 100) : null;
  if ('enabled' in b) out.enabled = !!b.enabled;
  return out;
}

function register(router) {
  router.add('GET', '/api/schedules', async (req, res) => {
    const r = await db.query(`SELECT ${COLS} FROM schedules WHERE user_id = $1 ORDER BY id`, [req.user.userId]);
    json(res, 200, { data: r.rows });
  });
  router.add('POST', '/api/schedules', async (req, res) => {
    const v = validate(await readJson(req), false);
    const r = await db.query(
      `INSERT INTO schedules (user_id, name, cron, prompt, model, enabled, next_run_at) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING ${COLS}`,
      [req.user.userId, v.name, v.cron, v.prompt, v.model ?? null, v.enabled ?? true, v.next_run_at]);
    json(res, 201, r.rows[0]);
  });
  router.add('PATCH', '/api/schedules/:id', async (req, res, { id }) => {
    const s = await own(req, id);
    if (!s) return error(res, 404, 'schedule not found', 'not_found');
    const v = validate(await readJson(req), true);
    const m = { ...s, ...v };
    if ('enabled' in v && v.enabled && !('cron' in v)) m.next_run_at = schedules.checkCron(m.cron);
    const r = await db.query(
      `UPDATE schedules SET name=$2, cron=$3, prompt=$4, model=$5, enabled=$6, next_run_at=$7 WHERE id=$1 RETURNING ${COLS}`,
      [s.id, m.name, m.cron, m.prompt, m.model, m.enabled, m.next_run_at]);
    json(res, 200, r.rows[0]);
  });
  router.add('DELETE', '/api/schedules/:id', async (req, res, { id }) => {
    const s = await own(req, id);
    if (!s) return error(res, 404, 'schedule not found', 'not_found');
    await db.query('DELETE FROM schedules WHERE id = $1', [s.id]);
    json(res, 200, { deleted: true });
  });
  router.add('POST', '/api/schedules/:id/run', async (req, res, { id }) => {
    const s = await own(req, id);
    if (!s) return error(res, 404, 'schedule not found', 'not_found');
    if (s.running) return error(res, 409, 'already running', 'conflict');
    schedules.runOne(s).catch((e) => console.error('[schedules]', e.message));
    json(res, 202, { started: true, conversation_id: s.conversation_id });
  });
}

module.exports = { register };
