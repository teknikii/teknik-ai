'use strict';
// The local end of `teknik code --ssh` (docs/contracts.md section 32): a small HTTP server on 127.0.0.1 that the
// remote reaches through `ssh -R`. The remote only ever holds T, a random per-run token; this proxy checks T, puts
// the real key back on, and forwards only an allowlist of paths. The AI key (Core key or provider key) and the
// Core or provider address never leave this computer.
//
//   Core profile:    allowlisted /v1 and /api paths go to profile.core with Authorization: Bearer <tk_ key>.
//   Own-AI profile:  /v1/chat/completions and /v1/models go to the provider (Anthropic translated, as the Core's
//                    upstream does); the /api subset the Teknik plugin uses is answered here from the local store
//                    (the same mapping as clientFromStore in packages/opencode-plugin/lib.js).
// Every other path is 403 not_through_tunnel. Requests are at most 25 MB; responses stream through (SSE included).
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { cleanUrl } = require('../config');
const { UA } = require('../core');

const MAX_BODY = 25 * 1024 * 1024;
const HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'trailers',
  'transfer-encoding', 'upgrade', 'host', 'authorization', 'x-api-key', 'cookie', 'content-length', 'forwarded',
  'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-real-ip']);
const TOOLS = ['web_search', 'fetch_url', 'remember', 'recall', 'generate_image'];
const ALL = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];

// [methods, pattern] for a Core profile. Order does not matter: a request passes when any row matches.
const CORE_ALLOW = [
  [['POST'], /^\/v1\/chat\/completions$/],
  [['GET'], /^\/v1\/models$/],
  [['GET'], /^\/api\/(status|me|settings|memories)$/],
  [['GET'], /^\/api\/files\/.+$/],
  [['GET'], /^\/api\/projects(\/.*)?$/],
  [['GET', 'POST', 'PUT', 'PATCH'], /^\/api\/conversations(\/.*)?$/],
  [['POST'], new RegExp(`^/api/tools/(${TOOLS.join('|')})/run$`)],
  [ALL, /^\/api\/(schedules|crew|approvals|live)(\/.*)?$/],
];

const token = () => crypto.randomBytes(32).toString('base64url');

// Constant-time token check (hashing first makes the lengths equal).
function sameToken(given, want) {
  const a = crypto.createHash('sha256').update(String(given || '')).digest();
  const b = crypto.createHash('sha256').update(String(want || '')).digest();
  return crypto.timingSafeEqual(a, b) && !!given;
}

function presented(req) {
  const h = String(req.headers.authorization || '');
  const m = h.match(/^Bearer\s+(\S+)$/i);
  if (m) return m[1];
  return req.headers['x-api-key'] ? String(req.headers['x-api-key']) : '';
}

// The path is checked as sent: no dot segments, no encoded slashes or dots, no doubled slashes.
function cleanPath(url) {
  const raw = String(url || '');
  const q = raw.indexOf('?');
  const p = q < 0 ? raw : raw.slice(0, q);
  if (!p.startsWith('/') || p.includes('//') || /%2e|%2f|%5c|\\/i.test(p) || p.split('/').some((s) => s === '.' || s === '..')) return null;
  return { path: p, query: q < 0 ? '' : raw.slice(q) };
}

function coreAllowed(method, p) {
  if (/^\/api\/tools\/pc_/.test(p)) return false;
  return CORE_ALLOW.some(([methods, re]) => methods.includes(method) && re.test(p));
}

function sendJson(res, status, body) {
  if (res.headersSent) { try { res.end(); } catch { /* gone */ } return; }
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
  res.end(text);
}
const err = (res, status, type, message) => sendJson(res, status, { error: { message: message || type, type, code: status } });

function readBody(req) {
  return new Promise((resolve, reject) => {
    const len = Number(req.headers['content-length'] || 0);
    if (len > MAX_BODY) { reject(Object.assign(new Error('too large'), { status: 413 })); return; }
    const parts = []; let n = 0; let done = false;
    req.on('data', (c) => {
      if (done) return;
      n += c.length;
      if (n > MAX_BODY) { done = true; reject(Object.assign(new Error('too large'), { status: 413 })); req.resume(); return; }
      parts.push(c);
    });
    req.on('end', () => { if (!done) { done = true; resolve(Buffer.concat(parts)); } });
    req.on('error', (e) => { if (!done) { done = true; reject(e); } });
  });
}

// The terminal plugin's conversation PUT gets meta.remote (the ssh target), so history shows "on <host>".
function withRemote(method, p, body, remote) {
  if (!remote || method !== 'PUT' || !/^\/api\/conversations\/external\/[^/]+$/.test(p) || !body.length) return body;
  let o;
  try { o = JSON.parse(body.toString('utf8')); } catch { return body; }
  if (!o || typeof o !== 'object' || Array.isArray(o)) return body;
  o.meta = { ...(o.meta && typeof o.meta === 'object' && !Array.isArray(o.meta) ? o.meta : {}), remote };
  return Buffer.from(JSON.stringify(o));
}

function forwardHeaders(req, extra) {
  const h = {};
  for (const [k, v] of Object.entries(req.headers)) if (!HOP.has(k.toLowerCase())) h[k] = v;
  return { ...h, 'user-agent': req.headers['user-agent'] || UA, ...extra };
}

// Streams one request to base + p and the answer back unchanged (minus hop-by-hop headers).
const QUIET = Symbol('quiet socket');
function forward(req, res, { base, p, query, headers, body }) {
  let url;
  try { url = new URL(cleanUrl(base) + p + query); } catch { err(res, 502, 'upstream_unreachable', 'the address in this profile is not valid'); return; }
  const lib = url.protocol === 'https:' ? https : http;
  const up = lib.request(url, { method: req.method, headers: { ...headers, 'content-length': body.length } }, (r) => {
    const out = {};
    for (const [k, v] of Object.entries(r.headers)) if (!HOP.has(k.toLowerCase()) || k.toLowerCase() === 'content-length') out[k] = v;
    res.writeHead(r.statusCode || 502, out);
    if (res.flushHeaders) res.flushHeaders();
    r.pipe(res);
    r.on('error', () => { try { res.destroy(); } catch { /* gone */ } });
  });
  up.on('error', (e) => err(res, 502, 'upstream_unreachable', `could not reach the AI on this computer's side (${e.code || e.message})`));
  // An upstream that answers before reading the whole body (a 413, say) can fail the rest of the upload on the socket
  // after the answer arrived and Node has detached this request from it (macOS: EPIPE / ECONNRESET). Uncaught, that
  // would end the whole teknik process. Once per socket, as keep-alive agents reuse them.
  up.on('socket', (s) => { if (!s[QUIET]) { s[QUIET] = true; s.on('error', () => {}); } });
  res.on('close', () => { if (!res.writableFinished) up.destroy(); });
  up.end(body);
}

// ---------- own AI ----------

// The plugin's /api calls answered from the local store (clientFromStore's mapping), or null for "not here".
async function storeAnswer(store, method, p, query, body, remote) {
  const qs = new URLSearchParams(query.replace(/^\?/, ''));
  const json = body.length ? JSON.parse(body.toString('utf8')) : undefined;
  const ext = p.startsWith('/api/conversations/external/') ? decodeURIComponent(p.slice('/api/conversations/external/'.length)) : null;
  if (ext !== null && !ext.includes('/')) {
    if (method === 'PUT') {
      const b = json && typeof json === 'object' ? json : {};
      return store.linkConversation(ext, remote ? { ...b, meta: { ...(b.meta && typeof b.meta === 'object' ? b.meta : {}), remote } } : b);
    }
    if (method === 'GET') {
      const c = await store.getConversation(ext, { messages: qs.get('messages') === '1' });
      if (!c) throw Object.assign(new Error('conversation not found'), { status: 404 });
      return c;
    }
  }
  const m = p.match(/^\/api\/conversations\/([^/]+)\/import$/);
  if (m && method === 'POST') return store.importMessages(decodeURIComponent(m[1]), (json && json.messages) || []);
  if (p === '/api/settings' && method === 'GET') return store.getSettings();
  if (p === '/api/memories' && method === 'GET') return { data: (await store.listMemories()) || [] };
  if (p === '/api/conversations' && method === 'GET' && store.listConversations) {
    return { data: (await store.listConversations({ limit: Number(qs.get('limit')) || 50, q: qs.get('q') || '' })) || [] };
  }
  if (p === '/api/status' && method === 'GET') return { mode: 'local', features: {} };
  const t = p.match(/^\/api\/tools\/(remember|recall)\/run$/);
  if (t && method === 'POST') return store.runTool(t[1], (json && json.args) || {});
  return null;
}

// OpenAI request -> Anthropic provider -> OpenAI answer (stream or not), like core/upstream.js viaAnthropic.
async function viaAnthropic(res, P, prov, body, signal) {
  let b;
  try { b = JSON.parse(body.toString('utf8')); } catch { err(res, 400, 'invalid_request', 'the body is not JSON'); return; }
  const model = b.model || prov.model;
  const req = P.fromOpenAIRequest(b);
  const opts = { model, system: req.system, messages: req.messages, tools: req.tools, signal, ...req.options };
  if (!b.stream) {
    let r;
    try { r = await P.completeChat(prov, opts); } catch (e) { err(res, e.status || 502, e.type || 'upstream_error', e.message); return; }
    if (r.error) { err(res, 502, 'upstream_error', r.error); return; }
    sendJson(res, 200, P.openAICompletion(r, { model }));
    return;
  }
  const gen = P.streamChat(prov, opts);
  let first;
  try { first = await gen.next(); } catch (e) { err(res, e.status || 502, e.type || 'upstream_error', e.message); return; }
  const enc = P.openAIChunkEncoder({ model });
  const usage = !!(b.stream_options && b.stream_options.include_usage);
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  const emit = (ev) => { if (ev.type === 'usage' && !usage) return; for (const c of enc.encode(ev)) res.write(`data: ${JSON.stringify(c)}\n\n`); };
  if (!first.done) emit(first.value);
  try { for await (const ev of gen) { emit(ev); if (ev.type === 'error') break; } } catch (e) { if (e.name !== 'AbortError') emit({ type: 'error', message: e.message }); }
  res.end('data: [DONE]\n\n');
}

// ---------- the server ----------

// opts: {profile, token, remote (meta.remote), models ({id: {...}}), store (own AI: a store adapter), providers
// (own AI with an Anthropic provider: the loaded packages/providers module)}. Resolves {port, url, close()}.
function startProxy({ profile, token: T, remote = null, models = {}, store = null, providers = null, host = '127.0.0.1' }) {
  if (!T || String(T).length < 20) throw new Error('the proxy needs a token');
  const local = profile.kind === 'local';
  const pv = (profile.provider || {});
  const prov = local ? { kind: pv.kind === 'anthropic' ? 'anthropic' : 'openai', baseUrl: cleanUrl(pv.base_url), apiKey: profile.provider_key || '', model: pv.model || null, name: profile.name || pv.preset || 'provider' } : null;
  const stats = { requests: 0, refused: 0, unauthorized: 0 };
  const server = http.createServer(async (req, res) => {
    stats.requests++;
    if (!sameToken(presented(req), T)) { stats.unauthorized++; err(res, 401, 'unauthorized', 'missing or wrong tunnel token'); return; }
    const cp = cleanPath(req.url);
    const method = String(req.method || '').toUpperCase();
    if (!cp) { stats.refused++; err(res, 403, 'not_through_tunnel', 'this path is not available through ssh'); return; }
    const { path: p, query } = cp;
    let body;
    try { body = await readBody(req); } catch (e) { err(res, e.status || 400, e.status === 413 ? 'too_large' : 'invalid_request', e.status === 413 ? 'requests are at most 25 MB' : e.message); return; }
    const ac = new AbortController();
    res.on('close', () => { if (!res.writableFinished) ac.abort(); });
    try {
      if (!local) {
        if (!coreAllowed(method, p)) { stats.refused++; err(res, 403, 'not_through_tunnel', `${method} ${p} is not available through ssh`); return; }
        forward(req, res, { base: profile.core, p, query, body: withRemote(method, p, body, remote), headers: forwardHeaders(req, { authorization: `Bearer ${profile.api_key}` }) });
        return;
      }
      if (p === '/v1/models' && method === 'GET') {
        if (prov.kind === 'anthropic') { sendJson(res, 200, { object: 'list', data: Object.keys(models).map((id) => ({ id, object: 'model', owned_by: prov.name })) }); return; }
        forward(req, res, { base: prov.baseUrl, p: '/models', query, body, headers: forwardHeaders(req, prov.apiKey ? { authorization: `Bearer ${prov.apiKey}` } : {}) });
        return;
      }
      if (p === '/v1/chat/completions' && method === 'POST') {
        if (prov.kind === 'anthropic') { await viaAnthropic(res, providers, prov, body, ac.signal); return; }
        forward(req, res, { base: prov.baseUrl, p: '/chat/completions', query, body, headers: forwardHeaders(req, prov.apiKey ? { authorization: `Bearer ${prov.apiKey}` } : {}) });
        return;
      }
      if (store && p.startsWith('/api/')) {
        let out;
        try { out = await storeAnswer(store, method, p, query, body, remote); } catch (e) {
          if (e instanceof SyntaxError) { err(res, 400, 'invalid_request', 'the body is not JSON'); return; }
          err(res, e.status || 500, e.status && e.status < 500 ? 'invalid_request' : 'failed', e.message); return;
        }
        if (out !== null) { sendJson(res, 200, out === undefined ? { ok: true } : out); return; }
      }
      stats.refused++;
      err(res, 403, 'not_through_tunnel', `${method} ${p} is not available through ssh with your own AI`);
    } catch (e) {
      err(res, 500, 'failed', e.message);
    }
  });
  server.keepAliveTimeout = 5000;
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, () => {
      const port = server.address().port;
      resolve({
        port, url: `http://${host}:${port}`, stats, server,
        close: () => new Promise((r) => { server.close(() => r()); if (server.closeAllConnections) server.closeAllConnections(); }),
      });
    });
  });
}

module.exports = { startProxy, token, sameToken, coreAllowed, cleanPath, storeAnswer, withRemote, CORE_ALLOW, MAX_BODY };
