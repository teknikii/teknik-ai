'use strict';
// Scheduled prompts: each schedule posts into its own conversation on a cron timetable.
const db = require('./db');
const cron = require('./cron');
const agent = require('./agent');

function checkCron(expr) { cron.parse(expr); return cron.next(expr); }

async function runOne(s) {
  const claim = await db.query('UPDATE schedules SET running = true WHERE id = $1 AND running = false RETURNING id', [s.id]);
  if (!claim.rowCount) return { ok: false, error: 'already running' };
  let status = 'ok';
  try {
    const u = await db.query('SELECT id, name FROM users WHERE id = $1', [s.user_id]);
    const user = { userId: u.rows[0].id, userName: u.rows[0].name };
    let convId = s.conversation_id;
    if (!convId) {
      const c = await db.query(`INSERT INTO conversations (user_id, title, model, source) VALUES ($1, $2, $3, 'schedule') RETURNING id`, [s.user_id, `Scheduled: ${s.name}`, s.model || 'teknik']);
      convId = c.rows[0].id;
      await db.query('UPDATE schedules SET conversation_id = $2 WHERE id = $1', [s.id, convId]);
    }
    await db.query(`INSERT INTO messages (conversation_id, role, content) VALUES ($1, 'user', $2)`, [convId, JSON.stringify(s.prompt)]);
    const conv = (await db.query('SELECT * FROM conversations WHERE id = $1', [convId])).rows[0];
    const r = await agent.runTurn({ user, conv, model: s.model || conv.model, allowApprovals: false });
    if (r.error) status = `error: ${r.error}`.slice(0, 300);
  } catch (e) {
    status = `error: ${e.message}`.slice(0, 300);
  } finally {
    let nextAt = null; try { nextAt = cron.next(s.cron); } catch { /* bad cron */ }
    await db.query('UPDATE schedules SET running = false, last_run_at = now(), last_status = $2, next_run_at = $3 WHERE id = $1', [s.id, status, nextAt]);
  }
  return { ok: status === 'ok', status };
}

async function tick() {
  const due = await db.query('SELECT * FROM schedules WHERE enabled AND NOT running AND next_run_at IS NOT NULL AND next_run_at <= now()');
  for (const s of due.rows) runOne(s).catch((e) => console.error('[schedules]', e.message));
}

let timer = null;
async function start() {
  await db.query('UPDATE schedules SET running = false WHERE running'); // crashed mid-run last time
  timer = setInterval(() => tick().catch((e) => console.error('[schedules] tick', e.message)), 30000);
  timer.unref();
}
function stop() { clearInterval(timer); }

module.exports = { start, stop, runOne, tick, checkCron };
