'use strict';
// A linked computer's folders from the app (docs/contracts.md section 34, WP-R4). Each call becomes one `files` frame
// to that computer (node/engine/files.js), which only reaches the roots it allows itself.
//   GET  /api/computers/:name/roots                       {data:[{id, label, write}]}
//   GET  /api/computers/:name/files?root=&path=           the folder's entries
//   GET  /api/computers/:name/file?root=&path=            {path, text|null, binary, size, mtime_ms, sha256}
//   PUT  /api/computers/:name/file {root, path, text, base_sha256?, create?, confirm?}
//   POST /api/computers/:name/search {root, path, query, case_sensitive?, max?}
//   GET  /api/computers/:name/git?root=&path=             {branch, upstream, ahead, behind, files}
//   GET  /api/computers/:name/git/diff?root=&path=&file=&staged=0|1
//   POST /api/computers/:name/run {root, cwd, command, timeout_s?, confirm:true}
//   POST   /api/computers/:name/sessions {root, path, prompt?, mode:'full', confirm:true}  -> 201 {id, live_id, computer, folder}
//   GET    /api/computers/:name/sessions                 {data:[{id, live_id, folder, started_at}]}
//   DELETE /api/computers/:name/sessions/:id             {stopped:true}
//   (sessions: docs/contracts.md section 36, WP-R6)
// Owner only (403 forbidden), scope computers (the path maps to it). Writes and runs are audit-logged without the file
// text or the output.
const crypto = require('crypto');
const nodes = require('../nodes');
const audit = require('../audit');
const auth = require('../auth');
const db = require('../db');
const live = require('../live');
const config = require('../config');
const settings = require('../settings');
const { json, error, readJson } = require('../http');

const OWNER = () => process.env.TEKNIK_OWNER || 'owner';
const STATUS = { outside_root: 400, bad_args: 400, no_root: 404, not_found: 404, read_only: 403, changed: 409, exists: 409, too_large: 413, not_a_repo: 409, failed: 502, timeout: 504 };
const ROOT_ID = /^[\w-]{1,40}$/;

// The caller's connected computer by name, with files. Sends the error itself and returns null otherwise.
function target(req, res, name) {
  if (!req.user || req.user.userName !== OWNER()) { error(res, 403, 'only the owner can use computers', 'forbidden'); return null; }
  const mine = nodes.forUser(req.user.userId).filter((n) => n.name === name);
  if (!mine.length) { error(res, 404, `${name} is not connected`, 'not_found'); return null; }
  const node = mine.find((n) => n.capabilities && n.capabilities.files === true);
  if (!node) { error(res, 409, `${name} runs an older Teknik Core (or has computer tools off), so its folders cannot be opened from here`, 'not_supported'); return null; }
  return node;
}

function str(v, name, { optional = false, max = 4096 } = {}) {
  if (v === undefined || v === null || v === '') { if (optional) return ''; throw Object.assign(new Error(`${name} is required`), { status: 400 }); }
  if (typeof v !== 'string' || v.length > max || v.includes('\0')) throw Object.assign(new Error(`${name} is not valid`), { status: 400 });
  return v;
}
function rootArg(v) {
  const r = str(v, 'root', { max: 40 });
  if (!ROOT_ID.test(r)) throw Object.assign(new Error('root is not valid'), { status: 400 });
  return r;
}

// Answers with a node's answer: the result (through shape), or its error code mapped to an HTTP status.
function reply(res, out, shape = (x) => x) {
  if (out.ok) return json(res, 200, shape(out.result));
  const code = out.code || 'failed';
  const status = STATUS[code] || 502;
  const body = { error: { message: out.error || 'the computer could not do that', type: code, code: status } };
  if (code === 'changed') body.sha256 = out.result && typeof out.result.sha256 === 'string' ? out.result.sha256 : null;
  return json(res, status, body);
}
async function call(res, node, op, args, timeoutS) { reply(res, await nodes.files(node, op, args, timeoutS)); }
const dataOf = (r) => ({ data: Array.isArray(r) ? r : [] });
const qs = (url, k) => url.searchParams.get(k);

async function roots(req, res, p) {
  const node = target(req, res, p.name); if (!node) return;
  reply(res, await nodes.files(node, 'roots', {}), dataOf);
}

async function list(req, res, p, url) {
  const node = target(req, res, p.name); if (!node) return;
  await call(res, node, 'list', { root: rootArg(qs(url, 'root')), path: str(qs(url, 'path'), 'path', { optional: true }) });
}

async function read(req, res, p, url) {
  const node = target(req, res, p.name); if (!node) return;
  await call(res, node, 'read', { root: rootArg(qs(url, 'root')), path: str(qs(url, 'path'), 'path') });
}

async function write(req, res, p) {
  const node = target(req, res, p.name); if (!node) return;
  const b = await readJson(req);
  const args = { root: rootArg(b.root), path: str(b.path, 'path'), text: typeof b.text === 'string' ? b.text : null };
  if (args.text === null) return error(res, 400, 'text must be a string', 'invalid_request');
  const base = typeof b.base_sha256 === 'string' && b.base_sha256 ? b.base_sha256 : null;
  if (base) args.base_sha256 = base;
  // Overwriting a file without saying which version you saw needs confirm:true. The computer knows whether the file
  // exists: without confirm the write is sent as create-only, and "exists" becomes confirm_required.
  const asked = b.create === true || (!base && b.confirm !== true);
  if (asked) args.create = true;
  const out = await nodes.files(node, 'write', args);
  if (!out.ok && out.code === 'exists' && b.create !== true) return error(res, 400, `${args.path} exists on ${node.name}: send confirm:true to overwrite it (or base_sha256 from when you opened it)`, 'confirm_required');
  if (!out.ok) return reply(res, out);
  audit.event(req, 'computer.files.write', node.name, { computer: node.name, root: args.root, path: args.path, size: out.result && out.result.size });
  json(res, 200, out.result);
}

async function search(req, res, p) {
  const node = target(req, res, p.name); if (!node) return;
  const b = await readJson(req);
  const args = { root: rootArg(b.root), path: str(b.path, 'path', { optional: true }), query: str(b.query, 'query', { max: 1000 }), case_sensitive: b.case_sensitive === true };
  if (b.max !== undefined) args.max = Math.min(Math.max(Number(b.max) || 1, 1), 10000);
  reply(res, await nodes.files(node, 'search', args, 60), dataOf);
}

async function gitStatus(req, res, p, url) {
  const node = target(req, res, p.name); if (!node) return;
  await call(res, node, 'git_status', { root: rootArg(qs(url, 'root')), path: str(qs(url, 'path'), 'path', { optional: true }) });
}

async function gitDiff(req, res, p, url) {
  const node = target(req, res, p.name); if (!node) return;
  await call(res, node, 'git_diff', { root: rootArg(qs(url, 'root')), path: str(qs(url, 'path'), 'path', { optional: true }), file: str(qs(url, 'file'), 'file'), staged: /^(1|true|yes)$/i.test(qs(url, 'staged') || '') });
}

async function run(req, res, p) {
  const node = target(req, res, p.name); if (!node) return;
  const b = await readJson(req);
  const args = { root: rootArg(b.root), cwd: str(b.cwd, 'cwd', { optional: true }), command: str(b.command, 'command', { max: 20000 }) };
  if (!args.command.trim()) return error(res, 400, 'command is required', 'invalid_request');
  args.timeout_s = Math.min(Math.max(Math.round(Number(b.timeout_s)) || 120, 1), 600);
  if (b.confirm !== true) return error(res, 400, `running a command on ${node.name} needs confirm:true`, 'confirm_required');
  const out = await nodes.files(node, 'run', args, args.timeout_s);
  audit.event(req, 'computer.run', node.name, { computer: node.name, root: args.root, cwd: args.cwd, command: args.command, exit: out.ok && out.result ? out.result.code : null, ...(out.ok ? {} : { failed: out.code || 'failed' }) });
  reply(res, out);
}

// ---------- coding sessions on a computer (section 36, WP-R6) ----------
// POST mints a 24 h key (chat, conversations, tools) for the owner, and the computer runs `teknik code --headless
// --share=full` in that folder with it. The session is the live session the child shares (section 35). It ends when
// that live session ends (stop in the app, the terminal's /unshare, the key revoked, the host gone), when the child
// exits (session_ended), or on DELETE; each way revokes the key and tells the computer to stop. Sessions are kept in
// memory: after a Core restart the key still ends by itself within 24 hours.
const SESSION_SCOPES = ['chat', 'conversations', 'tools'];
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const sessions = new Map(); // id -> {id, userId, computer, nodeKey, keyId, live_id, folder, root, path, started_at}
const START_TIMEOUT_S = () => Number(process.env.TEKNIK_SESSION_START_TIMEOUT_S) || 60;
let watch = null;

async function revokeKey(keyId) {
  try {
    const r = await db.query('UPDATE api_keys SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL', [keyId]);
    if (r.rowCount) auth.emitRevoke('key', keyId); // this process at once (NOTIFY covers others)
  } catch (e) { console.error('[sessions] could not revoke a session key', e.message); }
}
// Ends one session: the key is revoked, the computer told to stop (unless it said it ended), the live session ended.
async function endSession(s, why, { tellNode = true } = {}) {
  if (!sessions.has(s.id)) return;
  sessions.delete(s.id);
  if (tellNode) nodes.sessionStop(nodes.byKey(s.nodeKey), s.id);
  const l = s.live_id ? live._sessions.get(s.live_id) : null;
  if (l && !l.ended) live.end(l, why === 'exited' ? 'host_gone' : 'stopped');
  await revokeKey(s.keyId);
  if (!sessions.size && watch) { clearInterval(watch); watch = null; }
}
// The live session a session's key shares, if it is still open: the reported id when it belongs to that key, else
// any open one of that key.
function liveFor(s) {
  const l = s.live_id && live._sessions.get(s.live_id);
  if (l && l.keyId === Number(s.keyId)) return l;
  for (const x of live._sessions.values()) if (x.keyId === Number(s.keyId) && !x.ended) return x;
  return null;
}
function startWatch() {
  if (watch) return;
  watch = setInterval(() => {
    for (const s of [...sessions.values()]) {
      const l = liveFor(s);
      if (!l || l.ended) endSession(s, 'live_ended').catch(() => {});
      else if (l.id !== s.live_id) s.live_id = l.id; // the child shared again with a new id (the Core forgot it)
    }
  }, Number(process.env.TEKNIK_SESSION_WATCH_MS) || 3000);
  watch.unref();
}
nodes.onSession((node, ev) => {
  const s = sessions.get(ev.id);
  if (ev.t === 'session_ended') { if (s && s.nodeKey === node.key) endSession(s, 'exited', { tellNode: false }).catch(() => {}); return; }
  // A session that started after Core gave up waiting: nobody has it, so stop it.
  if (ev.t === 'session_orphan' && !s) nodes.sessionStop(node, ev.id);
});

// root and path (section 42) let Code in the browser find the sessions of the project it has open.
function sessionView(s) { return { id: s.id, live_id: s.live_id, folder: s.folder, root: s.root, path: s.path, started_at: new Date(s.started_at).toISOString() }; }
function ownerOk(req, res) {
  if (req.user && req.user.userName === OWNER()) return true;
  error(res, 403, 'only the owner can use computers', 'forbidden');
  return false;
}

async function startSession(req, res, p) {
  const node = target(req, res, p.name); if (!node) return;
  const b = await readJson(req);
  const root = rootArg(b.root);
  const rel = str(b.path, 'path', { optional: true }).replace(/^\/+|\/+$/g, '');
  const prompt = b.prompt === undefined || b.prompt === null ? '' : b.prompt;
  if (typeof prompt !== 'string' || prompt.length > 32 * 1024 || prompt.includes('\0')) return error(res, 400, 'prompt must be text of at most 32 KB', 'invalid_request');
  if (b.mode !== undefined && b.mode !== 'full') return error(res, 400, "mode is 'full' (a session you can steer)", 'invalid_request');
  if (b.confirm !== true) return error(res, 400, `starting a coding session on ${node.name} needs confirm:true`, 'confirm_required');
  const info = (node.capabilities && node.capabilities.session_info) || {};
  if (!node.capabilities.sessions) {
    const why = !info.on ? `Coding sessions are turned off on ${node.name}. Turn them on there: teknik-core settings set sessions on`
      : !info.teknik ? `${node.name} has no teknik command, so it cannot start a coding session. Install the Teknik command there first.`
        : `${node.name} has no OpenCode, so it cannot start a coding session. Run \`teknik code --setup\` there first.`;
    return error(res, 409, why, 'sessions_off');
  }
  const r = (node.capabilities.roots || []).find((x) => x.id === root);
  if (!r) return error(res, 404, `${node.name} has no folder "${root}"`, 'no_root');
  if (!r.write) return error(res, 403, `${r.label} is read-only on ${node.name}, so a coding session cannot change it`, 'read_only');
  const open = [...sessions.values()].filter((s) => s.nodeKey === node.key).length;
  if (open >= 3) return error(res, 429, `${node.name} already runs ${open} coding sessions; stop one first`, 'too_many_sessions');
  const shared = live.list(req.user.userId).filter((x) => x.state !== 'ended').length;
  if (shared >= live.LIMITS.perUser) return error(res, 429, `you already share ${shared} live sessions; stop one first`, 'too_many_sessions');

  const folder = rel ? `${r.label}/${rel}` : r.label;
  const keyName = `Session on ${node.name} (${folder})`.slice(0, 120);
  const minted = await auth.insertApiKey(db, req.user.userId, keyName, SESSION_SCOPES, { expiresAt: new Date(Date.now() + SESSION_TTL_MS) });
  const id = crypto.randomBytes(8).toString('hex');
  const core = String(config.publicUrl || '').replace(/\/+$/, '');
  // The session key has no admin scope, so the session cannot read the settings itself: the owner's custom
  // instructions (and nothing else from the settings) travel in the frame (section 36).
  let instructions = '';
  try { instructions = String((await settings.get(req.user.userId)).instructions || '').slice(0, 8000); } catch { instructions = ''; }
  const out = await nodes.sessionStart(node, { id, root, path: rel, core, key: minted.key, prompt, instructions, mode: 'full' }, START_TIMEOUT_S());
  const failed = async (status, message, type) => {
    if (out.code === 'timeout') nodes.sessionStop(node, id);
    await revokeKey(minted.id);
    audit.event(req, 'computer.session.start', node.name, { computer: node.name, root, path: rel, id, failed: type });
    return error(res, status, message, type);
  };
  if (!out.ok) {
    if (out.code === 'timeout') return failed(504, out.message, 'timeout');
    const status = { sessions_off: 409, too_many_sessions: 429, no_root: 404, not_found: 404, outside_root: 400, read_only: 403, bad_args: 400 }[out.code] || 502;
    return failed(status, out.message, out.code || 'failed');
  }
  const s = { id, userId: req.user.userId, computer: node.name, nodeKey: node.key, keyId: Number(minted.id), live_id: out.live_id, folder, root, path: rel, started_at: Date.now() };
  // The live session must be the one this key shares, never another of the owner's.
  const l = liveFor(s);
  if (!l) { nodes.sessionStop(node, id); return failed(502, `${node.name} started the session but it was not shared with this Core`, 'failed'); }
  s.live_id = l.id;
  sessions.set(id, s);
  startWatch();
  audit.event(req, 'computer.session.start', node.name, { computer: node.name, root, path: rel, id, live_id: s.live_id, prompt_length: prompt.length });
  json(res, 201, { id, live_id: s.live_id, computer: node.name, folder, root, path: rel });
}

async function listSessions(req, res, p) {
  if (!ownerOk(req, res)) return;
  const data = [...sessions.values()].filter((s) => s.userId === req.user.userId && s.computer === p.name).sort((a, b) => b.started_at - a.started_at).map(sessionView);
  json(res, 200, { data });
}

async function stopSession(req, res, p) {
  if (!ownerOk(req, res)) return;
  const s = sessions.get(String(p.id || ''));
  if (!s || s.userId !== req.user.userId || s.computer !== p.name) return error(res, 404, 'no such session', 'not_found');
  await endSession(s, 'stopped');
  audit.event(req, 'computer.session.stop', s.computer, { computer: s.computer, id: s.id });
  json(res, 200, { stopped: true });
}

function register(router) {
  router.add('GET', '/api/computers/:name/roots', roots);
  router.add('GET', '/api/computers/:name/files', list);
  router.add('GET', '/api/computers/:name/file', read);
  router.add('PUT', '/api/computers/:name/file', write);
  router.add('POST', '/api/computers/:name/search', search);
  router.add('GET', '/api/computers/:name/git', gitStatus);
  router.add('GET', '/api/computers/:name/git/diff', gitDiff);
  router.add('POST', '/api/computers/:name/run', run);
  router.add('POST', '/api/computers/:name/sessions', startSession);
  router.add('GET', '/api/computers/:name/sessions', listSessions);
  router.add('DELETE', '/api/computers/:name/sessions/:id', stopSession);
}

module.exports = { register, STATUS, _sessions: sessions, endSession };
