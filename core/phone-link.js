'use strict';
// Phone link, the computer's side (contracts section 46, docs/plans/phone-link.md). A phone links with one scan (or
// by signing in to the same Teknik Cloud account and being allowed here), then reaches this Core with no address:
// this computer's own network listener first, a relay second. Every request arrives encrypted; the gateway opens it
// and replays it on this Core at 127.0.0.1 with the API key it made for that phone. The phone never holds the key.
const http = require('http');
const os = require('os');
const crypto = require('crypto');
const db = require('./db');
const auth = require('./auth');
const config = require('./config');
const secrets = require('./secrets');
const { safeComputerName } = require('./computer-name');
const mailbox = require('../packages/phone-link/relay.cjs');

let LIB = null;
const lib = () => LIB || (LIB = import('../packages/phone-link/index.js'));

const OFFER_TTL_MS = 10 * 60 * 1000;
const ASK_TTL_MS = 5 * 60 * 1000;
const SESSION_IDLE_MS = 30 * 60 * 1000;
const MAX_OFFERS_PER_USER = 3;
const MAX_BODY = 32 * 1024 * 1024;
const CHUNK = 192 * 1024;
const LAN_PORT = () => Number(process.env.TEKNIK_LINK_PORT || 47325);
// The network listener: on in the desktop app's Core (TEKNIK_LINK_LAN=1), off on servers unless asked for.
// The relay when the owner has not picked one: TEKNIK_LINK_RELAY (an address, or "off"), else the default in
// packages/phone-link/default-relay.cjs (owner exception 2026-12-21). relay_url in the database: NULL = this default,
// '' = "Only on the same Wi-Fi", an address = the owner's pick.
const { DEFAULT_RELAY } = require('../packages/phone-link/default-relay.cjs');
// Tests never reach a hosted service: under NODE_ENV=test there is no default unless TEKNIK_LINK_RELAY names one.
function defaultRelay(env = process.env) {
  const v = String(env.TEKNIK_LINK_RELAY == null ? (env.NODE_ENV === 'test' ? 'off' : DEFAULT_RELAY) : env.TEKNIK_LINK_RELAY).trim();
  if (!v || /^(off|0|false|no|none)$/i.test(v)) return null;
  try { const u = new URL(v); return /^https?:$/.test(u.protocol) ? `${u.origin}${u.pathname.replace(/\/+$/, '')}` : null; } catch { return null; }
}
const relayUrlOf = (ident) => (ident.relayUrl === '' ? null : ident.relayUrl || defaultRelay());
const LAN_ON = () => /^(1|on|true|yes)$/i.test(String(process.env.TEKNIK_LINK_LAN || ''));
// Serving other devices at all (contracts section 47.5): on for a computer or a server. A phone's Core starts with it
// off (TEKNIK_LINK_SERVE=0) and only the phone's own app turns it on (setServing, from the runtime's control API).
// While off: no codes, no network listener, no relay, and every frame from another device is dropped.
const SERVE_ENV = () => !/^(0|off|false|no)$/i.test(String(process.env.TEKNIK_LINK_SERVE == null ? '1' : process.env.TEKNIK_LINK_SERVE));
const serving = () => (st.serving == null ? SERVE_ENV() : st.serving);
// The network listener: the env switch on a computer; turned on with serving on a phone.
const lanWanted = () => serving() && (st.serving === true || LAN_ON());

const st = {
  ident: null, offers: new Map(), asks: new Map(), sessions: new Map(), box: null, local: null,
  lan: null, lanPort: null, relay: null, server: null, fails: [], sweep: null, publishAt: 0, serving: null,
};

const bad = (message, status = 400, type = 'invalid_request') => Object.assign(new Error(message), { status, type });
const computerName = () => safeComputerName(process.env.TEKNIK_COMPUTER_NAME || os.hostname(), 'computer');

/* ---------- identity ---------- */
async function identity() {
  if (st.ident) return st.ident;
  const L = await lib();
  let row = (await db.query('SELECT * FROM phone_link_identity WHERE id = 1')).rows[0];
  if (!row) {
    const kp = await L.newKeyPair();
    const token = crypto.randomBytes(32).toString('base64url');
    await db.query(`INSERT INTO phone_link_identity (id, pub, priv_enc, relay_token_enc) VALUES (1, $1, $2, $3) ON CONFLICT (id) DO NOTHING`,
      [kp.pub, secrets.encrypt(JSON.stringify(kp.jwk)), secrets.encrypt(token)]);
    row = (await db.query('SELECT * FROM phone_link_identity WHERE id = 1')).rows[0];
  }
  const kp = await L.importKeyPair({ pub: row.pub, jwk: JSON.parse(secrets.decrypt(row.priv_enc)) });
  const token = secrets.decrypt(row.relay_token_enc);
  st.ident = { ...kp, relayUrl: row.relay_url == null ? null : row.relay_url, relayToken: token, relayId: await L.relayIdFor(token), cloudRev: Number(row.cloud_rev) || 0 };
  return st.ident;
}

/* ---------- addresses ---------- */
// Private IPv4 addresses of this computer (home and office networks, and 100.64/10 for Tailscale-style VPNs).
function lanAddresses(ifaces) {
  // Some Android versions do not let an app list its network interfaces: then there is no address to offer.
  if (ifaces === undefined) { try { ifaces = os.networkInterfaces(); } catch { ifaces = {}; } }
  const out = [];
  for (const list of Object.values(ifaces)) for (const i of list || []) {
    if (!i || i.internal || i.family !== 'IPv4' && i.family !== 4) continue;
    const [a, b] = i.address.split('.').map(Number);
    if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127)) out.push(i.address);
  }
  // Home networks before VPN ranges.
  return [...new Set(out)].sort((x, y) => (x.startsWith('100.') ? 1 : 0) - (y.startsWith('100.') ? 1 : 0));
}
function directUrls() {
  const out = [];
  if (st.lan && st.lanPort) for (const ip of lanAddresses()) out.push(`http://${ip}:${st.lanPort}`);
  // A Core reachable at a real address (a server, or the owner's own tunnel) serves the same mailbox on that address.
  const pub = config.publicUrl;
  try { const u = new URL(pub); if (!/^(127\.|localhost$|\[?::1)/.test(u.hostname)) out.push(u.origin); } catch { /* none */ }
  return [...new Set(out)].slice(0, 6);
}
function relayInfo(ident) { const url = relayUrlOf(ident); return url ? { url, id: ident.relayId } : null; }

/* ---------- offers (QR codes) ---------- */
function sweepNow() {
  const now = Date.now();
  for (const [id, o] of st.offers) if (o.expires < now - 60e3) st.offers.delete(id);
  for (const [id, a] of st.asks) if (a.expires < now) { st.asks.delete(id); if (a.status === 'waiting') a.reply(JSON.stringify({ t: 'error', code: 'expired', message: 'Nobody answered on the computer in time.' })); }
  for (const [k, s] of st.sessions) if (now - s.at > SESSION_IDLE_MS) endSession(k);
  st.fails = st.fails.filter((t) => now - t < 60e3);
}

async function createOffer(userId) {
  if (!serving()) throw bad('Other devices cannot use this phone. Turn on "Let other devices use this phone\'s AI" on the phone first.', 403, 'link_off');
  const L = await lib(); const ident = await identity();
  sweepNow();
  const mine = [...st.offers.values()].filter((o) => o.userId === userId && !o.used && o.expires > Date.now()).sort((a, b) => a.expires - b.expires);
  while (mine.length >= MAX_OFFERS_PER_USER) st.offers.delete(mine.shift().id);
  const id = crypto.randomBytes(9).toString('base64url');
  const secret = L.b64u(L.randomBytes(16));
  const offer = { id, userId, secret, expires: Date.now() + OFFER_TTL_MS, used: false, device: null };
  st.offers.set(id, offer);
  const parts = { name: computerName(), pub: ident.pub, secret, direct: directUrls(), relay: relayInfo(ident) };
  ensureRelay(); // a code is out: the phone may scan it from mobile data
  return { id, link: L.offerLink(parts, { https: false }), qr: L.offerLink(parts), expires_at: new Date(offer.expires).toISOString(),
    direct: parts.direct, relay: parts.relay };
}
function offerStatus(userId, id) {
  const o = st.offers.get(id);
  if (!o || o.userId !== userId) return null;
  return { id, status: o.used ? 'linked' : o.expires < Date.now() ? 'expired' : 'waiting', device: o.device, expires_at: new Date(o.expires).toISOString() };
}
function cancelOffer(userId, id) { const o = st.offers.get(id); if (o && o.userId === userId) st.offers.delete(id); }

/* ---------- linked phones ---------- */
async function addDevice(userId, { name, platform, phonePub, via }) {
  const label = `Phone: ${String(name).slice(0, 60)}`;
  const c = await db.pool.connect();
  let out;
  try {
    await c.query('BEGIN');
    const k = await auth.insertApiKey(c, userId, label, null);
    const r = await c.query(`INSERT INTO phone_links (user_id, name, platform, phone_pub, via, key_id, key_enc) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id, name, created_at`,
      [userId, String(name).slice(0, 60), platform || null, phonePub, via, k.id, secrets.encrypt(k.key)]);
    await c.query('COMMIT');
    out = { id: r.rows[0].id, name: r.rows[0].name, key: k.key, keyId: k.id };
  } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); }
  // After release: PGlite has one connection, so a query here while the transaction's client is held would wait forever.
  await require('./audit').record(null, 'phone.link', { userId, user: { userId, via: 'phone_link' }, target: `phone:${out.id}`, details: { via, name: out.name, key_id: out.keyId } });
  return out;
}
async function devices(userId) {
  const r = await db.query(`SELECT p.id, p.name, p.platform, p.via, p.created_at, p.last_seen_at, p.last_via FROM phone_links p
    LEFT JOIN api_keys k ON k.id = p.key_id WHERE p.user_id = $1 AND p.revoked_at IS NULL AND k.revoked_at IS NULL ORDER BY p.created_at DESC`, [userId]);
  const online = new Set([...st.sessions.values()].map((s) => s.deviceId));
  return r.rows.map((x) => ({ ...x, online: online.has(x.id) }));
}
async function unlink(userId, id) {
  const r = await db.query('UPDATE phone_links SET revoked_at = now() WHERE id::text = $1 AND user_id = $2 AND revoked_at IS NULL RETURNING key_id', [String(id), userId]);
  if (!r.rowCount) return false;
  if (r.rows[0].key_id) await db.query('UPDATE api_keys SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL', [r.rows[0].key_id]);
  for (const [k, s] of st.sessions) if (s.deviceId === String(id)) endSession(k, { t: 'error', code: 'unlinked', message: 'This phone was unlinked on the computer.' });
  await require('./audit').record(null, 'phone.unlink', { userId, user: { userId, via: 'session' }, target: `phone:${id}` });
  return true;
}

/* ---------- asks (a signed-in phone waits for Allow) ---------- */
function asksFor() {
  sweepNow();
  return [...st.asks.values()].filter((a) => a.status === 'waiting').map((a) => ({ id: a.id, name: a.name, platform: a.platform, code: a.code, expires_at: new Date(a.expires).toISOString() }));
}
async function decideAsk(userId, id, allow) {
  const a = st.asks.get(id);
  if (!a || a.status !== 'waiting') throw bad('That request is gone. Ask again from the phone.', 404, 'not_found');
  st.asks.delete(id);
  if (!allow) { a.status = 'denied'; a.reply(JSON.stringify({ t: 'error', code: 'denied', message: 'The computer said no.' })); return { status: 'denied' }; }
  a.status = 'allowed';
  const d = await addDevice(userId, { name: a.name, platform: a.platform, phonePub: a.phonePub, via: 'sign-in' });
  await startSession(a.key, a.reply, { deviceId: d.id, apiKey: d.key, phonePub: a.phonePub, phoneEph: a.eph, via: a.via });
  return { status: 'linked', device: { id: d.id, name: d.name } };
}

/* ---------- the gateway ---------- */
function tooManyFails() { return st.fails.length > 60; }
async function startSession(key, reply, { deviceId, apiKey, phonePub, phoneEph, via }) {
  const L = await lib(); const ident = await identity();
  const info = { device_id: deviceId, name: computerName(), direct: directUrls(), relay: relayInfo(ident) };
  const { session, frame } = await L.acceptSession({ computer: ident, phonePub, phoneEph, info });
  endSession(key);
  const s = { key, session, reply, deviceId, apiKey, via, at: Date.now(), inq: Promise.resolve(), outq: Promise.resolve(), reqs: new Map() };
  st.sessions.set(key, s);
  reply(JSON.stringify(frame));
  db.query('UPDATE phone_links SET last_seen_at = now(), last_via = $2 WHERE id::text = $1', [deviceId, via]).catch(() => {});
}
function endSession(key, frame = null) {
  const s = st.sessions.get(key);
  if (!s) return;
  st.sessions.delete(key);
  for (const r of s.reqs.values()) r.ctrl.abort();
  if (frame) try { s.reply(JSON.stringify(frame)); } catch { /* gone */ }
}
function sendTo(s, obj) {
  s.outq = s.outq.then(async () => { s.reply(JSON.stringify(await s.session.seal(obj))); }).catch(() => {});
  return s.outq;
}

/** A message from a phone. via: 'lan' | 'direct' | 'relay'; reply(text) sends one message back on the same channel. */
async function receive(via, ch, text, reply) {
  if (!serving()) return; // a phone that does not serve other devices answers nobody
  let frame; try { frame = JSON.parse(text); } catch { return; }
  if (!frame || typeof frame !== 'object') return;
  const key = `${via}:${ch}`;
  const s = st.sessions.get(key);
  if (frame.t === 'f') {
    if (!s) { reply(JSON.stringify({ t: 'error', code: 'no_session', message: 'Connect again.' })); return; }
    s.inq = s.inq.then(async () => {
      let m; try { m = await s.session.open(frame); } catch { return; }
      s.at = Date.now();
      await onMessage(s, m);
    }).catch(() => {});
    return;
  }
  if (tooManyFails()) return; // someone is trying keys: stay quiet for a minute
  const L = await lib(); const ident = await identity();
  if (frame.t === 'hello') {
    const h = await L.openHello({ computer: ident, frame });
    if (!h) { st.fails.push(Date.now()); return; }
    const r = await db.query(`SELECT p.*, k.revoked_at AS key_revoked FROM phone_links p LEFT JOIN api_keys k ON k.id = p.key_id WHERE p.id::text = $1`, [h.deviceId]);
    const d = r.rows[0];
    if (!d || d.revoked_at || d.key_revoked || !d.key_id) { reply(JSON.stringify({ t: 'error', code: 'unlinked', message: 'This phone is not linked to this computer any more. Link it again.' })); return; }
    await startSession(key, reply, { deviceId: d.id, apiKey: secrets.decrypt(d.key_enc), phonePub: d.phone_pub, phoneEph: h.eph, via });
  } else if (frame.t === 'claim') {
    sweepNow();
    const live = [...st.offers.values()].filter((o) => !o.used && o.expires > Date.now());
    const c = await L.openClaim({ computer: ident, offers: live, frame });
    if (!c) {
      st.fails.push(Date.now());
      const any = [...st.offers.values()].length;
      reply(JSON.stringify({ t: 'error', code: 'used', message: any ? 'This code was used or has expired. Show a new one on your computer.' : 'This code is not valid any more. Show a new one on your computer.' }));
      return;
    }
    if (c.offer.used) { reply(JSON.stringify({ t: 'error', code: 'used', message: 'This code was already used.' })); return; }
    c.offer.used = true; // single use, before anything slow
    const d = await addDevice(c.offer.userId, { name: c.name, platform: c.platform, phonePub: c.phonePub, via: 'scan' });
    c.offer.device = { id: d.id, name: d.name };
    await startSession(key, reply, { deviceId: d.id, apiKey: d.key, phonePub: c.phonePub, phoneEph: c.eph, via });
  } else if (frame.t === 'ask') {
    const a = await L.openAsk({ computer: ident, frame });
    if (!a) { st.fails.push(Date.now()); return; }
    sweepNow();
    if (st.asks.size >= 10) { reply(JSON.stringify({ t: 'error', code: 'busy', message: 'Too many phones are waiting. Try again in a few minutes.' })); return; }
    const id = crypto.randomBytes(9).toString('base64url');
    st.asks.set(id, { id, key, reply, via, status: 'waiting', name: a.name, platform: a.platform, phonePub: a.phonePub, eph: a.eph, code: a.code, expires: Date.now() + ASK_TTL_MS });
    reply(JSON.stringify({ t: 'waiting' }));
  }
}

const ALLOWED_PATH = /^\/(api|v1)\/[A-Za-z0-9._~!$&'()*+,;=:@%/-]*(\?[^#\s]*)?$/;
const BLOCKED_PATH = /^\/(api\/auth\/desktop|v1\/relay)(\/|\?|$)/;
const PASS_REQ = ['content-type', 'accept', 'last-event-id', 'range', 'x-teknik-backup-passphrase'];
const PASS_RES = ['content-type', 'content-disposition', 'content-range', 'cache-control', 'x-teknik-via', 'x-teknik-model', 'etag', 'last-modified'];

async function onMessage(s, m) {
  if (!m || typeof m !== 'object') return;
  if (m.t === 'ping') { sendTo(s, { t: 'pong' }); return; }
  if (m.t === 'abort') { const r = s.reqs.get(m.id); if (r) { r.ctrl.abort(); s.reqs.delete(m.id); } return; }
  if (m.t === 'req') {
    const id = m.id;
    const method = String(m.method || 'GET').toUpperCase();
    const path = String(m.path || '');
    if (!Number.isSafeInteger(id) || s.reqs.has(id)) return;
    if (!['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method) || !ALLOWED_PATH.test(path) || path.includes('..') || BLOCKED_PATH.test(path)) {
      sendTo(s, { t: 'res', id, status: 403, headers: { 'content-type': 'application/json' } });
      sendTo(s, { t: 'data', id, data: Buffer.from(JSON.stringify({ error: { message: 'not allowed through the phone link', type: 'forbidden', code: 403 } })).toString('base64url') });
      sendTo(s, { t: 'end', id });
      return;
    }
    const headers = {};
    for (const [k, v] of Object.entries(m.headers || {})) if (PASS_REQ.includes(String(k).toLowerCase()) && typeof v === 'string') headers[k.toLowerCase()] = v.slice(0, 1000);
    const r = { id, method, path, headers, chunks: [], size: 0, ctrl: new AbortController() };
    s.reqs.set(id, r);
    if (m.body) addBody(s, r, m.body);
    if (!m.more) run(s, r);
    return;
  }
  if (m.t === 'body') {
    const r = s.reqs.get(m.id);
    if (!r || r.started) return;
    addBody(s, r, m.data || '');
    if (!m.more && s.reqs.has(m.id)) run(s, r);
  }
}
function addBody(s, r, b64) {
  const b = Buffer.from(String(b64), 'base64url');
  r.size += b.length; r.chunks.push(b);
  if (r.size > MAX_BODY) { s.reqs.delete(r.id); sendTo(s, { t: 'fail', id: r.id, message: 'That is too large to send through the phone link.' }); }
}
async function run(s, r) {
  r.started = true;
  const body = r.chunks.length && !['GET', 'HEAD'].includes(r.method) ? Buffer.concat(r.chunks) : undefined;
  r.chunks = [];
  // Only the Core this module was started with (start(server)); never a guessed port, which could be another program.
  const addr = st.server && typeof st.server.address === 'function' ? st.server.address() : null;
  if (!addr || !addr.port) { s.reqs.delete(r.id); sendTo(s, { t: 'fail', id: r.id, message: 'Teknik Core on the computer is still starting. Try again in a moment.' }); return; }
  const host = !addr.address || ['0.0.0.0', '::', '127.0.0.1'].includes(addr.address) ? '127.0.0.1' : addr.address.includes(':') ? `[${addr.address}]` : addr.address;
  let res;
  try {
    res = await fetch(`http://${host}:${addr.port}${r.path}`, { method: r.method, body, signal: r.ctrl.signal,
      headers: { ...r.headers, authorization: `Bearer ${s.apiKey}`, 'x-teknik-phone-link': '1' } });
  } catch (e) {
    s.reqs.delete(r.id);
    if (!r.ctrl.signal.aborted) sendTo(s, { t: 'fail', id: r.id, message: 'Teknik Core on the computer did not answer.' });
    return;
  }
  const out = {};
  for (const h of PASS_RES) { const v = res.headers.get(h); if (v) out[h] = v; }
  sendTo(s, { t: 'res', id: r.id, status: res.status, headers: out });
  if (!res.body || r.method === 'HEAD') { sendTo(s, { t: 'end', id: r.id }); s.reqs.delete(r.id); return; }
  try {
    const reader = res.body.getReader();
    let buf = [];
    let size = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (value) { buf.push(Buffer.from(value)); size += value.length; }
      // Send what arrived at once (chat tokens stream), in pieces no larger than CHUNK.
      if (size >= CHUNK || done || value) {
        const all = Buffer.concat(buf); buf = []; size = 0;
        for (let o = 0; o < all.length; o += CHUNK) sendTo(s, { t: 'data', id: r.id, data: all.subarray(o, o + CHUNK).toString('base64url') });
      }
      if (done) break;
      if (!s.reqs.has(r.id)) { reader.cancel().catch(() => {}); return; }
    }
    sendTo(s, { t: 'end', id: r.id });
  } catch {
    if (!r.ctrl.signal.aborted) sendTo(s, { t: 'fail', id: r.id, message: 'The answer was cut off.' });
  } finally { s.reqs.delete(r.id); }
}

/* ---------- transports: this computer's own mailbox, and a relay ---------- */
function corsHeaders(res) {
  res.setHeader('access-control-allow-origin', '*');
  res.setHeader('access-control-allow-headers', 'content-type');
  res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
}
/** Core's main server: the same mailbox on Core's own address (`/v1/relay/<id>/up|down`). Returns true if handled. */
function handleDirect(req, res, url) {
  if (!st.box || !st.ident || !serving()) return false;
  return st.box.handle(req, res, url, { only: st.ident.relayId, computerSide: false });
}
async function startLan() {
  if (st.lan || !lanWanted()) return;
  const server = http.createServer((req, res) => {
    corsHeaders(res);
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
    const url = new URL(req.url, 'http://link');
    if (!handleDirect(req, res, url)) { res.writeHead(404, { 'content-type': 'application/json' }); res.end('{"error":{"message":"not found","type":"not_found","code":404}}'); }
  });
  server.requestTimeout = 0;
  const host = process.env.TEKNIK_LINK_HOST || '0.0.0.0';
  await new Promise((resolve) => {
    server.once('error', (e) => { console.warn(`[phone-link] network listener not started on port ${LAN_PORT()}: ${e.message}`); resolve(); });
    server.listen(LAN_PORT(), host, () => { st.lan = server; st.lanPort = server.address().port; resolve(); });
  });
}

// Keep one listen stream open to the chosen relay; replies go back with POST /send, batched per channel.
function startRelay() {
  stopRelay();
  const ident = st.ident;
  const url = ident && relayUrlOf(ident);
  if (!url) return;
  const ctrl = new AbortController();
  const base = `${url}/v1/relay/${ident.relayId}`;
  const auth = { authorization: `Bearer ${ident.relayToken}` };
  const outbox = new Map(); // ch -> {msgs:[], busy}
  const flush = async (ch) => {
    const o = outbox.get(ch); if (!o || o.busy) return;
    o.busy = true;
    try {
      while (o.msgs.length) {
        const msgs = o.msgs.splice(0, 32).map((m) => ({ ch, m }));
        await fetch(`${base}/send`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ msgs }), signal: ctrl.signal }).catch(() => {});
      }
    } finally { o.busy = false; if (!o.msgs.length) outbox.delete(ch); }
  };
  const replyFor = (ch) => (m) => { let o = outbox.get(ch); if (!o) { o = { msgs: [], busy: false }; outbox.set(ch, o); } o.msgs.push(m); flush(ch); };
  const r = { ctrl, url, connected: false, error: null };
  st.relay = r;
  (async () => {
    const L = await lib();
    let wait = 1000;
    while (!ctrl.signal.aborted) {
      try {
        const res = await fetch(`${base}/listen`, { headers: { ...auth, accept: 'text/event-stream' }, signal: ctrl.signal });
        if (!res.ok) throw new Error(`relay answered ${res.status}`);
        r.connected = true; r.error = null; wait = 1000;
        await L.readEvents(res, (d) => { let x; try { x = JSON.parse(d); } catch { return; } if (x && typeof x.ch === 'string' && typeof x.m === 'string') receive('relay', x.ch, x.m, replyFor(x.ch)).catch(() => {}); });
      } catch (e) { if (!ctrl.signal.aborted) r.error = e.message; }
      r.connected = false;
      if (ctrl.signal.aborted) break;
      await new Promise((ok) => setTimeout(ok, wait).unref?.());
      wait = Math.min(wait * 2, 30000);
    }
  })().catch(() => {});
}
// The relay stream is only kept open while it can be needed: a phone is linked, or a code is out.
function ensureRelay() { const url = st.ident && relayUrlOf(st.ident); if (url && (!st.relay || st.relay.url !== url)) startRelay(); }
async function relayNeeded() {
  if (!serving()) return false;
  if ([...st.offers.values()].some((o) => !o.used && o.expires > Date.now())) return true;
  if ((await db.query('SELECT 1 FROM phone_links WHERE revoked_at IS NULL LIMIT 1')).rows.length) return true;
  // Signed in to a Teknik Cloud account: a phone may "Sign in instead" and ask through the relay.
  return (await db.query("SELECT 1 FROM cloud_links WHERE coalesce(kind, 'cloud') = 'cloud' LIMIT 1")).rows.length > 0;
}
function stopRelay() { if (st.relay) { st.relay.ctrl.abort(); st.relay = null; } }

/** Pick the relay: an address, null for none ("Only on the same Wi-Fi"), or 'default'. Checks that it answers first. */
async function setRelay(url) {
  if (url === 'default') {
    const ident = await identity();
    await db.query('UPDATE phone_link_identity SET relay_url = NULL WHERE id = 1');
    ident.relayUrl = null; stopRelay(); if (await relayNeeded()) startRelay(); publishSoon(0);
    return relayInfo(ident);
  }
  const ident = await identity();
  let clean = null;
  if (url) {
    try { const u = new URL(String(url).trim()); if (!/^https?:$/.test(u.protocol)) throw new Error(); clean = `${u.origin}${u.pathname.replace(/\/+$/, '')}`; }
    catch { throw bad('That is not a web address (it starts with https://).'); }
    let ok = false;
    try { const r = await fetch(`${clean}/v1/relay`, { signal: AbortSignal.timeout(6000) }); const j = await r.json(); ok = !!(j && j.relay); } catch { ok = false; }
    if (!ok) throw bad(`${clean} does not answer as a Teknik relay. Check the address, or pick another.`, 400, 'not_a_relay');
  }
  await db.query('UPDATE phone_link_identity SET relay_url = $1 WHERE id = 1', [clean || '']);
  ident.relayUrl = clean || '';
  if (serving()) startRelay(); else stopRelay();
  publishSoon(0);
  return relayInfo(ident);
}

/* ---------- the computers list in the owner's Teknik Cloud account (sign in on the phone instead of scanning) ---- */
let publishTimer = null;
function publishSoon(ms = 10000) { clearTimeout(publishTimer); publishTimer = setTimeout(() => { publish().catch(() => {}); }, ms); publishTimer.unref?.(); }
async function publish() {
  const ident = await identity();
  const L = await lib();
  const links = (await db.query("SELECT * FROM cloud_links WHERE coalesce(kind, 'cloud') = 'cloud'")).rows;
  if (!links.length) return { published: 0 };
  const cb = require('./cloud-backup');
  const C = await import('../packages/cloud-client/index.js');
  const id = await L.fingerprint(ident.pub);
  const entry = { name: computerName(), pub: ident.pub, direct: directUrls(), relay: relayInfo(ident), updated_at: new Date().toISOString() };
  let n = 0;
  for (const link of links) {
    try {
      const { client, key } = await cb.targetFor(link);
      if (!client) continue;
      let rev = ident.cloudRev;
      for (let i = 0; i < 2; i++) {
        const r = await client.putItems([{ collection: 'computers', id, base_rev: rev, ciphertext: await C.encryptItem(key, 'computers', id, { data: entry, updated_at: entry.updated_at }) }]);
        const ok = r.body && r.body.results && r.body.results[0];
        if (ok) { rev = ok.rev; n++; break; }
        const c = r.body && r.body.conflicts && r.body.conflicts[0];
        rev = c && c.current ? c.current.rev : 0;
      }
      ident.cloudRev = rev;
      await db.query('UPDATE phone_link_identity SET cloud_rev = $1 WHERE id = 1', [rev]);
    } catch (e) { /* offline: the next start or change tries again */ }
  }
  st.publishAt = Date.now();
  return { published: n };
}

/* ---------- status, start, stop ---------- */
async function status(userId) {
  const ident = await identity();
  const L = await lib();
  return {
    name: computerName(), fingerprint: await L.fingerprint(ident.pub),
    direct: directUrls(), network: { on: !!st.lan, port: st.lanPort || null },
    relay: relayUrlOf(ident) ? { url: relayUrlOf(ident), id: ident.relayId, default: ident.relayUrl == null, connected: !!(st.relay && st.relay.connected), error: (st.relay && st.relay.error) || null } : null,
    default_relay: defaultRelay(),
    serving: serving(), devices: await devices(userId), asks: asksFor(),
    cloud: (await db.query("SELECT url FROM cloud_links WHERE user_id = $1 AND coalesce(kind, 'cloud') = 'cloud'", [userId])).rows[0]?.url || null,
  };
}

/** Start with Core: identity, this Core's mailbox, the network listener (desktop), the relay (when chosen). */
async function start(server) {
  st.server = server || st.server;
  await identity();
  if (!st.box) {
    st.box = mailbox.createRelay({ limits: { upPerMinute: 6000 } });
    st.local = st.box.attachLocal(st.ident.relayId, (ch, m) => receive('direct', ch, m, (x) => st.local.send(ch, x)));
  }
  await startLan();
  stopRelay();
  if (await relayNeeded()) startRelay();
  if (!st.sweep) { st.sweep = setInterval(sweepNow, 30e3); st.sweep.unref?.(); }
  publishSoon();
}
function stop() {
  stopRelay();
  clearTimeout(publishTimer);
  if (st.sweep) { clearInterval(st.sweep); st.sweep = null; }
  for (const k of [...st.sessions.keys()]) endSession(k);
  if (st.lan) { st.lan.close(); st.lan.closeAllConnections?.(); st.lan = null; st.lanPort = null; }
  if (st.box) { st.box.close(); st.box = null; st.local = null; }
}
/**
 * Turn serving other devices on or off (a phone's switch; the runtime's control API only, so only the phone itself).
 * Off ends every open link at once: sessions, codes, waiting asks, the network listener and the relay. Linked devices
 * stay in the list and reconnect when it is on again.
 */
async function setServing(on) {
  st.serving = !!on;
  if (!st.serving) {
    for (const k of [...st.sessions.keys()]) endSession(k, { t: 'error', code: 'link_off', message: 'This phone stopped sharing its AI.' });
    st.offers.clear();
    for (const a of st.asks.values()) if (a.status === 'waiting') try { a.reply(JSON.stringify({ t: 'error', code: 'link_off', message: 'This phone stopped sharing its AI.' })); } catch { /* gone */ }
    st.asks.clear();
    stopRelay();
    if (st.lan) { st.lan.close(); st.lan.closeAllConnections?.(); st.lan = null; st.lanPort = null; }
  } else if (st.box) {
    await startLan();
    if (await relayNeeded()) ensureRelay();
  }
  return { serving: st.serving, network: { on: !!st.lan, port: st.lanPort || null } };
}
function _reset() { stop(); st.ident = null; st.offers.clear(); st.asks.clear(); st.fails = []; st.serving = null; }

module.exports = { start, stop, status, setServing, serving, createOffer, offerStatus, cancelOffer, devices, unlink, asksFor, decideAsk, setRelay, publish,
  handleDirect, receive, lanAddresses, directUrls, identity, defaultRelay, _reset, _state: st };
