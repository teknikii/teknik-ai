'use strict';
// Conversations live in the core, so every app (web, CLI, Chrome, phone) sees the same history.
const db = require('../db');
const audit = require('../audit');
const settings = require('../settings');
const agent = require('../agent');
const tools = require('../tools');
const permissions = require('../permissions');
const { json, error, readJson, clientGone } = require('../http');
const { startSSE, sendEvent } = require('../sse');

const UUID = /^[0-9a-f-]{36}$/i;

async function getConv(user, id) {
  if (!UUID.test(id)) return null;
  const r = await db.query('SELECT * FROM conversations WHERE id = $1 AND user_id = $2', [id, user.userId]);
  return r.rows[0] || null;
}

function titleFrom(content) {
  const text = typeof content === 'string' ? content
    : (Array.isArray(content) ? content.filter((p) => p.type === 'text').map((p) => p.text).join(' ') : '');
  const t = text.replace(/\s+/g, ' ').trim();
  if (!t) return 'New chat';
  return t.length > 60 ? t.slice(0, 57).trimEnd() + '...' : t;
}

// Modes: 'chat' and 'cowork'. Hands-on mode is the user-facing name of 'cowork'; 'hands-on' is accepted
// on input as an alias and stored as 'cowork', so existing conversations and clients keep working.
function modeOf(m) { return m === 'chat' ? 'chat' : (m === 'cowork' || m === 'hands-on' || m === 'hands_on') ? 'cowork' : null; }

function cleanTools(t) {
  if (!Array.isArray(t)) return null;
  return JSON.stringify(t.filter((x) => tools.DEFS[x]));
}

// meta (contracts section 27): only `folder` for now, an absolute path on the user's computer that Core never opens.
// Returns {ok:true, patch} where patch is an object to merge (a null value removes that key; patch null = no change),
// or {ok:false, message}. Unknown keys are ignored.
// `computer` (contracts section 31): which computer Hands-on uses for this chat; null or absent = the default.
// `browser` (Phase 18): which browser the browser_* tools use in this chat: computer (the AI's own browser on the
// Hands-on computer, the default) or your-browser (the owner's browser through the Teknik extension).
// `permission_mode` (docs/plans/permission-modes.md): the mode of a chat outside a project (ask, edits, auto, plan,
// bypass); a chat in a project uses the project's mode. null = the owner's default.
const META_KEYS = ['folder', 'computer', 'browser', 'browser_endpoint', 'permission_mode'];
const CONTROL = /[\u0000-\u001f\u007f]/; // eslint-disable-line no-control-regex
const ABSOLUTE = /^(\/|[A-Za-z]:[\\/]|\\\\)/;
function cleanMeta(m) {
  if (m === undefined || m === null) return { ok: true, patch: null };
  if (typeof m !== 'object' || Array.isArray(m)) return { ok: false, message: 'meta must be an object' };
  const patch = {};
  for (const k of META_KEYS) {
    if (!(k in m)) continue;
    const v = m[k];
    if (v === null) { patch[k] = null; continue; }
    if (k === 'browser') {
      if (!['computer', 'your-browser'].includes(v)) return { ok: false, message: 'meta.browser must be computer or your-browser' };
      patch[k] = v; continue;
    }
    // browser_endpoint: a chat started in the extension's side panel drives that same browser (its endpoint id, or
    // its name "Firefox on <computer>"); the chat then has the browser_* tools for it in any mode.
    if (k === 'browser_endpoint') {
      const x = typeof v === 'number' ? String(v) : v;
      if (typeof x !== 'string' || x.length < 1 || x.length > 120 || CONTROL.test(x)) return { ok: false, message: 'meta.browser_endpoint must be a paired browser\'s id or name' };
      patch[k] = x; continue;
    }
    if (k === 'permission_mode') {
      if (!permissions.isMode(v)) return { ok: false, message: `meta.permission_mode is one of ${permissions.MODE_IDS.join(', ')}` };
      patch[k] = v; continue;
    }
    if (k === 'computer') {
      if (typeof v !== 'string' || !settings.COMPUTER_NAME.test(v)) return { ok: false, message: 'meta.computer must be a computer name: 1 to 80 letters, numbers, dots, dashes, underscores or @' };
      patch[k] = v; continue;
    }
    if (typeof v !== 'string' || v.length < 1 || v.length > 1024 || CONTROL.test(v)) return { ok: false, message: 'meta.folder must be a path of 1 to 1024 characters without control characters' };
    if (!ABSOLUTE.test(v)) return { ok: false, message: 'meta.folder must be an absolute path' };
    patch[k] = v;
  }
  return { ok: true, patch: Object.keys(patch).length ? patch : null };
}
const metaParam = (meta) => (meta.patch ? JSON.stringify(meta.patch) : null);
// SQL: merge parameter $n (jsonb or null) into meta key by key, dropping keys set to null.
const mergeMeta = (n) => `jsonb_strip_nulls(COALESCE(meta, '{}'::jsonb) || COALESCE($${n}::jsonb, '{}'::jsonb))`;

function withTools(c) { return { ...c, tools: Array.isArray(c.tools) ? c.tools : tools.defaultTools(c.mode, c) }; }
// The conversation plus `permission`: {mode, source: 'project' | 'chat' | 'default', project_id}.
async function withPermission(user, c) {
  return { ...withTools(c), permission: await permissions.modeFor(c, await settings.get(user.userId)) };
}

function validContent(c) {
  if (typeof c === 'string') return c.length > 0;
  return Array.isArray(c) && c.length > 0 && c.every((p) => p && typeof p.type === 'string');
}

async function list(req, res, params, url) {
  const limit = Math.min(Number(url.searchParams.get('limit')) || 50, 200);
  const before = url.searchParams.get('before');
  const q = (url.searchParams.get('q') || '').trim();
  // ?project_id=<uuid> lists one project's chats, ?project_id=none the chats outside any project.
  const pf = (url.searchParams.get('project_id') || '').trim();
  const projectFilter = pf === 'none' ? 'none' : (UUID.test(pf) ? pf : '');
  const r = await db.query(
    `SELECT c.id, c.title, c.model, c.source, c.mode, c.project_id, c.meta, c.created_at, c.updated_at FROM conversations c
     WHERE c.user_id = $1 AND ($2::timestamptz IS NULL OR c.updated_at < $2) AND c.crew_id IS NULL AND NOT c.crew_room
       AND ($5 = '' OR ($5 = 'none' AND c.project_id IS NULL) OR c.project_id::text = $5)
       AND ($4 = '' OR c.title ILIKE '%' || $4 || '%' OR EXISTS (
         SELECT 1 FROM messages m WHERE m.conversation_id = c.id AND m.role IN ('user','assistant') AND m.content::text ILIKE '%' || $4 || '%'))
     ORDER BY c.updated_at DESC LIMIT $3`, [req.user.userId, before || null, limit, q, projectFilter]);
  json(res, 200, { data: r.rows });
}

// A project id the user owns, null for "no project", or throws 404.
async function projectFor(user, id) {
  if (id === null || id === undefined || id === '') return null;
  const r = UUID.test(String(id)) ? await db.query('SELECT id FROM projects WHERE id = $1 AND user_id = $2', [id, user.userId]) : { rowCount: 0 };
  if (!r.rowCount) throw Object.assign(new Error('project not found'), { status: 404, type: 'not_found' });
  return r.rows[0].id;
}

async function create(req, res) {
  const b = await readJson(req);
  const meta = cleanMeta(b.meta);
  if (!meta.ok) return error(res, 400, meta.message, 'invalid_request');
  const s = await settings.get(req.user.userId);
  const projectId = await projectFor(req.user, b.project_id);
  const r = await db.query(
    `INSERT INTO conversations (user_id, title, model, system_prompt, source, mode, tools, project_id, meta)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, jsonb_strip_nulls(COALESCE($9::jsonb, '{}'::jsonb))) RETURNING *`,
    [req.user.userId, b.title || null, b.model || s.default_model || 'main', b.system_prompt || null, String(b.source || 'api').slice(0, 32),
      modeOf(b.mode) || 'chat', cleanTools(b.tools), projectId, metaParam(meta)]);
  if (projectId) await db.query('UPDATE projects SET updated_at = now() WHERE id = $1', [projectId]);
  json(res, 201, await withPermission(req.user, r.rows[0]));
}

async function get(req, res, { id }) {
  const c = await getConv(req.user, id);
  if (!c) return error(res, 404, 'conversation not found', 'not_found');
  const m = await db.query(
    'SELECT id, role, content, reasoning, tool_calls, tool_call_id, name, ok, model, usage, partial, created_at FROM messages WHERE conversation_id = $1 ORDER BY id', [id]);
  json(res, 200, { ...(await withPermission(req.user, c)), messages: m.rows });
}

async function update(req, res, { id }) {
  const c = await getConv(req.user, id);
  if (!c) return error(res, 404, 'conversation not found', 'not_found');
  const b = await readJson(req);
  const meta = cleanMeta(b.meta);
  if (!meta.ok) return error(res, 400, meta.message, 'invalid_request');
  const moveProject = 'project_id' in b;
  const projectId = moveProject ? await projectFor(req.user, b.project_id) : null;
  const r = await db.query(
    `UPDATE conversations SET title = COALESCE($2, title), model = COALESCE($3, model),
       project_id = CASE WHEN $9::boolean THEN $10::uuid ELSE project_id END,
       system_prompt = CASE WHEN $4::boolean THEN $5 ELSE system_prompt END,
       mode = COALESCE($6, mode), tools = CASE WHEN $7::boolean THEN $8::jsonb ELSE tools END,
       meta = ${mergeMeta(11)}, updated_at = now()
     WHERE id = $1 RETURNING *`,
    [id, b.title ?? null, b.model ?? null, 'system_prompt' in b, b.system_prompt ?? null,
      modeOf(b.mode), 'tools' in b, cleanTools(b.tools), moveProject, projectId, metaParam(meta)]);
  json(res, 200, await withPermission(req.user, r.rows[0]));
}

async function remove(req, res, { id }) {
  const c = await getConv(req.user, id);
  if (!c) return error(res, 404, 'conversation not found', 'not_found');
  await db.query('DELETE FROM conversations WHERE id = $1', [id]);
  json(res, 200, { deleted: true, id });
}

// POST /api/conversations/:id/messages  {content, model?, stream?=true, options?}
async function send(req, res, { id }) {
  const conv = await getConv(req.user, id);
  if (!conv) return error(res, 404, 'conversation not found', 'not_found');
  const b = await readJson(req);
  if (!validContent(b.content)) return error(res, 400, 'content must be a non-empty string or an array of content parts', 'invalid_request');
  // Crew threads and the crew room run through Teknik Crew (persona, crew tools, task-board approvals).
  if (conv.crew_id || conv.crew_room) return require('../crew').sendHandler(req, res, conv, b);
  const model = b.model || conv.model;
  const stream = b.stream !== false;
  const userMsg = await db.query(`INSERT INTO messages (conversation_id, role, content) VALUES ($1, 'user', $2) RETURNING id`, [id, JSON.stringify(b.content)]);
  if (!conv.title) await db.query('UPDATE conversations SET title = $2 WHERE id = $1', [id, titleFrom(b.content)]);
  const opts = b.options && typeof b.options === 'object' ? b.options : {};
  delete opts.tools; delete opts.messages; delete opts.stream;
  const signal = clientGone(req, res);
  const emit = stream ? (ev, data) => sendEvent(res, ev, data) : () => {};
  let result;
  try {
    result = await agent.runTurn({
      user: req.user, conv, model, options: opts, emit, signal, allowApprovals: stream,
      onStart: (up) => { if (stream) { startSSE(res); sendEvent(res, 'start', { conversation_id: id, user_message_id: userMsg.rows[0].id, model, via: up.via }); } },
    });
  } catch (e) {
    if (e.status === 499 || signal.aborted) return;
    return error(res, e.status || 502, e.message, e.type || 'upstream_error', e.extra);
  }
  if (stream) return res.end();
  if (result.error) return error(res, 502, result.error, 'upstream_error');
  json(res, 200, result);
}

async function approve(req, res, { id }) {
  const conv = await getConv(req.user, id);
  if (!conv) return error(res, 404, 'conversation not found', 'not_found');
  const b = await readJson(req);
  if (!agent.resolveApproval(id, String(b.call_id || ''), b.approve === true)) return error(res, 404, 'no pending approval with that call_id', 'not_found');
  audit.event(req, 'approval.decided', `conversation:${id}`, { decision: b.approve === true ? 'allow' : 'deny', id: String(b.call_id || '') });
  json(res, 200, { ok: true, approved: b.approve === true });
}

// PUT /api/conversations/:id/permission {mode}: sets the mode where it lives (the project, or this chat).
async function setPermission(req, res, { id }) {
  const conv = await getConv(req.user, id);
  if (!conv) return error(res, 404, 'conversation not found', 'not_found');
  const b = await readJson(req);
  const s = await settings.get(req.user.userId);
  const p = await permissions.setModeFor(conv, b.mode, s);
  audit.event(req, 'permission.mode', `conversation:${id}`, { mode: p.mode, source: p.source });
  json(res, 200, p);
}

// POST /api/conversations/:id/plan {mode?='auto'}: the owner approves the plan; the chat (or its project) leaves Plan
// for the mode chosen when approving. Only from Plan mode.
async function approvePlan(req, res, { id }) {
  const conv = await getConv(req.user, id);
  if (!conv) return error(res, 404, 'conversation not found', 'not_found');
  const b = await readJson(req);
  const s = await settings.get(req.user.userId);
  const cur = await permissions.modeFor(conv, s);
  if (cur.mode !== 'plan') return error(res, 409, 'this chat is not in Plan mode', 'conflict');
  const mode = b.mode === undefined ? 'auto' : b.mode;
  if (mode === 'plan') return error(res, 400, 'pick the mode to work in after the plan (ask, edits, auto or bypass)', 'invalid_request');
  const p = await permissions.setModeFor(conv, mode, s);
  audit.event(req, 'permission.plan_approved', `conversation:${id}`, { mode: p.mode });
  json(res, 200, p);
}

function register(router) {
  router.add('GET', '/api/conversations', list);
  router.add('POST', '/api/conversations', create);
  router.add('GET', '/api/conversations/:id', get);
  router.add('PATCH', '/api/conversations/:id', update);
  router.add('DELETE', '/api/conversations/:id', remove);
  router.add('POST', '/api/conversations/:id/messages', send);
  router.add('POST', '/api/conversations/:id/approvals', approve);
  router.add('PUT', '/api/conversations/:id/permission', setPermission);
  router.add('POST', '/api/conversations/:id/plan', approvePlan);
}

module.exports = { register, titleFrom, cleanMeta, metaParam, mergeMeta };
