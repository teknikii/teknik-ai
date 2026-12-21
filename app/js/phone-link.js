// @teknik/phone-link: a phone reaches a computer with no address typing (docs/plans/phone-link.md, contracts
// section 46). The protocol and the phone's client, shared by Teknik Core (the computer side, Node) and the app (the
// phone side, browsers). No dependencies: WebCrypto (P-256 ECDH, HKDF-SHA256, AES-256-GCM), fetch and streams.
// bin/sync-providers.sh copies it to app/js/phone-link.js (test/phone-link-protocol.test.js fails if the copy drifts).
//
// What the relay (or anyone on the Wi-Fi) sees: ids, channel ids, public keys, counters and ciphertext. Requests,
// answers and the computer's API key never leave the two ends in the clear.
export const VERSION = '1.1.0';
export const OFFER_TTL_MS = 10 * 60 * 1000;
const CHUNK = 192 * 1024; // body bytes per frame
const enc = new TextEncoder();
const dec = new TextDecoder();

// Node 18 has no global WebCrypto; the name is built at run time so bundlers for the browser (the Code view,
// desktop/scripts/build-code.mjs) leave it alone.
const NODE_CRYPTO = ['node', 'crypto'].join(':');
const WC = (globalThis.crypto && globalThis.crypto.subtle) ? globalThis.crypto
  : (typeof process !== 'undefined' && process.versions && process.versions.node ? (await import(NODE_CRYPTO)).webcrypto : null);
const subtle = () => {
  if (!WC || !WC.subtle) throw new Error('This app has no WebCrypto, which linking needs.');
  return WC.subtle;
};
export const randomBytes = (n) => WC.getRandomValues(new Uint8Array(n));

/* ---------- bytes ---------- */
export function b64u(bytes) {
  const u = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = '';
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000));
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
export function unb64u(str) {
  const s = String(str || '').replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(s + '='.repeat((4 - (s.length % 4)) % 4));
  const u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  return u;
}
function concat(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0; for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
export async function sha256(bytes) { return new Uint8Array(await subtle().digest('SHA-256', typeof bytes === 'string' ? enc.encode(bytes) : bytes)); }
/** The relay id that belongs to a relay token: base64url of SHA-256(token), 32 characters. */
export async function relayIdFor(token) { return b64u(await sha256(token)).slice(0, 32); }

/* ---------- keys ---------- */
const EC = { name: 'ECDH', namedCurve: 'P-256' };
/** A new key pair: {priv: CryptoKey, pub: base64url of the raw 65-byte public key, jwk: the private key to store}. */
export async function newKeyPair() {
  const kp = await subtle().generateKey(EC, true, ['deriveBits']);
  const pub = b64u(new Uint8Array(await subtle().exportKey('raw', kp.publicKey)));
  return { priv: kp.privateKey, pub, jwk: await subtle().exportKey('jwk', kp.privateKey) };
}
/** A stored key pair back: {pub, jwk} -> {priv, pub, jwk}. */
export async function importKeyPair({ pub, jwk }) {
  const priv = await subtle().importKey('jwk', jwk, EC, true, ['deriveBits']);
  return { priv, pub, jwk };
}
async function pubKey(b64) {
  const raw = unb64u(b64);
  if (raw.length !== 65 || raw[0] !== 4) throw new Error('not a P-256 public key');
  return subtle().importKey('raw', raw, EC, true, []);
}
async function ecdh(priv, pubB64) { return new Uint8Array(await subtle().deriveBits({ name: 'ECDH', public: await pubKey(pubB64) }, priv, 256)); }
async function hkdf(ikm, salt, info, bytes = 32) {
  const k = await subtle().importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await subtle().deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info: enc.encode(info) }, k, bytes * 8));
}
const aes = (raw) => subtle().importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
async function seal(key, obj, iv = randomBytes(12)) {
  const ct = new Uint8Array(await subtle().encrypt({ name: 'AES-GCM', iv }, key, enc.encode(JSON.stringify(obj))));
  return b64u(concat(iv, ct));
}
async function unseal(key, b64) {
  const all = unb64u(b64);
  if (all.length < 29) throw new Error('too short');
  const pt = await subtle().decrypt({ name: 'AES-GCM', iv: all.subarray(0, 12) }, key, all.subarray(12));
  return JSON.parse(dec.decode(pt));
}
/** A short fingerprint of a public key, for "is this the same computer" (not secret). */
export async function fingerprint(pub) { return b64u(await sha256(unb64u(pub))).slice(0, 16); }

/* ---------- plain http: only inside the owner's own network ---------- */
const ipv4 = (h) => { const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h); if (!m) return null; const n = m.slice(1).map(Number); return n.some((x) => x > 255) ? null : n; };
/**
 * True for a host on this device or the owner's own network, where plain http is allowed (what goes over the phone
 * link is end-to-end encrypted anyway): localhost, 127/8, 10/8, 172.16/12, 192.168/16, 169.254/16 (link-local),
 * 100.64/10 (carrier-grade NAT, Tailscale), ::1, fc00::/7, fe80::/10, IPv4-mapped forms of those, *.local and
 * *.ts.net (Tailscale names, inside its encrypted network). Anything else needs https. `host` is URL.hostname.
 */
export function privateHost(host) {
  let h = String(host || '').toLowerCase().replace(/\.$/, '');
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1);
  if (!h) return false;
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.ts.net')) return true;
  const v4 = ipv4(h);
  if (v4) {
    const [a, b] = v4;
    return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
  }
  if (!h.includes(':')) return false;
  if (h === '::1') return true;
  const mapped = /^::ffff:(?:(\d+\.\d+\.\d+\.\d+)|([0-9a-f]{1,4}):([0-9a-f]{1,4}))$/.exec(h);
  if (mapped) {
    if (mapped[1]) return privateHost(mapped[1]);
    const hi = parseInt(mapped[2], 16); const lo = parseInt(mapped[3], 16);
    return privateHost(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
  }
  const first = h.startsWith('::') ? 0 : parseInt(h.split(':')[0], 16);
  return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80;
}
/** May this address be used? https always; http, ws only to a private host (privateHost). */
export function plainOk(url) {
  let u; try { u = new URL(String(url)); } catch { return false; }
  if (u.protocol === 'https:' || u.protocol === 'wss:') return true;
  if (u.protocol === 'http:' || u.protocol === 'ws:') return privateHost(u.hostname);
  return false;
}

/* ---------- the link in the QR code ---------- */
const ID = /^[A-Za-z0-9_-]{16,64}$/;
function cleanDirect(d) {
  const s = String(d || '').trim();
  if (!s) return null;
  const url = /^https?:\/\//i.test(s) ? s : `http://${s}`;
  try { const u = new URL(url); return /^https?:$/.test(u.protocol) && u.hostname && plainOk(u.origin) ? u.origin : null; } catch { return null; }
}
const cleanDirects = (list) => (Array.isArray(list) ? list : []).map(cleanDirect).filter(Boolean).slice(0, 8);
function cleanRelayInfo(r) { const url = r && cleanRelay(r.url); return url && ID.test(String(r.id || '')) ? { url, id: r.id } : null; }
function cleanRelay(r) {
  try { const u = new URL(String(r || '')); return /^https?:$/.test(u.protocol) && u.hostname && plainOk(u.origin) ? `${u.origin}${u.pathname.replace(/\/+$/, '')}` : null; } catch { return null; }
}
/**
 * The text of the QR code. {name, pub, secret, direct:[base URLs], relay:{url,id}|null}. With a relay the code is an
 * https link to the relay's /link page (a phone's own camera app opens it; the part after # never reaches the
 * server), otherwise teknik://link?... (the Teknik app opens it).
 */
export function offerLink({ name, pub, secret, direct = [], relay = null }, { https = !!relay } = {}) {
  const p = new URLSearchParams();
  p.set('v', '1'); p.set('n', String(name || '').slice(0, 60)); p.set('k', pub); p.set('s', secret);
  const d = direct.map((u) => String(u).replace(/^http:\/\//, '')).filter(Boolean);
  if (d.length) p.set('d', d.join(','));
  if (relay && relay.url && relay.id) { p.set('r', relay.url); p.set('i', relay.id); }
  const q = p.toString();
  return https && relay ? `${relay.url}/link#${q}` : `teknik://link?${q}`;
}
/** Read a scanned or pasted link: teknik://link?..., https://<relay>/link#..., or the bare query. null if not one. */
export function parseLink(text) {
  let s = String(text || '').trim();
  if (!s) return null;
  let q = null;
  const m = s.match(/^teknik:\/\/link\/?\?(.*)$/i);
  if (m) q = m[1];
  else if (/^https?:\/\//i.test(s)) { const i = s.indexOf('#'); if (i < 0 || !/\/link\/?#/.test(s)) return null; q = s.slice(i + 1); }
  else if (/^v=1&/.test(s)) q = s;
  if (q === null) return null;
  const p = new URLSearchParams(q);
  if (p.get('v') !== '1') return null;
  const pub = p.get('k'); const secret = p.get('s');
  try { if (unb64u(pub).length !== 65 || unb64u(secret).length < 16) return null; } catch { return null; }
  const direct = (p.get('d') || '').split(',').map(cleanDirect).filter(Boolean).slice(0, 8);
  const rurl = cleanRelay(p.get('r')); const rid = p.get('i');
  const relay = rurl && rid && ID.test(rid) ? { url: rurl, id: rid } : null;
  return { name: (p.get('n') || 'Your computer').slice(0, 60), pub, secret, direct, relay };
}

/* ---------- first contact: claim (QR), ask (signed in), hello (linked) ---------- */
/** The phone's claim of an offer. -> {frame, eph}. */
export async function makeClaim({ computerPub, secret, phonePub, name = 'Phone', platform = '' }) {
  const eph = await newKeyPair();
  const k = await aes(await hkdf(concat(await ecdh(eph.priv, computerPub), unb64u(secret)), unb64u(eph.pub), 'teknik-link claim v1'));
  return { frame: { t: 'claim', e: eph.pub, x: await seal(k, { p: phonePub, name: String(name).slice(0, 60), platform: String(platform).slice(0, 20) }) }, eph };
}
/** The computer opens a claim with one of its live offers ([{id, secret}]). -> {offer, phonePub, name, platform, eph} or null. */
export async function openClaim({ computer, offers, frame }) {
  if (!frame || frame.t !== 'claim' || typeof frame.e !== 'string' || typeof frame.x !== 'string') return null;
  let shared; try { shared = await ecdh(computer.priv, frame.e); } catch { return null; }
  for (const offer of offers) {
    try {
      const k = await aes(await hkdf(concat(shared, unb64u(offer.secret)), unb64u(frame.e), 'teknik-link claim v1'));
      const body = await unseal(k, frame.x);
      if (typeof body.p !== 'string' || unb64u(body.p).length !== 65) return null;
      return { offer, phonePub: body.p, name: String(body.name || 'Phone').slice(0, 60), platform: String(body.platform || '').slice(0, 20), eph: frame.e };
    } catch { /* not this offer */ }
  }
  return null;
}
/** The six digits both screens show while the owner allows a signed-in phone. */
export async function confirmCode(computerPub, phonePub, ephPub) {
  const h = await sha256(concat(unb64u(computerPub), unb64u(phonePub), unb64u(ephPub)));
  const n = ((h[0] << 24) | (h[1] << 16) | (h[2] << 8) | h[3]) >>> 0;
  return String(n % 1000000).padStart(6, '0');
}
export async function makeAsk({ computerPub, phonePub, name = 'Phone', platform = '' }) {
  const eph = await newKeyPair();
  const k = await aes(await hkdf(await ecdh(eph.priv, computerPub), unb64u(eph.pub), 'teknik-link ask v1'));
  return { frame: { t: 'ask', e: eph.pub, x: await seal(k, { p: phonePub, name: String(name).slice(0, 60), platform: String(platform).slice(0, 20) }) }, eph, code: await confirmCode(computerPub, phonePub, eph.pub) };
}
export async function openAsk({ computer, frame }) {
  if (!frame || frame.t !== 'ask' || typeof frame.e !== 'string' || typeof frame.x !== 'string') return null;
  try {
    const k = await aes(await hkdf(await ecdh(computer.priv, frame.e), unb64u(frame.e), 'teknik-link ask v1'));
    const body = await unseal(k, frame.x);
    if (typeof body.p !== 'string' || unb64u(body.p).length !== 65) return null;
    return { phonePub: body.p, name: String(body.name || 'Phone').slice(0, 60), platform: String(body.platform || '').slice(0, 20), eph: frame.e, code: await confirmCode(computer.pub, body.p, frame.e) };
  } catch { return null; }
}
export async function makeHello({ computerPub, deviceId }) {
  const eph = await newKeyPair();
  const k = await aes(await hkdf(await ecdh(eph.priv, computerPub), unb64u(eph.pub), 'teknik-link hello v1'));
  return { frame: { t: 'hello', e: eph.pub, x: await seal(k, { d: deviceId, ts: Date.now() }) }, eph };
}
export async function openHello({ computer, frame }) {
  if (!frame || frame.t !== 'hello' || typeof frame.e !== 'string' || typeof frame.x !== 'string') return null;
  try {
    const k = await aes(await hkdf(await ecdh(computer.priv, frame.e), unb64u(frame.e), 'teknik-link hello v1'));
    const body = await unseal(k, frame.x);
    return typeof body.d === 'string' ? { deviceId: body.d, eph: frame.e } : null;
  } catch { return null; }
}

/* ---------- the session ---------- */
// Keys = HKDF(ECDH(phone eph, computer eph) || ECDH(phone static, computer static)): forward secrecy from the two
// ephemeral keys, both ends proven by the static pair. One key per direction; the nonce is a counter.
export class Session {
  constructor(sendKey, recvKey) { this.sendKey = sendKey; this.recvKey = recvKey; this.out = 0; this.top = -1; this.seen = new Set(); }
  async seal(obj) {
    const n = this.out++;
    const iv = new Uint8Array(12); new DataView(iv.buffer).setUint32(4, Math.floor(n / 2 ** 32)); new DataView(iv.buffer).setUint32(8, n >>> 0);
    const ct = new Uint8Array(await subtle().encrypt({ name: 'AES-GCM', iv }, this.sendKey, enc.encode(JSON.stringify(obj))));
    return { t: 'f', n, x: b64u(ct) };
  }
  async open(frame) {
    if (!frame || frame.t !== 'f' || !Number.isSafeInteger(frame.n) || frame.n < 0 || typeof frame.x !== 'string') throw new Error('bad frame');
    const n = frame.n;
    if (n <= this.top - 4096 || this.seen.has(n)) throw new Error('replayed frame');
    const iv = new Uint8Array(12); new DataView(iv.buffer).setUint32(4, Math.floor(n / 2 ** 32)); new DataView(iv.buffer).setUint32(8, n >>> 0);
    const pt = await subtle().decrypt({ name: 'AES-GCM', iv }, this.recvKey, unb64u(frame.x));
    this.seen.add(n); if (n > this.top) this.top = n;
    if (this.seen.size > 8192) for (const s of this.seen) if (s <= this.top - 4096) this.seen.delete(s);
    return JSON.parse(dec.decode(pt));
  }
}
async function sessionKeys({ ephPriv, theirEph, staticPriv, theirStatic, phoneEph, computerEph }) {
  const ikm = concat(await ecdh(ephPriv, theirEph), await ecdh(staticPriv, theirStatic));
  const out = await hkdf(ikm, concat(unb64u(phoneEph), unb64u(computerEph)), 'teknik-link session v1', 64);
  return { up: await aes(out.subarray(0, 32)), down: await aes(out.subarray(32)) };
}
/** Computer side: answer a claim, ask or hello. -> {session, frame: the welcome to send (carries `info`)}. */
export async function acceptSession({ computer, phonePub, phoneEph, info }) {
  const eph = await newKeyPair();
  const k = await sessionKeys({ ephPriv: eph.priv, theirEph: phoneEph, staticPriv: computer.priv, theirStatic: phonePub, phoneEph, computerEph: eph.pub });
  const session = new Session(k.down, k.up);
  return { session, frame: { t: 'welcome', e: eph.pub, f: await session.seal(info || {}) } };
}
/** Phone side: read the welcome. -> {session, info}; throws when it was not made by the computer we meant. */
export async function finishSession({ phone, eph, computerPub, frame }) {
  if (!frame || frame.t !== 'welcome' || typeof frame.e !== 'string') throw new Error(frame && frame.t === 'error' ? (frame.message || frame.code) : 'no welcome');
  const k = await sessionKeys({ ephPriv: eph.priv, theirEph: frame.e, staticPriv: phone.priv, theirStatic: computerPub, phoneEph: eph.pub, computerEph: frame.e });
  const session = new Session(k.up, k.down);
  return { session, info: await session.open(frame.f) };
}

/* ---------- transport: the mailbox API (relay, or the computer's own listener) ---------- */
// POST <base>/v1/relay/<id>/up {ch, m}; GET <base>/v1/relay/<id>/down?ch= (text/event-stream, `data: <m>`).
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export function newChannel() { return b64u(randomBytes(18)); }

/** Read an event stream; calls onData(text) per event. Resolves `opened` at the first byte. */
export function readEvents(res, onData) {
  const reader = res.body.getReader();
  let buf = '';
  return (async () => {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, i); buf = buf.slice(i + 2);
        const data = block.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).replace(/^ /, '')).join('\n');
        if (data) onData(data);
      }
    }
  })();
}

export class Pipe {
  // route: {kind:'direct'|'relay', url, id}
  constructor(route, { fetch: f = null } = {}) {
    if (!route || !plainOk(route.url)) throw Object.assign(new Error('Plain http is only used inside your own network. Use an https address.'), { code: 'not_private' });
    this.route = route; this.ch = newChannel(); this.fetch = f || ((...a) => globalThis.fetch(...a));
    this.base = `${route.url.replace(/\/+$/, '')}/v1/relay/${encodeURIComponent(route.id)}`;
    this.abort = new AbortController(); this.queue = Promise.resolve(); this.closed = false; this.onMessage = () => {}; this.onClose = () => {};
  }
  /** Open the down stream; resolves once the server answered (or rejects after timeoutMs). */
  async open(timeoutMs = 4000) {
    const t = setTimeout(() => this.abort.abort(), timeoutMs);
    let res;
    try { res = await this.fetch(`${this.base}/down?ch=${this.ch}`, { headers: { accept: 'text/event-stream' }, signal: this.abort.signal }); }
    finally { clearTimeout(t); }
    if (!res.ok || !res.body) throw new Error(`could not open (${res.status})`);
    readEvents(res, (d) => { let m; try { m = JSON.parse(d); } catch { return; } this.onMessage(m); })
      .catch(() => {}).finally(() => { if (!this.closed) { this.closed = true; this.onClose(); } });
  }
  /** Send one frame; frames go out in order. */
  send(frame) {
    const p = this.queue.then(async () => {
      if (this.closed) throw new Error('closed');
      const r = await this.fetch(`${this.base}/up`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ch: this.ch, m: JSON.stringify(frame) }) });
      if (!r.ok) { const j = await r.json().catch(() => null); throw Object.assign(new Error((j && j.error && j.error.message) || `send failed (${r.status})`), { status: r.status }); }
    });
    this.queue = p.catch(() => {});
    return p;
  }
  close() { if (!this.closed) { this.closed = true; this.abort.abort(); this.onClose(); } }
}

/** The routes to try, in order: the computer's own addresses first, the relay last. */
export function routesOf(rec) {
  const out = (rec.direct || []).filter(plainOk).map((url) => ({ kind: 'direct', url, id: (rec.relay && rec.relay.id) || 'direct' }));
  if (rec.relay && rec.relay.url && rec.relay.id && plainOk(rec.relay.url)) out.push({ kind: 'relay', url: rec.relay.url, id: rec.relay.id });
  return out;
}

function waitFor(pipe, pred, ms) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { pipe.onMessage = () => {}; reject(Object.assign(new Error('The computer did not answer.'), { code: 'timeout' })); }, ms);
    pipe.onMessage = (m) => { if (pred(m)) { clearTimeout(t); pipe.onMessage = () => {}; resolve(m); } };
    pipe.onClose = () => { clearTimeout(t); reject(Object.assign(new Error('The connection closed.'), { code: 'closed' })); };
  });
}

/**
 * Try each route until one answers. first(pipe) sends the opening frame and returns the welcome promise.
 * -> {pipe, welcome, route}. Errors carry code 'unreachable' when no route answered.
 */
async function firstRoute(routes, first, { fetch: f, openMs = 3500, onTry = () => {} } = {}) {
  let last = null;
  for (const route of routes.filter((r) => r && plainOk(r.url))) {
    onTry(route);
    const pipe = new Pipe(route, { fetch: f });
    try {
      await pipe.open(openMs);
      const welcome = await first(pipe);
      return { pipe, welcome, route };
    } catch (e) {
      pipe.close(); last = e;
      if (e && (e.code === 'denied' || e.code === 'unlinked' || e.code === 'used')) throw e;
    }
  }
  throw Object.assign(new Error(last && last.code === 'denied' ? last.message : 'Could not reach your computer. Check that it is on and Teknik is running.'), { code: 'unreachable', cause: last });
}
function errorOf(m) {
  if (m && m.t === 'error') return Object.assign(new Error(m.message || 'The computer said no.'), { code: m.code || 'error' });
  return null;
}

/**
 * Link with a scanned offer (parseLink's result). Makes the phone's key pair, claims the offer and opens the first
 * connection. -> {record (save it), conn (a Connection)}.
 */
export async function linkWithOffer(offer, { name = 'Phone', platform = '', fetch: f, openMs, onTry } = {}) {
  const phone = await newKeyPair();
  let eph;
  const out = await firstRoute(routesOf(offer), async (pipe) => {
    const c = await makeClaim({ computerPub: offer.pub, secret: offer.secret, phonePub: phone.pub, name, platform });
    eph = c.eph;
    const w = waitFor(pipe, (m) => m.t === 'welcome' || m.t === 'error', 8000);
    await pipe.send(c.frame);
    const m = await w; const err = errorOf(m); if (err) throw err;
    return m;
  }, { fetch: f, openMs, onTry });
  const { session, info } = await finishSession({ phone, eph, computerPub: offer.pub, frame: out.welcome });
  const record = recordFrom(offer, phone, info);
  return { record, conn: new Connection(out.pipe, session, record, { fetch: f }) };
}

/**
 * Ask a computer found through a signed-in account (entry: {name, pub, direct, relay}). onCode(code) shows the six
 * digits while the owner decides on the computer. -> {record, conn}.
 */
export async function askToLink(entry, { name = 'Phone', platform = '', fetch: f, openMs, onTry, onCode = () => {}, waitMs = 5 * 60e3 } = {}) {
  const phone = await newKeyPair();
  let eph;
  const out = await firstRoute(routesOf(entry), async (pipe) => {
    const a = await makeAsk({ computerPub: entry.pub, phonePub: phone.pub, name, platform });
    eph = a.eph;
    const w = waitFor(pipe, (m) => m.t === 'welcome' || m.t === 'error' || m.t === 'waiting', 8000);
    await pipe.send(a.frame);
    const m = await w; const err = errorOf(m); if (err) throw err;
    if (m.t === 'welcome') return m;
    onCode(a.code);
    const d = await waitFor(pipe, (x) => x.t === 'welcome' || x.t === 'error', waitMs);
    const e2 = errorOf(d); if (e2) throw e2;
    return d;
  }, { fetch: f, openMs, onTry });
  const { session, info } = await finishSession({ phone, eph, computerPub: entry.pub, frame: out.welcome });
  const record = recordFrom(entry, phone, info);
  return { record, conn: new Connection(out.pipe, session, record, { fetch: f }) };
}

function recordFrom(src, phone, info) {
  return { v: 1, device_id: String(info.device_id), name: String(info.name || src.name || 'Your computer').slice(0, 60), pub: src.pub,
    key: { pub: phone.pub, jwk: phone.jwk }, direct: cleanDirects(Array.isArray(info.direct) ? info.direct : (src.direct || [])),
    relay: cleanRelayInfo(info.relay !== undefined ? info.relay : (src.relay || null)), linked_at: new Date().toISOString() };
}

/** Reconnect a linked phone: the computer's addresses first, then the relay. -> Connection. */
export async function connect(record, { fetch: f, openMs, onTry } = {}) {
  const phone = await importKeyPair(record.key);
  let eph;
  const out = await firstRoute(routesOf(record), async (pipe) => {
    const h = await makeHello({ computerPub: record.pub, deviceId: record.device_id });
    eph = h.eph;
    const w = waitFor(pipe, (m) => m.t === 'welcome' || m.t === 'error', 6000);
    await pipe.send(h.frame);
    const m = await w; const err = errorOf(m); if (err) throw err;
    return m;
  }, { fetch: f, openMs, onTry });
  const { session, info } = await finishSession({ phone, eph, computerPub: record.pub, frame: out.welcome });
  // The computer tells its current addresses each time (a new Wi-Fi address, a relay chosen later).
  if (Array.isArray(info.direct)) record.direct = cleanDirects(info.direct);
  if (info.relay !== undefined) record.relay = cleanRelayInfo(info.relay);
  if (info.name) record.name = String(info.name).slice(0, 60);
  return new Connection(out.pipe, session, record, { fetch: f });
}

const NULL_BODY = new Set([101, 204, 205, 304]);
async function bodyBytes(body) {
  if (body === undefined || body === null) return null;
  if (typeof body === 'string') return enc.encode(body);
  if (body instanceof Uint8Array) return body;
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  if (typeof Blob !== 'undefined' && body instanceof Blob) return new Uint8Array(await body.arrayBuffer());
  if (ArrayBuffer.isView(body)) return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  return enc.encode(String(body));
}

/** One open link to the computer. fetch(path, init) answers like window.fetch, streaming included. */
export class Connection {
  constructor(pipe, session, record, { fetch: f } = {}) {
    this.pipe = pipe; this.session = session; this.record = record; this.route = pipe.route; this.fetchImpl = f;
    this.next = 1; this.pending = new Map(); this.closed = false; this.onClose = () => {}; this.rq = Promise.resolve();
    // One frame at a time, in the order they came (decryption is asynchronous).
    pipe.onMessage = (m) => { this.rq = this.rq.then(() => this.receive(m)).catch(() => {}); };
    pipe.onClose = () => this.fail(new Error('The link to your computer closed.'));
  }
  get via() { return this.route.kind; }
  async receive(frame) {
    if (frame && frame.t === 'error') { this.fail(Object.assign(new Error(frame.message || 'closed'), { code: frame.code })); return; }
    const m = await this.session.open(frame);
    const p = this.pending.get(m.id);
    if (!p) return;
    if (m.t === 'res') {
      const stream = new ReadableStream({ start: (c) => { p.ctrl = c; }, cancel: () => { this.abortReq(m.id); } });
      const headers = new Headers(m.headers || {});
      p.resolve(new Response(NULL_BODY.has(m.status) ? null : stream, { status: m.status, headers }));
      if (NULL_BODY.has(m.status)) this.pending.delete(m.id);
    } else if (m.t === 'data' && p.ctrl) { try { p.ctrl.enqueue(unb64u(m.data)); } catch { /* reader gone */ } }
    else if (m.t === 'end') { if (p.ctrl) try { p.ctrl.close(); } catch { /* closed */ } this.pending.delete(m.id); }
    else if (m.t === 'fail') {
      const e = new Error(m.message || 'Request failed on the computer.');
      if (p.ctrl) try { p.ctrl.error(e); } catch { /* closed */ } else p.reject(e);
      this.pending.delete(m.id);
    }
  }
  async send(obj) { if (this.closed) throw new Error('The link to your computer closed.'); await this.pipe.send(await this.session.seal(obj)); }
  abortReq(id) { if (this.pending.has(id)) { this.pending.delete(id); this.send({ t: 'abort', id }).catch(() => {}); } }
  async fetch(path, init = {}) {
    if (this.closed) throw new Error('The link to your computer closed.');
    const id = this.next++;
    const method = String(init.method || 'GET').toUpperCase();
    const headers = {};
    new Headers(init.headers || {}).forEach((v, k) => { headers[k] = v; });
    const bytes = await bodyBytes(init.body);
    const head = new Promise((resolve, reject) => this.pending.set(id, { resolve, reject, ctrl: null }));
    // If sending fails below, nobody awaits head; keep its later rejection from going unhandled.
    head.catch(() => {});
    const signal = init.signal;
    if (signal) {
      if (signal.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      signal.addEventListener('abort', () => {
        const p = this.pending.get(id);
        const e = Object.assign(new Error('aborted'), { name: 'AbortError' });
        if (p) { if (p.ctrl) try { p.ctrl.error(e); } catch { /* closed */ } else p.reject(e); }
        this.abortReq(id);
      }, { once: true });
    }
    const first = bytes ? bytes.subarray(0, CHUNK) : null;
    await this.send({ t: 'req', id, method, path, headers, body: first ? b64u(first) : null, more: !!(bytes && bytes.length > CHUNK) });
    for (let o = CHUNK; bytes && o < bytes.length; o += CHUNK) {
      await this.send({ t: 'body', id, data: b64u(bytes.subarray(o, o + CHUNK)), more: o + CHUNK < bytes.length });
    }
    return head;
  }
  fail(e) {
    if (this.closed) return;
    this.closed = true;
    for (const p of this.pending.values()) { if (p.ctrl) try { p.ctrl.error(e); } catch { /* closed */ } else p.reject(e); }
    this.pending.clear();
    this.pipe.close();
    this.onClose(e);
  }
  close() { this.fail(new Error('closed')); }
}

export { sleep, CHUNK };
