'use strict';
// The phone link mailbox (contracts section 46.3). One small HTTP API, used two ways:
//   - the relay, mounted by the Teknik Cloud server (cloud/server.js): reachable from mobile data;
//   - the computer's own listener in Teknik Core (core/phone-link.js): same Wi-Fi, no relay involved.
// It never sees plaintext: every message `m` is a frame the two ends encrypted (packages/phone-link/index.js). It
// keeps no state on disk and needs no accounts: a computer listens on relay id X by showing a token whose
// SHA-256 (base64url, 32 characters) is X, so nobody else can listen on its id, and a restart loses nothing.
//
//   GET  /v1/relay                     {relay:true, version, limits}
//   POST /v1/relay/:id/up      {ch, m} phone -> computer. 202; 503 `offline` when the computer is not listening
//   GET  /v1/relay/:id/down?ch=        text/event-stream, computer -> phone, `data: <m>`
//   GET  /v1/relay/:id/listen          (Bearer token) text/event-stream, `data: {"ch","m"}`; a new listener replaces the old
//   POST /v1/relay/:id/send    {ch, m} | {msgs:[{ch,m}]}  (Bearer token) computer -> phone
const crypto = require('crypto');

const VERSION = '1.0.0';
const ID = /^[A-Za-z0-9_-]{16,64}$/;
const CH = /^[A-Za-z0-9_-]{16,64}$/;
const DEFAULTS = {
  maxMessage: 1024 * 1024,       // one frame, as text
  maxQueue: 4 * 1024 * 1024,     // bytes waiting for a phone that is not connected right now
  channelIdleMs: 2 * 60e3,       // a channel nobody reads is dropped after this
  bytesPerMinute: 64 * 1024 * 1024, // per relay id, both directions
  upPerMinute: 1200,             // per address
  maxIds: 10000,                 // computers listening at once
  heartbeatMs: 20000,
};

const relayIdFor = (token) => crypto.createHash('sha256').update(String(token)).digest('base64url').slice(0, 32);

function createRelay(opts = {}) {
  const lim = { ...DEFAULTS, ...(opts.limits || {}) };
  const tap = typeof opts.tap === 'function' ? opts.tap : null; // tests: see every message that passes
  const ipOf = opts.ipOf || ((req) => req.socket.remoteAddress || '');
  const listeners = new Map(); // id -> {res?|local fn}
  const channels = new Map(); // `${id}/${ch}` -> {res, queue:[], bytes, at}
  const budget = new Map(); // id -> {start, bytes}
  const ups = new Map(); // ip -> {start, n}

  const sse = (res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', 'x-accel-buffering': 'no', connection: 'keep-alive' });
    res.write(': ok\n\n');
    const t = setInterval(() => { try { res.write(': ping\n\n'); } catch { /* gone */ } }, lim.heartbeatMs);
    t.unref?.();
    res.on('close', () => clearInterval(t));
  };
  const send = (res, data) => { try { res.write(`data: ${data}\n\n`); return true; } catch { return false; } };
  function spend(id, n) {
    const now = Date.now(); let b = budget.get(id);
    if (!b || now - b.start > 60e3) { b = { start: now, bytes: 0 }; budget.set(id, b); }
    b.bytes += n;
    return b.bytes <= lim.bytesPerMinute;
  }
  function deliverDown(id, ch, m) {
    const key = `${id}/${ch}`;
    let c = channels.get(key);
    if (!c) { c = { res: null, queue: [], bytes: 0, at: Date.now() }; channels.set(key, c); }
    c.at = Date.now();
    if (tap) tap('down', id, ch, m);
    if (c.res && send(c.res, m)) return true;
    if (c.bytes + m.length > lim.maxQueue) return false;
    c.queue.push(m); c.bytes += m.length;
    return true;
  }
  function deliverUp(id, ch, m) {
    const l = listeners.get(id);
    if (!l) return false;
    if (tap) tap('up', id, ch, m);
    if (l.local) { Promise.resolve().then(() => l.local(ch, m)).catch(() => {}); return true; }
    return send(l.res, JSON.stringify({ ch, m }));
  }

  const err = (res, status, type, message) => {
    if (res.headersSent) { res.end(); return; }
    const body = JSON.stringify({ error: { message, type, code: status } });
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(body);
  };
  function readJson(req, max) {
    return new Promise((resolve, reject) => {
      const chunks = []; let size = 0;
      req.on('data', (c) => { size += c.length; if (size > max) { reject(Object.assign(new Error('too large'), { status: 413 })); req.destroy(); return; } chunks.push(c); });
      req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch { reject(Object.assign(new Error('not JSON'), { status: 400 })); } });
      req.on('error', reject);
    });
  }
  const tokenOk = (req, id) => {
    const m = String(req.headers.authorization || '').match(/^Bearer\s+(\S{20,200})$/);
    if (!m) return false;
    const a = Buffer.from(relayIdFor(m[1])); const b = Buffer.from(id);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  };
  const okMsg = (ch, m) => typeof ch === 'string' && CH.test(ch) && typeof m === 'string' && m.length > 0 && m.length <= lim.maxMessage;

  /** Handle a request if it is for the mailbox. Returns true when handled. `only`: an id this mailbox serves alone. */
  function handle(req, res, url, { only = null, computerSide = true } = {}) {
    const p = url.pathname.replace(/\/+$/, '');
    if (p === '/v1/relay' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ relay: true, version: VERSION, end_to_end_encrypted: true, limits: { max_message: lim.maxMessage } }));
      return true;
    }
    const m = p.match(/^\/v1\/relay\/([^/]+)\/(up|down|listen|send)$/);
    if (!m) return false;
    const [, id, op] = m;
    if (!ID.test(id) || (only && id !== only)) { err(res, 404, 'not_found', 'No such relay id.'); return true; }
    if (!computerSide && (op === 'listen' || op === 'send')) { err(res, 404, 'not_found', 'No such route.'); return true; }
    (async () => {
      if (op === 'up' && req.method === 'POST') {
        const ip = ipOf(req); const now = Date.now(); let u = ups.get(ip);
        if (!u || now - u.start > 60e3) { u = { start: now, n: 0 }; ups.set(ip, u); }
        if (++u.n > lim.upPerMinute) return err(res, 429, 'rate_limited', 'Too many messages. Slow down.');
        const b = await readJson(req, lim.maxMessage + 1024);
        if (!okMsg(b.ch, b.m)) return err(res, 400, 'invalid_request', 'Send {ch, m}.');
        if (!spend(id, b.m.length)) return err(res, 429, 'rate_limited', 'This computer moved too much data in the last minute.');
        if (!deliverUp(id, b.ch, b.m)) return err(res, 503, 'offline', 'That computer is not connected right now.');
        res.writeHead(202, { 'content-type': 'application/json' }); res.end('{"ok":true}');
      } else if (op === 'down' && req.method === 'GET') {
        const ch = url.searchParams.get('ch');
        if (!ch || !CH.test(ch)) return err(res, 400, 'invalid_request', 'ch is missing.');
        const key = `${id}/${ch}`;
        let c = channels.get(key);
        if (!c) { c = { res: null, queue: [], bytes: 0, at: Date.now() }; channels.set(key, c); }
        if (c.res) try { c.res.end(); } catch { /* gone */ }
        sse(res); c.res = res; c.at = Date.now();
        for (const q of c.queue) send(res, q);
        c.queue = []; c.bytes = 0;
        res.on('close', () => { if (c.res === res) { c.res = null; c.at = Date.now(); } });
      } else if (op === 'listen' && req.method === 'GET') {
        if (!tokenOk(req, id)) return err(res, 401, 'unauthorized', 'Wrong relay token for this id.');
        if (!listeners.has(id) && listeners.size >= lim.maxIds) return err(res, 507, 'relay_full', 'This relay is full right now.');
        const old = listeners.get(id);
        if (old && old.res) try { old.res.end(); } catch { /* gone */ }
        sse(res); const l = { res }; listeners.set(id, l);
        res.on('close', () => { if (listeners.get(id) === l) listeners.delete(id); });
      } else if (op === 'send' && req.method === 'POST') {
        if (!tokenOk(req, id)) return err(res, 401, 'unauthorized', 'Wrong relay token for this id.');
        const b = await readJson(req, 8 * lim.maxMessage);
        const msgs = Array.isArray(b.msgs) ? b.msgs : [b];
        if (!msgs.length || msgs.length > 64 || !msgs.every((x) => x && okMsg(x.ch, x.m))) return err(res, 400, 'invalid_request', 'Send {ch, m} or {msgs:[{ch, m}]}.');
        if (!spend(id, msgs.reduce((n, x) => n + x.m.length, 0))) return err(res, 429, 'rate_limited', 'This computer moved too much data in the last minute.');
        const dropped = msgs.filter((x) => !deliverDown(id, x.ch, x.m)).length;
        res.writeHead(dropped ? 507 : 202, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: !dropped, dropped }));
      } else err(res, 405, 'method_not_allowed', 'Wrong method.');
    })().catch((e) => err(res, e.status || 500, e.status ? 'invalid_request' : 'error', e.status ? e.message : 'relay error'));
    return true;
  }

  /** The computer's own side, in the same process: onUp(ch, m) gets each phone message. -> {send(ch, m), close()}. */
  function attachLocal(id, onUp) {
    const l = { local: onUp }; listeners.set(id, l);
    return { send: (ch, m) => deliverDown(id, ch, m), close: () => { if (listeners.get(id) === l) listeners.delete(id); } };
  }

  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [k, c] of channels) if (!c.res && now - c.at > lim.channelIdleMs) channels.delete(k);
    for (const [k, b] of budget) if (now - b.start > 120e3) budget.delete(k);
    for (const [k, u] of ups) if (now - u.start > 120e3) ups.delete(k);
  }, 30e3);
  sweep.unref?.();

  function close() {
    clearInterval(sweep);
    for (const l of listeners.values()) if (l.res) try { l.res.end(); } catch { /* gone */ }
    for (const c of channels.values()) if (c.res) try { c.res.end(); } catch { /* gone */ }
    listeners.clear(); channels.clear();
  }
  const stats = () => ({ listening: listeners.size, channels: channels.size });
  return { handle, attachLocal, close, stats };
}

// A small page for the https form of the QR code (a phone's own camera app opens it). The part after # never
// reaches this server; the page turns it into a teknik:// link for the app, and shows it to copy.
const LINK_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Open in Teknik</title><style>
:root{color-scheme:light dark;--bg:#f4f7f6;--fg:#1c2321;--mut:#5b6663;--acc:#13806d;--card:#fff;--line:#dfe5e3}
@media (prefers-color-scheme:dark){:root{--bg:#161a19;--fg:#e7ecea;--mut:#9aa5a2;--acc:#3fb59c;--card:#1f2423;--line:#2c3331}}
body{margin:0;font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;background:var(--bg);color:var(--fg);display:grid;place-items:center;min-height:100vh}
main{max-width:26rem;margin:1.5rem;padding:1.5rem;background:var(--card);border:1px solid var(--line);border-radius:14px}
h1{font-size:1.25rem;margin:0 0 .5rem}p{color:var(--mut);margin:.5rem 0 1rem}
a.btn{display:block;text-align:center;background:var(--acc);color:#fff;text-decoration:none;padding:.8rem 1rem;border-radius:10px;font-weight:600}
button{margin-top:.75rem;width:100%;padding:.7rem;border-radius:10px;border:1px solid var(--line);background:transparent;color:var(--fg);font:inherit}
</style></head><body><main><h1>Link this phone to your computer</h1>
<p>Open this in the Teknik app to finish. Nothing is typed and nothing is sent to this server.</p>
<a class="btn" id="open" href="#">Open in Teknik</a><button id="copy" type="button">Copy link</button>
<p id="none" hidden>This page needs the link from the code your computer shows.</p></main>
<script>
var q=location.hash.slice(1),a=document.getElementById('open'),c=document.getElementById('copy');
if(!/^v=1&/.test(q)){a.hidden=true;c.hidden=true;document.getElementById('none').hidden=false}
else{var t='teknik://link?'+q;a.href=t;c.onclick=function(){navigator.clipboard&&navigator.clipboard.writeText(t).then(function(){c.textContent='Copied'})}}
</script></body></html>`;

function serveLinkPage(req, res) {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache', 'referrer-policy': 'no-referrer',
    'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'" });
  res.end(LINK_PAGE);
}

module.exports = { createRelay, relayIdFor, serveLinkPage, VERSION, DEFAULTS };
