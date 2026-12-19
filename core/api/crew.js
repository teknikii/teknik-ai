'use strict';
// Teknik Crew API. See docs/contracts.md section 15 and docs/crew.md.
const db = require('../db');
const audit = require('../audit');
const crew = require('../crew');
const { FACES } = require('../crew/faces');
const { json, error, readJson } = require('../http');

const pub = (m) => ({
  id: m.id, name: m.name, role: m.role, personality: m.personality, face: m.face, model: m.model,
  tools: m.tools, notes: m.notes, always_allow: m.always_allow, template: m.template, enabled: m.enabled, status: m.status,
  created_at: m.created_at, updated_at: m.updated_at,
});

function fail(res, e) {
  if (e.status) return error(res, e.status, e.message, e.type || 'invalid_request');
  throw e;
}

async function routinesFor(userId, memberId) {
  const r = await db.query(`SELECT * FROM crew_routines WHERE user_id = $1 ${memberId ? 'AND member_id = $2' : ''} ORDER BY id`, memberId ? [userId, memberId] : [userId]);
  return r.rows;
}

function register(router) {
  crew.start();

  // Overview: members, templates, faces, the room, open approval count.
  router.add('GET', '/api/crew', async (req, res) => {
    const u = req.user.userId;
    const members = await crew.listMembers(u);
    const room = (await db.query('SELECT id FROM conversations WHERE user_id = $1 AND crew_room LIMIT 1', [u])).rows[0];
    const waiting = (await db.query(`SELECT count(*)::int AS n FROM crew_tasks WHERE user_id = $1 AND status = 'waiting_approval'`, [u])).rows[0].n;
    json(res, 200, { members: members.map(pub), room_id: room ? room.id : null, waiting_approvals: waiting, faces: FACES, templates: crew.MEMBER_TEMPLATES, routine_templates: crew.ROUTINE_TEMPLATES });
  });

  router.add('POST', '/api/crew/members', async (req, res) => {
    try { const m = await crew.createMember(req.user.userId, await readJson(req)); audit.event(req, 'crew.hire', `crew:${m.id}`, { name: m.name }); json(res, 201, pub(m)); } catch (e) { fail(res, e); }
  });
  router.add('GET', '/api/crew/members/:id', async (req, res, { id }) => {
    const m = await crew.getMember(req.user.userId, id);
    if (!m) return error(res, 404, 'crew member not found', 'not_found');
    const thread = await crew.memberThread(req.user.userId, m);
    json(res, 200, { ...pub(m), thread_id: thread.id, routines: await routinesFor(req.user.userId, m.id), available_tools: await crew.availableToolNames(req.user.userId, m) });
  });
  router.add('PATCH', '/api/crew/members/:id', async (req, res, { id }) => {
    try { json(res, 200, pub(await crew.updateMember(req.user.userId, id, await readJson(req)))); } catch (e) { fail(res, e); }
  });
  router.add('DELETE', '/api/crew/members/:id', async (req, res, { id }) => {
    try { await crew.deleteMember(req.user.userId, id); audit.event(req, 'crew.fire', `crew:${id}`); json(res, 200, { deleted: true }); } catch (e) { fail(res, e); }
  });
  // Wake a member's watch routines from outside (webhooks, scripts). Same event shape the connectors use.
  router.add('POST', '/api/crew/members/:id/trigger', async (req, res, { id }) => {
    const b = await readJson(req);
    try { json(res, 202, await crew.trigger(req.user.userId, id, { type: b.type || 'webhook', summary: b.summary || '', data: b.data })); } catch (e) { fail(res, e); }
  });

  // A crew thread or the room, with who said each message (crew_id).
  router.add('GET', '/api/crew/conversations/:id', async (req, res, { id }) => {
    if (!/^[0-9a-f-]{36}$/i.test(id)) return error(res, 404, 'conversation not found', 'not_found');
    const c = (await db.query('SELECT * FROM conversations WHERE id = $1 AND user_id = $2 AND (crew_id IS NOT NULL OR crew_room)', [id, req.user.userId])).rows[0];
    if (!c) return error(res, 404, 'conversation not found', 'not_found');
    const m = await db.query('SELECT id, role, content, reasoning, tool_calls, tool_call_id, name, ok, model, partial, crew_id, created_at FROM messages WHERE conversation_id = $1 ORDER BY id DESC LIMIT 300', [id]);
    json(res, 200, { id: c.id, title: c.title, crew_id: c.crew_id, crew_room: c.crew_room, messages: m.rows.reverse() });
  });

  router.add('GET', '/api/crew/room', async (req, res) => {
    const room = await crew.roomThread(req.user.userId);
    json(res, 200, { id: room.id, title: room.title });
  });

  // Routines
  router.add('GET', '/api/crew/routines', async (req, res) => json(res, 200, { data: await routinesFor(req.user.userId) }));
  router.add('POST', '/api/crew/routines', async (req, res) => {
    try { json(res, 201, await crew.createRoutine(req.user.userId, await readJson(req))); } catch (e) { fail(res, e); }
  });
  router.add('PATCH', '/api/crew/routines/:id', async (req, res, { id }) => {
    try { json(res, 200, await crew.updateRoutine(req.user.userId, id, await readJson(req))); } catch (e) { fail(res, e); }
  });
  router.add('DELETE', '/api/crew/routines/:id', async (req, res, { id }) => {
    const r = await db.query('DELETE FROM crew_routines WHERE id = $1 AND user_id = $2', [Number(id) || 0, req.user.userId]);
    if (!r.rowCount) return error(res, 404, 'routine not found', 'not_found');
    json(res, 200, { deleted: true });
  });
  router.add('POST', '/api/crew/routines/:id/run', async (req, res, { id }) => {
    const r = (await db.query('SELECT * FROM crew_routines WHERE id = $1 AND user_id = $2', [Number(id) || 0, req.user.userId])).rows[0];
    if (!r) return error(res, 404, 'routine not found', 'not_found');
    if (r.running) return error(res, 409, 'already running', 'conflict');
    crew.runRoutine(r, { manual: true }).catch((e) => console.error('[crew] run', e.message));
    json(res, 202, { started: true, member_id: r.member_id });
  });

  // Task board
  router.add('GET', '/api/crew/tasks', async (req, res, params, url) => {
    const st = url.searchParams.get('status');
    const r = await db.query(
      `SELECT t.*, m.name AS member_name, m.face AS member_face FROM crew_tasks t LEFT JOIN crew_members m ON m.id = t.member_id
       WHERE t.user_id = $1 AND ($2::text IS NULL OR t.status = $2) ORDER BY (t.status = 'waiting_approval') DESC, t.updated_at DESC LIMIT 200`,
      [req.user.userId, st || null]);
    json(res, 200, { data: r.rows });
  });
  router.add('POST', '/api/crew/tasks', async (req, res) => {
    const b = await readJson(req);
    const title = String(b.title || '').trim();
    if (!title) return error(res, 400, 'a task needs a title', 'invalid_request');
    let memberId = null;
    if (b.member_id) { const m = await crew.getMember(req.user.userId, b.member_id); if (!m) return error(res, 404, 'crew member not found', 'not_found'); memberId = m.id; }
    json(res, 201, await crew.addTask(req.user.userId, memberId, { title, detail: b.detail, created_by: 'owner' }));
  });
  router.add('PATCH', '/api/crew/tasks/:id', async (req, res, { id }) => {
    const b = await readJson(req);
    const t = (await db.query('SELECT * FROM crew_tasks WHERE id = $1 AND user_id = $2', [Number(id) || 0, req.user.userId])).rows[0];
    if (!t) return error(res, 404, 'task not found', 'not_found');
    if ('status' in b && !['open', 'done'].includes(b.status)) return error(res, 400, 'status can be set to open or done; use /decide for approvals', 'invalid_request');
    if (t.status === 'waiting_approval' && 'status' in b) return error(res, 409, 'decide the approval first', 'conflict');
    const r = await db.query(`UPDATE crew_tasks SET title = COALESCE($2, title), detail = COALESCE($3, detail), status = COALESCE($4, status), updated_at = now() WHERE id = $1 RETURNING *`,
      [t.id, b.title ? String(b.title).slice(0, 200) : null, typeof b.detail === 'string' ? b.detail.slice(0, 4000) : null, b.status || null]);
    json(res, 200, r.rows[0]);
  });
  router.add('DELETE', '/api/crew/tasks/:id', async (req, res, { id }) => {
    const t = (await db.query('SELECT * FROM crew_tasks WHERE id = $1 AND user_id = $2', [Number(id) || 0, req.user.userId])).rows[0];
    if (!t) return error(res, 404, 'task not found', 'not_found');
    if (t.status === 'waiting_approval') await crew.decideTask(req.user, t, 'refuse').catch(() => {});
    await db.query('DELETE FROM crew_tasks WHERE id = $1', [t.id]);
    json(res, 200, { deleted: true });
  });
  router.add('POST', '/api/crew/tasks/:id/decide', async (req, res, { id }) => {
    const b = await readJson(req);
    const t = (await db.query('SELECT * FROM crew_tasks WHERE id = $1 AND user_id = $2', [Number(id) || 0, req.user.userId])).rows[0];
    if (!t) return error(res, 404, 'task not found', 'not_found');
    try { const out = await crew.decideTask(req.user, t, String(b.decision || '')); audit.event(req, 'approval.decided', `task:${t.id}`, { decision: String(b.decision || ''), tool: t.approval && t.approval.tool }); json(res, 200, out); } catch (e) { fail(res, e); }
  });
  // Decide from a live approval card in a crew chat: same as /decide, found by conversation + call id.
  router.add('POST', '/api/crew/approvals', async (req, res) => {
    const b = await readJson(req);
    const t = (await db.query(`SELECT * FROM crew_tasks WHERE user_id = $1 AND status = 'waiting_approval' AND approval->>'conversation_id' = $2 AND approval->>'call_id' = $3 ORDER BY id DESC LIMIT 1`,
      [req.user.userId, String(b.conversation_id || ''), String(b.call_id || '')])).rows[0];
    if (!t) return error(res, 404, 'no pending approval with that call_id', 'not_found');
    try { const out = await crew.decideTask(req.user, t, String(b.decision || '')); audit.event(req, 'approval.decided', `task:${t.id}`, { decision: String(b.decision || ''), tool: t.approval && t.approval.tool }); json(res, 200, { ...out, task_id: t.id }); } catch (e) { fail(res, e); }
  });
}

module.exports = { register };
