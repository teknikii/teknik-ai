'use strict';
// Terminal and Code view support: OpenCode sessions and Code view conversations mirrored into Core conversations.
//   PUT  /api/conversations/external/:external_id   find, link (conversation_id) or create the conversation for a terminal
//                                                   session (source 'cli') or a Code view conversation (source 'editor')
//   GET  /api/conversations/external/:external_id   look it up (?messages=1 adds user/assistant messages with their external_id)
//   POST /api/conversations/:id/import              save finished messages without calling the model (idempotent)
//   POST /api/tools/:name/run                       run one Core tool directly (web_search, fetch_url, remember, recall, generate_image)
const db = require('../db');
const tools = require('../tools');
const { titleFrom, cleanMeta, metaParam, mergeMeta } = require('./conversations');
const { json, error, readJson, clientGone } = require('../http');

const UUID = /^[0-9a-f-]{36}$/i;
const EXT = /^[\w.:\-]{1,200}$/;
// Only Core-side tools that never need approval. PC tools belong to the terminal itself.
const DIRECT_TOOLS = ['web_search', 'fetch_url', 'remember', 'recall', 'generate_image'];
const ROLES = new Set(['user', 'assistant', 'tool']);
const MAX_IMPORT = 200;
const MAX_TEXT = 200000;

const COLS = 'id, title, model, system_prompt, source, mode, tools, external_id, meta, created_at, updated_at';
// Sources an external conversation may be created with (contracts section 27). Both follow the client's title.
const EXTERNAL_SOURCES = new Set(['cli', 'editor']);

async function ownConv(user, id) {
  if (!UUID.test(id)) return null;
  const r = await db.query(`SELECT ${COLS} FROM conversations WHERE id = $1 AND user_id = $2`, [id, user.userId]);
  return r.rows[0] || null;
}

async function byExternal(user, ext) {
  const r = await db.query(`SELECT ${COLS} FROM conversations WHERE user_id = $1 AND external_id = $2`, [user.userId, ext]);
  return r.rows[0] || null;
}

function cleanContent(c) {
  if (typeof c === 'string') return c.slice(0, MAX_TEXT);
  if (Array.isArray(c)) {
    return c.filter((p) => p && typeof p.type === 'string').slice(0, 50).map((p) => (p.type === 'text' ? { type: 'text', text: String(p.text || '').slice(0, MAX_TEXT) } : p));
  }
  return '';
}

function cleanToolCalls(tc) {
  if (!Array.isArray(tc) || !tc.length) return null;
  return tc.slice(0, 50).map((t) => {
    let args = t.arguments;
    if (typeof args === 'string') { try { args = JSON.parse(args); } catch { args = { raw: args.slice(0, 20000) }; } }
    return { id: String(t.id || '').slice(0, 200), name: String(t.name || '').slice(0, 100), arguments: args && typeof args === 'object' ? args : {} };
  });
}

// PUT: body {title?, model?, conversation_id?, source?: 'cli'|'editor', meta?: {folder}}. With conversation_id (an app
// conversation being continued in the terminal or the Code view) it links that conversation to the external id.
// Otherwise returns the linked conversation or creates one with `source` (default 'cli'; it applies only on create).
// `meta` is merged on every call (find, link or create). 200 = existing/linked, 201 = created.
async function putExternal(req, res, { external_id: ext }) {
  if (!EXT.test(ext)) return error(res, 400, 'external_id may only use letters, digits and . : _ -', 'invalid_request');
  const b = await readJson(req);
  const source = b.source === undefined || b.source === null ? 'cli' : b.source;
  if (!EXTERNAL_SOURCES.has(source)) return error(res, 400, "source must be 'cli' or 'editor'", 'invalid_request');
  const meta = cleanMeta(b.meta);
  if (!meta.ok) return error(res, 400, meta.message, 'invalid_request');
  const mp = metaParam(meta);
  const found = await byExternal(req.user, ext);
  if (b.conversation_id) {
    const conv = await ownConv(req.user, String(b.conversation_id));
    if (!conv) return error(res, 404, 'conversation not found', 'not_found');
    if (found && found.id !== conv.id) return error(res, 409, 'that terminal session is already linked to another conversation', 'conflict');
    // Re-link: the conversation now follows this terminal session (the newest place it is being continued).
    const r = await db.query(`UPDATE conversations SET external_id = $2, meta = ${mergeMeta(3)}, updated_at = now() WHERE id = $1 RETURNING ${COLS}`, [conv.id, ext, mp]);
    return json(res, 200, r.rows[0]);
  }
  if (found) {
    // Terminal-made conversations follow OpenCode's title; app conversations keep theirs unless they have none.
    const retitle = b.title && (EXTERNAL_SOURCES.has(found.source) || !found.title) && b.title !== found.title;
    if (retitle || mp) {
      const r = await db.query(`UPDATE conversations SET title = CASE WHEN $2::boolean THEN $3 ELSE title END, meta = ${mergeMeta(4)} WHERE id = $1 RETURNING ${COLS}`,
        [found.id, !!retitle, retitle ? String(b.title).slice(0, 200) : null, mp]);
      return json(res, 200, r.rows[0]);
    }
    return json(res, 200, found);
  }
  try {
    const r = await db.query(
      `INSERT INTO conversations (user_id, title, model, source, external_id, meta)
       VALUES ($1, $2, $3, $4, $5, jsonb_strip_nulls(COALESCE($6::jsonb, '{}'::jsonb))) RETURNING ${COLS}`,
      [req.user.userId, b.title ? String(b.title).slice(0, 200) : null, String(b.model || 'coder').slice(0, 100), source, ext, mp]);
    return json(res, 201, r.rows[0]);
  } catch (e) {
    if (e.code === '23505') { // created by a parallel call: still merge this call's meta
      const again = await byExternal(req.user, ext);
      if (again && mp) return json(res, 200, (await db.query(`UPDATE conversations SET meta = ${mergeMeta(2)} WHERE id = $1 RETURNING ${COLS}`, [again.id, mp])).rows[0]);
      return json(res, 200, again);
    }
    throw e;
  }
}

async function getExternal(req, res, { external_id: ext }, url) {
  if (!EXT.test(ext)) return error(res, 400, 'bad external_id', 'invalid_request');
  const c = await byExternal(req.user, ext);
  if (!c) return error(res, 404, 'no conversation for that external_id', 'not_found');
  if (url.searchParams.get('messages') === '1') {
    const m = await db.query(
      `SELECT * FROM (SELECT id, role, content, external_id, created_at FROM messages
         WHERE conversation_id = $1 AND role IN ('user','assistant') ORDER BY id DESC LIMIT 200) t ORDER BY id`, [c.id]);
    return json(res, 200, { ...c, messages: m.rows });
  }
  json(res, 200, c);
}

// POST /api/conversations/:id/import {messages:[{external_id, role, content, reasoning?, tool_calls?, tool_call_id?, name?, ok?, model?, usage?}]}
async function importMessages(req, res, { id }) {
  const conv = await ownConv(req.user, id);
  if (!conv) return error(res, 404, 'conversation not found', 'not_found');
  const b = await readJson(req);
  if (!Array.isArray(b.messages) || !b.messages.length) return error(res, 400, 'messages must be a non-empty array', 'invalid_request');
  if (b.messages.length > MAX_IMPORT) return error(res, 400, `at most ${MAX_IMPORT} messages per call`, 'invalid_request');
  for (const m of b.messages) {
    if (!m || !ROLES.has(m.role)) return error(res, 400, 'each message needs role user, assistant or tool', 'invalid_request');
    if (m.external_id !== undefined && m.external_id !== null && !EXT.test(String(m.external_id))) return error(res, 400, 'bad message external_id', 'invalid_request');
    if (m.role === 'tool' && !m.tool_call_id) return error(res, 400, 'tool messages need tool_call_id', 'invalid_request');
  }
  const ids = [];
  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');
    for (const m of b.messages) {
      const vals = [conv.id, m.role, JSON.stringify(cleanContent(m.content)), m.reasoning ? String(m.reasoning).slice(0, MAX_TEXT) : null,
        m.model ? String(m.model).slice(0, 100) : null, m.usage && typeof m.usage === 'object' ? m.usage : null,
        (() => { const tc = m.role === 'assistant' ? cleanToolCalls(m.tool_calls) : null; return tc ? JSON.stringify(tc) : null; })(),
        m.tool_call_id ? String(m.tool_call_id).slice(0, 200) : null, m.name ? String(m.name).slice(0, 100) : null,
        m.ok === undefined || m.ok === null ? null : !!m.ok, m.external_id ? String(m.external_id) : null];
      const r = m.external_id
        ? await client.query(
          `INSERT INTO messages (conversation_id, role, content, reasoning, model, usage, tool_calls, tool_call_id, name, ok, external_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10,$11)
           ON CONFLICT (conversation_id, external_id) WHERE external_id IS NOT NULL
           DO UPDATE SET role = EXCLUDED.role, content = EXCLUDED.content, reasoning = COALESCE(EXCLUDED.reasoning, messages.reasoning),
             model = COALESCE(EXCLUDED.model, messages.model), usage = COALESCE(EXCLUDED.usage, messages.usage),
             tool_calls = COALESCE(EXCLUDED.tool_calls, messages.tool_calls), tool_call_id = EXCLUDED.tool_call_id,
             name = EXCLUDED.name, ok = COALESCE(EXCLUDED.ok, messages.ok)
           RETURNING id`, vals)
        : await client.query(
          `INSERT INTO messages (conversation_id, role, content, reasoning, model, usage, tool_calls, tool_call_id, name, ok, external_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10,$11) RETURNING id`, vals);
      ids.push(r.rows[0].id);
    }
    const firstUser = b.messages.find((m) => m.role === 'user');
    await client.query(`UPDATE conversations SET updated_at = now(), title = COALESCE(title, $2) WHERE id = $1`,
      [conv.id, firstUser ? titleFrom(cleanContent(firstUser.content)) : null]);
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
  json(res, 200, { imported: ids.length, ids });
}

// POST /api/tools/:name/run {args}
async function runTool(req, res, { name }) {
  if (!DIRECT_TOOLS.includes(name)) {
    if (tools.PC_TOOLS.includes(name) || tools.NEEDS_APPROVAL.has(name)) return error(res, 403, `${name} cannot be run directly: it acts on a computer and needs approval in a conversation`, 'forbidden');
    return error(res, 404, `unknown tool ${name}`, 'not_found');
  }
  if (!tools.availability({ userId: req.user.userId })[name]) return error(res, 503, `${name} is not available right now`, 'tool_unavailable');
  const b = await readJson(req);
  const args = b.args && typeof b.args === 'object' && !Array.isArray(b.args) ? b.args : {};
  const r = await tools.run(name, args, { userId: req.user.userId, signal: clientGone(req, res) });
  json(res, 200, { ok: !!r.ok, result: r.result, ...(r.file ? { file: r.file } : {}) });
}

function register(router) {
  router.add('PUT', '/api/conversations/external/:external_id', putExternal);
  router.add('GET', '/api/conversations/external/:external_id', getExternal);
  router.add('POST', '/api/conversations/:id/import', importMessages);
  router.add('POST', '/api/tools/:name/run', runTool);
}

module.exports = { register, DIRECT_TOOLS };
