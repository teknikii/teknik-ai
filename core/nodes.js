'use strict';
// Node hub: computers running Teknik Core that run models for this Core ("engines"/ "nodes" in the protocol) dial OUT to the core over a WebSocket,
// so the PC never needs an open port. The core sends HTTP-like requests down the
// socket and the node streams the answer from its local llama-swap back up.
//
// Protocol (JSON text frames):
//   node -> core  {t:'hello', name, version, models:[...]}   {t:'models', models:[...]}
//                 {t:'head', id, status, headers}  {t:'chunk', id, data(base64)}  {t:'end', id}  {t:'error', id, message}
//   core -> node  {t:'req', id, method, path, headers, body(base64|null)}  {t:'cancel', id}
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const { ChunkQueue } = require('./queue');
const auth = require('./auth');
const config = require('./config');
const { COMPUTER_NAME, safeComputerName } = require('./computer-name');

const nodes = new Map(); // nodeKey -> node
let wss = null;

function attach(server) {
  wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 * 1024 });
  server.on('upgrade', async (req, socket, head) => {
    if (!req.url.startsWith('/node/connect')) { socket.destroy(); return; }
    let tok = null;
    try { tok = await auth.checkNodeToken(req); } catch (e) { console.error('[nodes] auth error', e.message); }
    if (!tok) { socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n'); socket.destroy(); return; }
    wss.handleUpgrade(req, socket, head, (ws) => onConnect(ws, tok, req));
  });
  // Drop sockets that stop answering pings (PC went to sleep, network dropped).
  const timer = setInterval(() => {
    for (const n of nodes.values()) {
      if (!n.alive) { n.ws.terminate(); continue; }
      n.alive = false;
      try { n.ws.ping(); } catch { /* closed */ }
    }
  }, 20000);
  timer.unref();
  // A revoked (or deleted) node token disconnects its PC at once (pg NOTIFY from migration 010),
  // and a recheck every 60 s catches anything the listener missed.
  auth.startRevokeListener();
  auth.onRevoke('node', (tokenId) => revokeToken(tokenId, 'token revoked'));
  auth.startKeyExpirySweep(); // keys that end by themselves, e.g. a computer session's (contracts section 36)
  fixTokenNames().catch((e) => console.error('[nodes] computer names', e.message));
  const recheck = setInterval(() => recheckTokens().catch((e) => console.error('[nodes] token recheck', e.message)), 60000);
  recheck.unref();
}

function revokeToken(tokenId, why) {
  for (const n of [...nodes.values()]) {
    if (n.tokenId !== Number(tokenId)) continue;
    console.log(`[nodes] ${n.name} ${why}, disconnecting`);
    try { n.ws.close(4001, why); } catch { /* closed */ }
    dropNode(n, why);
    setTimeout(() => { try { n.ws.terminate(); } catch { /* gone */ } }, 1000).unref();
  }
}

async function recheckTokens() {
  const ids = [...new Set([...nodes.values()].map((n) => n.tokenId))];
  if (!ids.length) return;
  const r = await require('./db').query('SELECT id FROM node_tokens WHERE id = ANY($1::bigint[]) AND revoked_at IS NULL', [ids]);
  const ok = new Set(r.rows.map((x) => Number(x.id)));
  for (const id of ids) if (!ok.has(Number(id))) revokeToken(id, 'token no longer valid');
}

function onConnect(ws, tok, req) {
  const key = `token:${tok.id}`;
  const old = nodes.get(key);
  if (old) { console.log(`[nodes] ${old.name} reconnected, closing old socket`); old.ws.close(4000, 'replaced'); dropNode(old, 'replaced'); }
  const node = {
    key, tokenId: Number(tok.id), name: safeComputerName(tok.name), userId: tok.user_id == null ? null : String(tok.user_id), ws, alive: true, version: null,
    models: [], capabilities: { tools: [] }, connectedAt: new Date(), remote: req.headers['x-forwarded-for'] || req.socket.remoteAddress,
    inflight: new Map(), tools: new Map(), admin: new Map(), browserAdmin: new Map(), mcp: new Set(), files: new Map(), sessions: new Map(),
  };
  nodes.set(key, node);
  console.log(`[nodes] ${node.name} connected from ${node.remote}`);
  ws.on('pong', () => { node.alive = true; });
  ws.on('message', (raw) => {
    let msg; try { msg = JSON.parse(raw); } catch { return; }
    node.alive = true;
    onMessage(node, msg);
  });
  ws.on('close', () => { if (nodes.get(key) === node) dropNode(node, 'disconnected'); });
  ws.on('error', (e) => console.error(`[nodes] ${node.name} socket error`, e.message));
}

function dropNode(node, why) {
  if (nodes.get(node.key) === node) nodes.delete(node.key);
  for (const [id, f] of node.inflight) {
    const err = Object.assign(new Error(`node ${node.name} ${why}`), { status: 502 });
    if (f.headPending) f.reject(err); else f.queue.fail(err);
    node.inflight.delete(id);
  }
  for (const sid of node.mcp) { const fn = mcpListeners.get(sid); if (fn) fn({ t: 'mcp_exit', id: sid, code: null, error: `the computer ${why}` }); }
  node.mcp.clear();
  for (const [id, t] of node.admin) { clearTimeout(t.timer); t.resolve({ ok: false, error: `the computer ${why}` }); node.admin.delete(id); }
  for (const [id, t] of node.browserAdmin || []) { clearTimeout(t.timer); t.resolve({ ok: false, error: `the computer ${why}` }); node.browserAdmin.delete(id); }
  for (const [id, t] of node.files) { clearTimeout(t.timer); t.resolve({ ok: false, result: null, error: `the computer ${why}`, code: 'failed' }); node.files.delete(id); }
  for (const [id, t] of node.sessions) { clearTimeout(t.timer); t.resolve({ ok: false, message: `the computer ${why}`, code: 'failed' }); node.sessions.delete(id); }
  for (const [id, t] of node.tools) { clearTimeout(t.timer); t.resolve({ ok: false, result: '', error: `the computer ${why} before the tool finished` }); node.tools.delete(id); }
  console.log(`[nodes] ${node.name} ${why}`);
}

function onMessage(node, msg) {
  switch (msg.t) {
    case 'hello':
      node.version = msg.version || null;
      // Older Engines (and the desktop app before 0.10.4) named themselves "<host> (this computer)", which no route
      // accepts as a computer: keep a safe form of the name instead.
      if (msg.name) node.name = safeComputerName(msg.name, node.name);
      node.models = Array.isArray(msg.models) ? msg.models : [];
      node.capabilities = sanitizeCaps(msg.capabilities);
      return;
    case 'tool_result': {
      const t = node.tools.get(msg.id);
      if (!t) return;
      node.tools.delete(msg.id); clearTimeout(t.timer);
      t.resolve({ ok: !!msg.ok, result: String(msg.result ?? ''), error: msg.error ? String(msg.error) : undefined });
      return;
    }
    case 'browser_admin_result': {
      const t = node.browserAdmin.get(msg.id);
      if (!t) return;
      node.browserAdmin.delete(msg.id); clearTimeout(t.timer);
      t.resolve({ ok: !!msg.ok, result: msg.result === undefined ? null : msg.result, error: msg.error ? String(msg.error).slice(0, 2000) : undefined });
      return;
    }
    case 'engine_admin_result': {
      const t = node.admin.get(msg.id);
      if (!t) return;
      node.admin.delete(msg.id); clearTimeout(t.timer);
      t.resolve({ ok: !!msg.ok, result: msg.result, error: msg.error ? String(msg.error) : undefined, code: msg.code || null });
      return;
    }
    case 'files_result': { // section 34
      const t = node.files.get(msg.id);
      if (!t) return;
      node.files.delete(msg.id); clearTimeout(t.timer);
      t.resolve({ ok: !!msg.ok, result: msg.result === undefined ? null : msg.result, error: msg.error ? String(msg.error) : undefined, code: typeof msg.code === 'string' ? msg.code.slice(0, 40) : null });
      return;
    }
    case 'models':
      node.models = Array.isArray(msg.models) ? msg.models : [];
      if (msg.installed !== undefined) node.capabilities.installed = sanitizeInstalled(msg.installed);
      return;
    case 'session_started': // section 36
    case 'session_failed': {
      const t = node.sessions.get(msg.id);
      if (!t) { if (msg.t === 'session_started') emitSession(node, { t: 'session_orphan', id: String(msg.id || '') }); return; }
      node.sessions.delete(msg.id); clearTimeout(t.timer);
      t.resolve(msg.t === 'session_started'
        ? { ok: true, live_id: typeof msg.live_id === 'string' ? msg.live_id.slice(0, 64) : null }
        : { ok: false, message: String(msg.message || 'the session did not start').slice(0, 2000), code: typeof msg.code === 'string' ? msg.code.slice(0, 40) : 'failed' });
      return;
    }
    case 'session_ended':
      emitSession(node, { t: 'session_ended', id: String(msg.id || ''), code: msg.code == null ? null : Number(msg.code) });
      return;
    case 'mcp_msg':
    case 'mcp_exit': {
      // stdio MCP servers running on this PC: hand frames to the core-side transport.
      if (!node.mcp.has(msg.id)) return;
      if (msg.t === 'mcp_exit') node.mcp.delete(msg.id);
      const fn = mcpListeners.get(msg.id);
      if (fn) fn(msg);
      return;
    }
  }
  const f = node.inflight.get(msg.id);
  if (!f) return;
  if (msg.t === 'head') {
    f.headPending = false;
    clearTimeout(f.timer);
    f.resolve({ status: msg.status, headers: msg.headers || {}, body: f.queue });
  } else if (msg.t === 'chunk') {
    f.queue.push(Buffer.from(msg.data, 'base64'));
  } else if (msg.t === 'end') {
    node.inflight.delete(msg.id);
    f.queue.end();
  } else if (msg.t === 'error') {
    node.inflight.delete(msg.id);
    const err = Object.assign(new Error(msg.message || 'node error'), { status: 502 });
    clearTimeout(f.timer);
    if (f.headPending) f.reject(err); else f.queue.fail(err);
  }
}

// Send one request through a node. Resolves with {status, headers, body: AsyncIterable<Buffer>}.
function request(node, { method, path, headers, body }, signal) {
  const id = crypto.randomUUID();
  return new Promise((resolve, reject) => {
    const f = { headPending: true, resolve, reject, queue: new ChunkQueue(), timer: null };
    f.timer = setTimeout(() => {
      node.inflight.delete(id);
      send(node, { t: 'cancel', id });
      reject(Object.assign(new Error(`node ${node.name} did not answer in time`), { status: 504 }));
    }, config.upstreamTimeoutMs);
    node.inflight.set(id, f);
    if (signal) {
      const onAbort = () => {
        if (!node.inflight.has(id)) return;
        node.inflight.delete(id);
        clearTimeout(f.timer);
        send(node, { t: 'cancel', id });
        const err = Object.assign(new Error('cancelled'), { status: 499 });
        if (f.headPending) reject(err); else f.queue.end();
      };
      if (signal.aborted) return onAbort();
      signal.addEventListener('abort', onAbort, { once: true });
    }
    send(node, { t: 'req', id, method, path, headers: headers || {}, body: body ? Buffer.from(body).toString('base64') : null });
  });
}

function sanitizeCaps(c) {
  const out = { tools: [], workspace: null, sandbox: 'none' };
  if (!c || typeof c !== 'object') return out;
  if (Array.isArray(c.tools)) out.tools = c.tools.filter((x) => typeof x === 'string').slice(0, 50);
  if (typeof c.workspace === 'string') out.workspace = c.workspace.slice(0, 300);
  if (c.sandbox === 'bwrap') out.sandbox = 'bwrap';
  out.mcp = c.mcp === true;
  // Model manager: the Engine accepts engine_admin frames for these ops (node/engine/admin.js).
  out.models_admin = c.models_admin === true;
  out.admin_ops = Array.isArray(c.admin_ops) ? c.admin_ops.filter((x) => typeof x === 'string' && /^[\w.]+$/.test(x)).slice(0, 100) : [];
  // Files from the app (section 34): only with tools, and the roots the computer itself allows.
  out.files = c.files === true && out.tools.length > 0;
  out.roots = out.files && Array.isArray(c.roots) ? c.roots.filter((r) => r && typeof r.id === 'string' && /^[\w-]{1,40}$/.test(r.id)).slice(0, 50)
    .map((r) => ({ id: r.id, label: String(r.label || r.id).slice(0, 80), write: r.write !== false })) : [];
  // Coding sessions (section 36): usable only when the computer turned them on and has teknik and OpenCode.
  const ses = c.sessions && typeof c.sessions === 'object' ? c.sessions : null;
  const ver = (v) => (typeof v === 'string' && v ? v.slice(0, 40) : null);
  out.session_info = { on: !!(ses && ses.on === true), opencode: ses ? ver(ses.opencode) : null, teknik: ses ? ver(ses.teknik) : null };
  out.sessions = out.tools.length > 0 && out.session_info.on && !!out.session_info.opencode && !!out.session_info.teknik;
  // Phase 18: the AI's own browser on this computer, and desktop computer use (only ever turned on at the computer).
  if (c.browser && typeof c.browser === 'object') {
    const b = c.browser; const str = (v, n = 80) => (typeof v === 'string' ? v.slice(0, n) : null);
    const dl = (d) => (d && typeof d === 'object' ? { name: str(d.name, 120), size: Number(d.size) || 0 } : null);
    out.browser = { ready: b.ready === true, engine: str(b.engine, 40), label: str(b.label, 120), show_window: b.show_window === true, can_show_window: b.can_show_window === true,
      // window: on | off | auto (shown on the computer Core runs on); window_problem and window_download when a
      // window is wanted but only the headless shell is there (older engines send neither).
      window: ['on', 'off', 'auto'].includes(b.window) ? b.window : null, window_problem: str(b.window_problem, 300), window_download: dl(b.window_download),
      sandbox: str(b.sandbox, 20), download: dl(b.download) };
  }
  if (c.computer_use && typeof c.computer_use === 'object') {
    const u = c.computer_use; const str = (v, n = 300) => (typeof v === 'string' ? v.slice(0, n) : null);
    out.computer_use = { on: u.on === true, ready: u.ready === true, platform: str(u.platform, 20), method: str(u.method, 40), problem: str(u.problem, 600), hotkey: str(u.hotkey, 40), active: u.active === true };
  }
  // The model files the computer has (its model store), and how many are loaded now. Not the model server's ids:
  // those also hold the roles (main, quick, coder, vision) and service models, so they are never a count of models.
  out.installed = sanitizeInstalled(c.installed);
  // The computer Teknik Core itself runs on (the desktop app's own models). The app may call it "this computer".
  out.local = c.local === true;
  // Outcome of the Engine's last self-update (reported on every hello; see node/engine/update.js).
  if (c.update && typeof c.update === 'object') {
    const u = c.update; const str = (v, n = 40) => (typeof v === 'string' ? v.slice(0, n) : null);
    out.update = { phase: str(u.phase, 20), from: str(u.from), to: str(u.to), error: str(u.error, 400), at: str(u.at, 40), kind: str(u.kind, 20) };
  }
  return out;
}

// {count, names, loaded} or null (an Engine too old to say).
function sanitizeInstalled(v) {
  if (!v || typeof v !== 'object') return null;
  const names = Array.isArray(v.names) ? v.names.filter((x) => typeof x === 'string').map((x) => x.slice(0, 200)).slice(0, 100) : [];
  const count = Number.isInteger(v.count) && v.count >= 0 ? Math.min(v.count, 10000) : names.length;
  const loaded = Number.isInteger(v.loaded) && v.loaded >= 0 ? Math.min(v.loaded, count) : null;
  // The context each model runs with, by model server id and role target (main, coder, fast): context-fit.js.
  const ctx = {};
  if (v.ctx && typeof v.ctx === 'object') {
    for (const [k, n] of Object.entries(v.ctx).slice(0, 200)) if (/^[\w.:@-]{1,120}$/.test(k) && Number.isInteger(n) && n >= 256 && n <= 10_000_000) ctx[k] = n;
  }
  return { count, names, loaded, ctx };
}

// Saved computer names that no route accepts (the desktop app named its own computer "<host> (this computer)"
// before 0.10.4; pairing kept names with spaces): rename them once, at start, to their safe form.
async function fixTokenNames() {
  const db = require('./db');
  const r = await db.query('SELECT id, name FROM node_tokens');
  let n = 0;
  for (const t of r.rows) {
    if (COMPUTER_NAME.test(t.name || '')) continue;
    await db.query('UPDATE node_tokens SET name = $2 WHERE id = $1', [t.id, safeComputerName(t.name)]);
    n++;
  }
  if (n) console.log(`[nodes] renamed ${n} computer${n === 1 ? '' : 's'} to a name the app accepts`);
  return n;
}

// Run a tool on a node. Resolves {ok, result, error?}; never rejects. signal: Stop in the chat sends
// {t:'tool_cancel', id} so the computer ends the action at once (browser_* and computer_*; older engines ignore it).
function tool(node, name, args, timeoutS = 120, signal = null) {
  const id = crypto.randomUUID();
  const limit = (Math.min(Math.max(Number(timeoutS) || 120, 1), 600) + 10) * 1000;
  return new Promise((resolve) => {
    let onAbort = null;
    const finish = (v) => { if (onAbort && signal) signal.removeEventListener('abort', onAbort); resolve(v); };
    const timer = setTimeout(() => { node.tools.delete(id); finish({ ok: false, result: '', error: `the computer did not finish ${name} in time` }); }, limit);
    node.tools.set(id, { resolve: finish, timer });
    if (signal) {
      onAbort = () => {
        if (!node.tools.has(id)) return;
        node.tools.delete(id); clearTimeout(timer);
        send(node, { t: 'tool_cancel', id });
        finish({ ok: false, result: '', error: 'Stopped by the owner.', code: 'stopped' });
      };
      if (signal.aborted) { onAbort(); return; }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    send(node, { t: 'tool', id, name, args });
  });
}
// Browser and computer-use settings on a computer (Phase 18): {t:'browser_admin', id, op, args} ->
// {t:'browser_admin_result', id, ok, result, error?}. ops: status, install, clear, show_window, computer_use_off.
function browserAdmin(node, op, args, timeoutS = 30) {
  const id = crypto.randomUUID();
  return new Promise((resolve) => {
    const timer = setTimeout(() => { node.browserAdmin.delete(id); resolve({ ok: false, error: `the computer did not answer ${op} in time` }); }, timeoutS * 1000);
    node.browserAdmin.set(id, { resolve, timer });
    send(node, { t: 'browser_admin', id, op, args: args || {} });
  });
}

// ---- stdio MCP servers on a node (Phase 4) ----
const mcpListeners = new Map(); // session id -> fn(frame)

// A computer of this user that can run stdio MCP servers. Only ever that user's own computers: no userId (or a user
// with none) means null, never another user's computer (contracts section 31).
function pickMcpNode(userId) {
  if (userId === undefined || userId === null) return null;
  for (const n of forUser(userId)) if (n.capabilities.mcp) return n;
  return null;
}

// Start an MCP server process on the node. onFrame gets {t:'mcp_msg', data} and {t:'mcp_exit'}.
function mcpStart(node, sid, spec, onFrame) {
  mcpListeners.set(sid, onFrame);
  node.mcp.add(sid);
  send(node, { t: 'mcp_start', id: sid, command: spec.command, args: spec.args || [], env: spec.env || {} });
  return {
    send: (data) => send(node, { t: 'mcp_msg', id: sid, data }),
    stop: () => { mcpListeners.delete(sid); if (node.mcp.delete(sid)) send(node, { t: 'mcp_stop', id: sid }); },
  };
}

// Run an Engine admin op (model manager). Resolves {ok, result, error?, code?}; never rejects.
function admin(node, op, args, timeoutS = 60) {
  const id = crypto.randomUUID();
  return new Promise((resolve) => {
    const timer = setTimeout(() => { node.admin.delete(id); resolve({ ok: false, error: `the computer did not answer ${op} in time` }); }, timeoutS * 1000);
    node.admin.set(id, { resolve, timer });
    send(node, { t: 'engine_admin', id, op, args: args || {} });
  });
}
// A files op on a computer (section 34). Resolves {ok, result, error?, code?}; never rejects. The limit is the op's
// timeout_s for run (1-600), else 30 s, plus 10 s; past it the result is {ok:false, code:'timeout'}.
function files(node, op, args, timeoutS) {
  const id = crypto.randomUUID();
  const limit = (Math.min(Math.max(Number(timeoutS) || 30, 1), 600) + 10) * 1000;
  return new Promise((resolve) => {
    const timer = setTimeout(() => { node.files.delete(id); resolve({ ok: false, result: null, error: `the computer did not answer ${op} in time`, code: 'timeout' }); }, limit);
    node.files.set(id, { resolve, timer });
    send(node, { t: 'files', id, op, args: args || {} });
  });
}
// ---- coding sessions on a computer (section 36) ----
// Start one: sends {t:'session_start', ...msg} and resolves {ok:true, live_id} or {ok:false, message, code} (code
// 'timeout' after timeoutS); never rejects. session_ended (and a session_started nobody waits for) go to the listeners.
const sessionListeners = new Set();
function onSession(fn) { sessionListeners.add(fn); return () => sessionListeners.delete(fn); }
function emitSession(node, ev) { for (const fn of sessionListeners) { try { fn(node, ev); } catch (e) { console.error('[nodes] session listener', e.message); } } }
function sessionStart(node, msg, timeoutS = 60) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => { node.sessions.delete(msg.id); resolve({ ok: false, message: `${node.name} did not start the session in time`, code: 'timeout' }); }, timeoutS * 1000);
    node.sessions.set(msg.id, { resolve, timer });
    send(node, { ...msg, t: 'session_start' });
  });
}
function sessionStop(node, id) { if (node) send(node, { t: 'session_stop', id }); }
// The connected computer of a user by its token key (a session remembers which socket started it).
const byKey = (key) => nodes.get(key) || null;

// A connected computer by name; with {userId}, only among that user's computers (/api/engines).
const byName = (name, { userId } = {}) => forUser(userId).find((n) => n.name === name) || null;

// ---- which computer Hands-on uses (contracts section 31) ----
const hasTools = (n) => !!(n && n.capabilities && n.capabilities.tools && n.capabilities.tools.length);
// The connected computers of one user. userId undefined means every computer (the public /health count); null or a
// user without computers means none. Which computers serve a user's models: upstream.modelNodes.
function forUser(userId) {
  const all = [...nodes.values()];
  if (userId === undefined) return all;
  if (userId === null) return [];
  return all.filter((n) => n.userId !== null && n.userId === String(userId));
}

// Once per turn: {node|null, name|null, reason:'ok'|'offline'|'none'|'ambiguous'}. The chat's computer, else the
// user's default; when one is chosen and it is not connected with tools, that is 'offline'. Never another computer.
function resolveTarget({ userId, conv, settings } = {}) {
  if (userId === undefined || userId === null) return { node: null, name: null, reason: 'none' };
  const meta = (conv && conv.meta) || {};
  const pick = (typeof meta.computer === 'string' && meta.computer) || (settings && typeof settings.default_computer === 'string' && settings.default_computer) || null;
  const mine = forUser(userId);
  if (pick) {
    const n = mine.find((x) => x.name === pick && hasTools(x));
    return n ? { node: n, name: n.name, reason: 'ok' } : { node: null, name: pick, reason: 'offline' };
  }
  const withTools = mine.filter(hasTools);
  if (withTools.length === 1) return { node: withTools[0], name: withTools[0].name, reason: 'ok' };
  if (!withTools.length) return { node: null, name: null, reason: 'none' };
  return { node: null, name: null, reason: 'ambiguous' };
}

// A computer that has this tool. With target (a resolveTarget result): that computer or nothing. Otherwise the first
// connected computer with the tool, only among userId's computers when userId is given (Crew templates).
function pickToolNode(name, { userId, target } = {}) {
  if (target) return target.node && target.node.capabilities.tools.includes(name) ? target.node : null;
  for (const n of forUser(userId)) if (n.capabilities.tools.includes(name)) return n;
  return null;
}

function send(node, msg) {
  try { node.ws.send(JSON.stringify(msg)); } catch (e) { console.error(`[nodes] send to ${node.name} failed`, e.message); }
}

// Connected computers; {userId} lists only that user's (/api/status, /api/computers).
function list({ userId } = {}) {
  return forUser(userId).map((n) => ({
    name: n.name, version: n.version, models: n.models, capabilities: n.capabilities, connected_at: n.connectedAt.toISOString(),
    busy: n.inflight.size, installed: n.capabilities.installed || null, local: n.capabilities.local === true,
  }));
}

// Pick the least busy node that serves this model, among `candidates`: the computers this user may use
// (upstream.modelNodes, contracts section 31). No candidates means none.
function pickNode(model, candidates = []) {
  let best = null;
  for (const n of candidates) {
    if (!n.models.includes(model)) continue;
    if (!best || n.inflight.size < best.inflight.size) best = n;
  }
  return best;
}

function closeAll() { for (const n of nodes.values()) n.ws.close(1001, 'core shutting down'); if (wss) wss.close(); auth.stopRevokeListener().catch(() => {}); auth.stopKeyExpirySweep(); }

module.exports = { safeComputerName, sanitizeCaps, sanitizeInstalled, fixTokenNames, onMessage, attach, request, list, pickNode, tool, browserAdmin, admin, files, byName, pickToolNode, resolveTarget, forUser, hasTools, COMPUTER_NAME, pickMcpNode, mcpStart, closeAll, revokeToken, recheckTokens,
  sessionStart, sessionStop, onSession, byKey };
