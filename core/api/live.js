'use strict';
// Live sessions API (docs/contracts.md section 35). Scope `conversations` on every route; a session is visible only to
// the user who shared it, and its host routes only to the API key that created it.
//   POST   /api/live               host: share a terminal session        -> 201 {id, mode, expires_idle_s}
//   GET    /api/live/:id/host      host: SSE of commands (message, permission_reply, interrupt, stop)
//   POST   /api/live/:id/events    host: {events:[...]}                  -> {ok, last_seq}
//   GET    /api/live               viewer: {data:[summary]} newest first
//   GET    /api/live/:id           viewer: summary + events (the last 500)
//   GET    /api/live/:id/stream    viewer: SSE of events, Last-Event-ID resumes
//   POST   /api/live/:id/input     viewer: {type:'message', text} | {type:'interrupt'} -> 202
//   DELETE /api/live/:id           host or viewer: stop sharing (the terminal session keeps running)
const db = require('../db');
const audit = require('../audit');
const live = require('../live');
const { json, error, readBody, readJson } = require('../http');
const { startSSE } = require('../sse');

const MAX_EVENTS_BODY = 256 * 1024;

// Turns LiveError into the HTTP answer; anything else is rethrown.
function guard(fn) {
  return async (req, res, params, url) => {
    try { return await fn(req, res, params, url); } catch (e) {
      if (e instanceof live.LiveError) return error(res, e.status, e.message, e.type);
      throw e;
    }
  };
}

const lastId = (req, url) => {
  const h = req.headers['last-event-id'];
  const q = url.searchParams.get('after');
  const n = Number(h !== undefined && h !== '' ? h : q);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
};

async function create(req, res) {
  const b = await readJson(req);
  if (b && b.conversation_id) {
    const c = await db.query('SELECT 1 FROM conversations WHERE id::text = $1 AND user_id = $2', [String(b.conversation_id).toLowerCase(), req.user.userId]);
    if (!c.rowCount) return error(res, 400, 'conversation_id is not one of your conversations', 'invalid_request');
  }
  const s = live.create(req.user, b);
  audit.event(req, 'live.start', `live:${s.id}`, { id: s.id, kind: s.kind, mode: s.mode });
  json(res, 201, { id: s.id, mode: s.mode, expires_idle_s: Math.round(live.LIMITS.idleMs / 1000) });
}

async function hostStream(req, res, { id }, url) {
  const s = live.forHost(req.user, id);
  startSSE(res);
  res.write(': live host\n\n');
  live.attachHost(s, res, lastId(req, url));
}

async function events(req, res, { id }) {
  const s = live.forHost(req.user, id);
  if (Number(req.headers['content-length'] || 0) > MAX_EVENTS_BODY) return error(res, 413, 'at most 256 KB of events per call', 'invalid_request');
  const buf = await readBody(req);
  if (buf.length > MAX_EVENTS_BODY) return error(res, 413, 'at most 256 KB of events per call', 'invalid_request');
  let b;
  try { b = buf.length ? JSON.parse(buf.toString('utf8')) : {}; } catch { return error(res, 400, 'body is not valid JSON', 'invalid_request'); }
  const last = live.hostEvents(s, b && b.events);
  json(res, 200, { ok: true, last_seq: last });
}

async function list(req, res) {
  json(res, 200, { data: live.list(req.user.userId) });
}

async function get(req, res, { id }) {
  const s = live.forViewer(req.user, id);
  json(res, 200, { ...live.summary(s), events: s.events.slice(-500).map((x) => x.ev) });
}

async function stream(req, res, { id }, url) {
  const s = live.forViewer(req.user, id);
  startSSE(res);
  res.write(': live\n\n');
  live.attachViewer(s, res, lastId(req, url));
}

async function input(req, res, { id }) {
  const s = live.forViewer(req.user, id);
  const b = await readJson(req);
  const r = live.input(s, b);
  audit.event(req, 'live.input', `live:${s.id}`, { id: s.id, type: r.type, length: r.length });
  json(res, 202, { ok: true });
}

async function stop(req, res, { id }) {
  const s = live.forViewer(req.user, id);
  if (s.ended) return error(res, 404, 'no live session with that id', 'not_found');
  const by = req.user.keyId && Number(req.user.keyId) === s.keyId ? 'host' : 'viewer';
  live.stop(s, 'stopped');
  audit.event(req, 'live.stop', `live:${s.id}`, { id: s.id, by });
  json(res, 200, { ended: true });
}

function register(router) {
  const o = { scope: 'conversations' };
  router.add('POST', '/api/live', guard(create), o);
  router.add('GET', '/api/live', guard(list), o);
  router.add('GET', '/api/live/:id/host', guard(hostStream), o);
  router.add('POST', '/api/live/:id/events', guard(events), o);
  router.add('GET', '/api/live/:id/stream', guard(stream), o);
  router.add('POST', '/api/live/:id/input', guard(input), o);
  router.add('GET', '/api/live/:id', guard(get), o);
  router.add('DELETE', '/api/live/:id', guard(stop), o);
}

module.exports = { register };
