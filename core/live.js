'use strict';
// Live sessions (docs/contracts.md section 35): a terminal session (`teknik code --share`, `teknik chat --share`)
// shares itself with its owner's Core so the app can watch it, send messages, interrupt it and answer its
// permission requests. Sessions live in this process's memory only; a Core restart ends them (the mirrored
// conversation keeps the transcript). Routes are in core/api/live.js; the approvals inbox reads approvalItems().
//
// One session: {id, userId, keyId, kind, mode, title, folder, host, remote, computer, conversation_id, agent, state,
// started_at, last_event_at, events (ring buffer), seq, host stream, queued commands, viewers, open permissions}.
const crypto = require('crypto');
const auth = require('./auth');

const LIMITS = {
  perUser: 5,
  bufferEvents: 2000,
  bufferBytes: 2 * 1024 * 1024,
  textMax: 16 * 1024,
  previewMax: 4000,
  firstHostMs: 30000, // the host must open /host this soon after POST /api/live
  idleMs: 120000, // no host stream (or no event) for this long ends the session
  keepEndedMs: 10 * 60 * 1000, // GET still answers (state: ended) this long
  pingMs: 15000,
  sweepMs: 5000,
};

const EVENT_TYPES = ['hello', 'user_message', 'text', 'text_end', 'reasoning', 'tool', 'permission', 'permission_resolved', 'status', 'end'];
const REPLIES = ['once', 'always', 'reject'];
const sessions = new Map();
let sweepTimer = null;

const now = () => Date.now();
const iso = (t) => new Date(t).toISOString();
const str = (v, n) => (v == null ? '' : String(v)).slice(0, n);
const CONTROL = /[\u0000-\u001f\u007f]/;
const alive = (res) => !!res && !res.writableEnded && !res.destroyed;

class LiveError extends Error {
  constructor(status, message, type) { super(message); this.status = status; this.type = type; }
}
const bad = (m) => new LiveError(400, m, 'invalid_request');
const notFound = () => new LiveError(404, 'no live session with that id', 'not_found');

// Optional text fields of POST /api/live, checked like section 27 (no control characters, length caps).
function field(b, name, max, { required = false } = {}) {
  const v = b[name];
  if (v === undefined || v === null || v === '') {
    if (required) throw bad(`${name} is required`);
    return null;
  }
  if (typeof v !== 'string') throw bad(`${name} must be text`);
  if (v.length > max) throw bad(`${name} is longer than ${max} characters`);
  if (CONTROL.test(v)) throw bad(`${name} has control characters`);
  return v;
}

function summary(s) {
  return {
    id: s.id, kind: s.kind, mode: s.mode, title: s.title, folder: s.folder, host: s.host, remote: s.remote,
    computer: s.computer, conversation_id: s.conversation_id, agent: s.agent, state: s.ended ? 'ended' : s.state,
    waiting: s.ended || s.mode === 'view' ? 0 : [...s.permissions.values()].filter((p) => !p.sent).length,
    started_at: iso(s.started_at), last_event_at: s.last_event_at ? iso(s.last_event_at) : null,
  };
}

// ---------- create ----------

function create(user, body) {
  if (!user || !user.keyId) throw new LiveError(403, 'a live session is shared by a program signed in with an API key (teknik code --share)', 'forbidden');
  const b = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const kind = b.kind === undefined ? 'code' : b.kind;
  if (!['code', 'chat'].includes(kind)) throw bad("kind is 'code' or 'chat'");
  const mode = b.mode === undefined ? 'full' : b.mode;
  if (!['full', 'view'].includes(mode)) throw bad("mode is 'full' or 'view'");
  const title = field(b, 'title', 200) || (kind === 'chat' ? 'Terminal chat' : 'Terminal session');
  const folder = field(b, 'folder', 1024);
  const host = field(b, 'host', 255);
  const remote = field(b, 'remote', 255);
  const computer = field(b, 'computer', 80);
  if (computer && !/^[\w.@-]{1,80}$/.test(computer)) throw bad('computer is a computer name (letters, digits, . _ @ -)');
  const conv = b.conversation_id == null || b.conversation_id === '' ? null : String(b.conversation_id).toLowerCase();
  if (conv && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(conv)) throw bad('conversation_id is a conversation id');
  if (kind === 'chat' && !conv) throw bad("kind 'chat' needs conversation_id");
  const a = b.agent && typeof b.agent === 'object' ? b.agent : {};
  const agent = { name: str(a.name, 80) || null, version: str(a.version, 80) || null };
  const open = [...sessions.values()].filter((s) => s.userId === user.userId && !s.ended).length;
  if (open >= LIMITS.perUser) throw new LiveError(429, `you already share ${open} live sessions; stop one first`, 'too_many_sessions');

  const id = crypto.randomBytes(16).toString('base64url');
  const s = {
    id, userId: user.userId, keyId: Number(user.keyId), kind, mode, title, folder, host, remote, computer,
    conversation_id: conv, agent, state: 'idle', started_at: now(), last_event_at: null, last_host_at: now(),
    events: [], bytes: 0, seq: 0, cmdSeq: 0, commands: [], hostRes: null, hostOpened: false, viewers: new Set(),
    permissions: new Map(), ended: false, endReason: null, ended_at: null, pings: new Set(),
  };
  sessions.set(id, s);
  startSweep();
  return s;
}

// ---------- lookups ----------

// A session the user can see (viewer routes). Ended ones stay visible until dropped.
function forViewer(user, id) {
  const s = sessions.get(String(id || ''));
  if (!s || s.userId !== user.userId) throw notFound();
  return s;
}
// A session the calling key created and that is still open (host routes).
function forHost(user, id) {
  const s = sessions.get(String(id || ''));
  if (!s || s.ended || s.userId !== user.userId || !user.keyId || s.keyId !== Number(user.keyId)) throw notFound();
  return s;
}

function list(userId) {
  return [...sessions.values()].filter((s) => s.userId === userId).sort((a, b) => b.started_at - a.started_at).map(summary);
}

// ---------- events from the host ----------

function cleanEvent(e) {
  if (!e || typeof e !== 'object' || Array.isArray(e)) throw bad('each event is an object with a type');
  const type = e.type;
  if (!EVENT_TYPES.includes(type)) throw bad(`unknown event type ${JSON.stringify(String(type)).slice(0, 60)}`);
  const T = (v) => str(v, LIMITS.textMax);
  const P = (v) => str(typeof v === 'string' ? v : v == null ? '' : JSON.stringify(v), LIMITS.previewMax);
  switch (type) {
    case 'hello': return { type, agent: str(e.agent, 80), version: str(e.version, 80), folder: str(e.folder, 1024), host: str(e.host, 255), model: str(e.model, 200) };
    case 'user_message': return { type, text: T(e.text), from: e.from === 'app' ? 'app' : 'terminal' };
    case 'text': return { type, part_id: str(e.part_id, 200), delta: T(e.delta) };
    case 'text_end': return { type, part_id: str(e.part_id, 200) };
    case 'reasoning': return { type, part_id: str(e.part_id, 200), delta: T(e.delta) };
    case 'tool': {
      const status = ['running', 'ok', 'error'].includes(e.status) ? e.status : 'running';
      const out = { type, call_id: str(e.call_id, 200), name: str(e.name, 200), input_preview: P(e.input_preview), status };
      if (e.output_preview != null) out.output_preview = P(e.output_preview);
      if (e.subagent != null) out.subagent = str(e.subagent, 200);
      return out;
    }
    case 'permission': {
      const request_id = str(e.request_id, 200);
      if (!request_id) throw bad('permission needs request_id');
      const resources = (Array.isArray(e.resources) ? e.resources : []).slice(0, 50).map((r) => str(r, 1024));
      return { type, request_id, action: str(e.action, 200), resources, metadata_preview: P(e.metadata_preview) };
    }
    case 'permission_resolved': {
      if (!REPLIES.includes(e.reply)) throw bad('permission_resolved reply is once, always or reject');
      return { type, request_id: str(e.request_id, 200), reply: e.reply, by: e.by === 'app' ? 'app' : 'terminal' };
    }
    case 'status': {
      const out = { type, state: e.state === 'busy' ? 'busy' : 'idle' };
      if (e.step != null) out.step = str(e.step, 200);
      return out;
    }
    case 'end': return { type, reason: str(e.reason, 200) || 'ended' };
    default: throw bad('unknown event type'); // not reached
  }
}

function writeViewer(res, ev) {
  if (!alive(res)) return;
  res.write(`id: ${ev.seq}\nevent: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
}

// Adds one event to the buffer and fans it out to viewers.
function push(s, ev) {
  s.seq += 1;
  const full = { ...ev, seq: s.seq, at: iso(now()) };
  const size = Buffer.byteLength(JSON.stringify(full));
  s.events.push({ ev: full, size });
  s.bytes += size;
  while (s.events.length > LIMITS.bufferEvents || (s.bytes > LIMITS.bufferBytes && s.events.length > 1)) s.bytes -= s.events.shift().size;
  for (const res of s.viewers) writeViewer(res, full);
  return full;
}

// POST /api/live/:id/events. Validates the whole call first: one bad event refuses all of them.
function hostEvents(s, events) {
  if (!Array.isArray(events) || !events.length || events.length > 200) throw bad('events is a list of 1 to 200 events');
  const clean = events.map(cleanEvent);
  s.last_host_at = now();
  let ended = null;
  for (const ev of clean) {
    if (s.ended) break;
    if (ev.type === 'permission') {
      if (s.mode === 'view') continue; // a view-only session takes no answers, so it shows no questions
      s.permissions.set(ev.request_id, { request_id: ev.request_id, action: ev.action, resources: ev.resources, metadata_preview: ev.metadata_preview, created_at: iso(now()), sent: false });
    } else if (ev.type === 'permission_resolved') {
      s.permissions.delete(ev.request_id);
    } else if (ev.type === 'status') s.state = ev.state;
    else if (ev.type === 'hello') s.agent = { name: ev.agent || s.agent.name, version: ev.version || s.agent.version };
    s.last_event_at = now();
    if (ev.type === 'end') { ended = ev.reason; break; }
    push(s, ev);
  }
  if (ended) end(s, ended, { fromHost: true });
  return s.seq;
}

// ---------- commands to the host ----------

function sendCommand(s, cmd) {
  s.cmdSeq += 1;
  const c = { seq: s.cmdSeq, ...cmd };
  s.commands.push(c);
  if (s.commands.length > 200) s.commands.shift();
  if (alive(s.hostRes)) s.hostRes.write(`id: ${c.seq}\nevent: command\ndata: ${JSON.stringify(c)}\n\n`);
  return c;
}

// GET /api/live/:id/host: one stream at a time (a new one replaces the old). Commands the host has not acknowledged
// by seq are sent again on a new stream (`?after=<seq>` or Last-Event-ID skips the ones it already has).
function attachHost(s, res, after = 0) {
  if (s.hostRes && s.hostRes !== res) { try { s.hostRes.end(); } catch { /* gone */ } }
  s.hostRes = res; s.hostOpened = true; s.last_host_at = now();
  for (const c of s.commands) if (c.seq > after) res.write(`id: ${c.seq}\nevent: command\ndata: ${JSON.stringify(c)}\n\n`);
  const ping = setInterval(() => { if (alive(res)) res.write(': ping\n\n'); }, LIMITS.pingMs);
  if (ping.unref) ping.unref();
  res.on('close', () => {
    clearInterval(ping);
    if (s.hostRes === res) { s.hostRes = null; s.last_host_at = now(); }
  });
}

function input(s, b) {
  if (s.ended) throw notFound();
  if (s.mode === 'view') throw new LiveError(409, 'this session is shared view-only', 'view_only');
  const type = b && b.type;
  if (type === 'interrupt') { sendCommand(s, { type: 'interrupt' }); return { type, length: 0 }; }
  if (type !== 'message') throw bad("type is 'message' or 'interrupt'");
  const text = typeof b.text === 'string' ? b.text : '';
  if (!text.trim()) throw bad('text is required');
  if (Buffer.byteLength(text) > 32 * 1024) throw bad('text is longer than 32 KB');
  sendCommand(s, { type: 'message', id: crypto.randomBytes(8).toString('hex'), text });
  return { type, length: text.length };
}

// ---------- viewers ----------

function attachViewer(s, res, after) {
  const from = Number.isFinite(after) && after > 0 ? after : 0;
  for (const { ev } of s.events) if (ev.seq > from) writeViewer(res, ev);
  if (s.ended) { finalEvent(s, res); return; }
  s.viewers.add(res);
  const ping = setInterval(() => { if (alive(res)) res.write(': ping\n\n'); }, LIMITS.pingMs);
  if (ping.unref) ping.unref();
  res.on('close', () => { clearInterval(ping); s.viewers.delete(res); });
}

function finalEvent(s, res) {
  if (!alive(res)) return;
  const last = s.events.length ? s.events[s.events.length - 1].ev : null;
  if (!last || last.type !== 'ended') writeViewer(res, { type: 'ended', reason: s.endReason, seq: s.seq, at: iso(s.ended_at || now()) });
  res.end();
}

// ---------- approvals (section 26, kind live) ----------

function approvalItems(userId) {
  const out = [];
  for (const s of sessions.values()) {
    if (s.userId !== userId || s.ended || s.mode === 'view') continue;
    for (const p of s.permissions.values()) {
      if (p.sent) continue;
      out.push({ session: s, request: p });
    }
  }
  return out;
}

// Sends a permission_reply to the host. false when nothing is waiting (gone, answered, or not this user's).
function decide(userId, liveId, requestId, reply) {
  const s = sessions.get(liveId);
  if (!s || s.ended || s.userId !== userId || s.mode === 'view') return false;
  const p = s.permissions.get(requestId);
  if (!p || p.sent) return false;
  if (!REPLIES.includes(reply)) return false;
  p.sent = true;
  sendCommand(s, { type: 'permission_reply', request_id: requestId, reply });
  return true;
}

// ---------- ending ----------

function end(s, reason, { fromHost = false } = {}) {
  if (s.ended) return;
  if (!fromHost && alive(s.hostRes)) {
    // Tell the host first, then close its stream; the terminal session itself keeps running.
    sendCommand(s, { type: 'stop', reason });
  }
  s.ended = true; s.endReason = reason; s.ended_at = now(); s.state = 'ended';
  s.permissions.clear();
  push(s, { type: 'ended', reason });
  for (const res of s.viewers) { try { res.end(); } catch { /* gone */ } }
  s.viewers.clear();
  if (s.hostRes) { try { s.hostRes.end(); } catch { /* gone */ } s.hostRes = null; }
  s.commands = [];
}

function stop(s, reason = 'stopped') { end(s, reason); }

function sweep() {
  const t = now();
  for (const s of sessions.values()) {
    if (s.ended) { if (t - s.ended_at > LIMITS.keepEndedMs) sessions.delete(s.id); continue; }
    if (!s.hostOpened && t - s.started_at > LIMITS.firstHostMs) { end(s, 'host_gone'); continue; }
    const lastActivity = Math.max(s.last_host_at, s.last_event_at || 0);
    if (!s.hostRes && t - s.last_host_at > LIMITS.idleMs) { end(s, 'host_gone'); continue; }
    if (s.hostRes && t - lastActivity > LIMITS.idleMs) end(s, 'host_gone');
  }
  if (!sessions.size && sweepTimer) { clearInterval(sweepTimer); sweepTimer = null; }
}
function startSweep() {
  if (sweepTimer) return;
  sweepTimer = setInterval(sweep, LIMITS.sweepMs);
  if (sweepTimer.unref) sweepTimer.unref();
}

// Revoking the host's API key ends its sessions (trackKeyRequest closes the stream itself).
auth.onRevoke('key', (keyId) => {
  for (const s of sessions.values()) if (!s.ended && s.keyId === keyId) end(s, 'revoked');
});

function _reset() { for (const s of sessions.values()) if (!s.ended) end(s, 'reset'); sessions.clear(); }

module.exports = {
  LIMITS, EVENT_TYPES, LiveError, create, forViewer, forHost, list, summary, hostEvents, attachHost, sendCommand, input,
  attachViewer, approvalItems, decide, stop, end, sweep, _sessions: sessions, _reset,
};
