'use strict';
// Conversations live in the core, so every app (web, CLI, Chrome, phone) sees the same history.
const db = require('../db');
const upstream = require('../upstream');
const { json, error, readJson, clientGone } = require('../http');
const { parseSSE, startSSE, sendEvent } = require('../sse');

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

function validContent(c) {
  if (typeof c === 'string') return c.length > 0;
  return Array.isArray(c) && c.length > 0 && c.every((p) => p && typeof p.type === 'string');
}

async function list(req, res, params, url) {
  const limit = Math.min(Number(url.searchParams.get('limit')) || 50, 200);
  const before = url.searchParams.get('before');
  const r = await db.query(
    `SELECT id, title, model, source, created_at, updated_at FROM conversations
     WHERE user_id = $1 AND ($2::timestamptz IS NULL OR updated_at < $2)
     ORDER BY updated_at DESC LIMIT $3`, [req.user.userId, before || null, limit]);
  json(res, 200, { data: r.rows });
}

async function create(req, res) {
  const b = await readJson(req);
  const r = await db.query(
    `INSERT INTO conversations (user_id, title, model, system_prompt, source)
     VALUES ($1, $2, $3, $4, $5) RETURNING *`,
    [req.user.userId, b.title || null, b.model || 'teknik', b.system_prompt || null, String(b.source || 'api').slice(0, 32)]);
  json(res, 201, r.rows[0]);
}

async function get(req, res, { id }) {
  const c = await getConv(req.user, id);
  if (!c) return error(res, 404, 'conversation not found', 'not_found');
  const m = await db.query(
    'SELECT id, role, content, reasoning, model, usage, partial, created_at FROM messages WHERE conversation_id = $1 ORDER BY id', [id]);
  json(res, 200, { ...c, messages: m.rows });
}

async function update(req, res, { id }) {
  const c = await getConv(req.user, id);
  if (!c) return error(res, 404, 'conversation not found', 'not_found');
  const b = await readJson(req);
  const r = await db.query(
    `UPDATE conversations SET title = COALESCE($2, title), model = COALESCE($3, model),
       system_prompt = CASE WHEN $4::boolean THEN $5 ELSE system_prompt END, updated_at = now()
     WHERE id = $1 RETURNING *`,
    [id, b.title ?? null, b.model ?? null, 'system_prompt' in b, b.system_prompt ?? null]);
  json(res, 200, r.rows[0]);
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
  const model = b.model || conv.model;
  const stream = b.stream !== false;

  const userMsg = await db.query(
    `INSERT INTO messages (conversation_id, role, content) VALUES ($1, 'user', $2) RETURNING id`,
    [id, JSON.stringify(b.content)]);
  if (!conv.title) await db.query('UPDATE conversations SET title = $2 WHERE id = $1', [id, titleFrom(b.content)]);

  const history = await db.query(
    `SELECT role, content FROM messages WHERE conversation_id = $1 AND NOT (role = 'assistant' AND partial AND content = '""'::jsonb) ORDER BY id`, [id]);
  const messages = [];
  if (conv.system_prompt) messages.push({ role: 'system', content: conv.system_prompt });
  for (const m of history.rows) messages.push({ role: m.role, content: m.content });

  const opts = b.options && typeof b.options === 'object' ? b.options : {};
  const signal = clientGone(req, res);
  let up;
  try {
    up = await upstream.send('/v1/chat/completions', { ...opts, model, messages, stream: true, stream_options: { include_usage: true } }, signal);
  } catch (e) {
    if (e.status === 499) return;
    return error(res, e.status || 502, e.message, e.type || 'upstream_error');
  }
  if (up.status >= 400) {
    let text = ''; for await (const c of up.body) text += c.toString();
    let msg = text; try { msg = JSON.parse(text).error.message || text; } catch { /* raw */ }
    return error(res, up.status, `model backend error: ${msg}`.slice(0, 2000), 'upstream_error');
  }

  if (stream) { startSSE(res); sendEvent(res, 'start', { conversation_id: id, user_message_id: userMsg.rows[0].id, model, via: up.via }); }

  let text = ''; let reasoning = ''; let usage = null; let failed = null;
  try {
    for await (const ev of parseSSE(up.body)) {
      if (ev.error) { failed = ev.error.message || 'model error'; break; }
      if (ev.usage) usage = ev.usage;
      const d = ev.choices && ev.choices[0] && ev.choices[0].delta;
      if (!d) continue;
      const r = d.reasoning_content || d.reasoning;
      if (r) { reasoning += r; if (stream) sendEvent(res, 'reasoning', { text: r }); }
      if (d.content) { text += d.content; if (stream) sendEvent(res, 'delta', { text: d.content }); }
    }
  } catch (e) { failed = e.message; }

  const partial = !!failed || signal.aborted;
  const saved = await db.query(
    `INSERT INTO messages (conversation_id, role, content, reasoning, model, usage, partial)
     VALUES ($1, 'assistant', $2, $3, $4, $5, $6) RETURNING id, created_at`,
    [id, JSON.stringify(text), reasoning || null, up.target, usage, partial]);
  await db.query('UPDATE conversations SET updated_at = now() WHERE id = $1', [id]);

  const result = { message_id: saved.rows[0].id, content: text, reasoning: reasoning || null, usage, partial, model: up.target, via: up.via };
  if (stream) {
    if (failed) sendEvent(res, 'error', { message: failed, ...result });
    else sendEvent(res, 'done', result);
    res.end();
  } else if (failed) {
    error(res, 502, failed, 'upstream_error');
  } else {
    json(res, 200, result);
  }
}

function register(router) {
  router.add('GET', '/api/conversations', list);
  router.add('POST', '/api/conversations', create);
  router.add('GET', '/api/conversations/:id', get);
  router.add('PATCH', '/api/conversations/:id', update);
  router.add('DELETE', '/api/conversations/:id', remove);
  router.add('POST', '/api/conversations/:id/messages', send);
}

module.exports = { register, titleFrom };
