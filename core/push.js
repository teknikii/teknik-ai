'use strict';
// Web Push (RFC 8030) with VAPID (RFC 8292) and aes128gcm payload encryption (RFC 8291 / RFC 8188),
// using only node:crypto. VAPID keys live in .env (TEKNIK_VAPID_PUBLIC / TEKNIK_VAPID_PRIVATE), created on first start.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const config = require('./config');
const db = require('./db');

const b64u = (b) => Buffer.from(b).toString('base64url');
const fromB64u = (s) => Buffer.from(String(s || ''), 'base64url');

// Push services browsers actually use. Endpoints elsewhere are refused (no SSRF through subscriptions).
const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /^android\.googleapis\.com$/, /^updates\.push\.services\.mozilla\.com$/, /\.push\.services\.mozilla\.com$/,
  /\.notify\.windows\.com$/, /^web\.push\.apple\.com$/, /\.push\.apple\.com$/];
function endpointAllowed(endpoint) {
  let u; try { u = new URL(endpoint); } catch { return false; }
  const extra = String(process.env.TEKNIK_PUSH_ALLOW_HOSTS || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (extra.includes(u.host) || extra.includes(u.hostname)) return u.protocol === 'https:' || process.env.TEKNIK_PUSH_ALLOW_INSECURE === '1';
  return u.protocol === 'https:' && PUSH_HOSTS.some((re) => re.test(u.hostname));
}

// ---------- VAPID ----------
function ensureVapidKeys(envFile = config.envFile) {
  if (process.env.TEKNIK_VAPID_PUBLIC && process.env.TEKNIK_VAPID_PRIVATE) return false;
  const ecdh = crypto.createECDH('prime256v1'); ecdh.generateKeys();
  const pub = b64u(ecdh.getPublicKey());
  const d = ecdh.getPrivateKey(); const priv = b64u(Buffer.concat([Buffer.alloc(32 - d.length), d])); // JWK d is exactly 32 bytes
  try {
    const prev = fs.existsSync(envFile) ? fs.readFileSync(envFile, 'utf8') : '';
    fs.writeFileSync(envFile, `${prev}${prev && !prev.endsWith('\n') ? '\n' : ''}TEKNIK_VAPID_PUBLIC=${pub}\nTEKNIK_VAPID_PRIVATE=${priv}\n`, { mode: 0o600 });
    try { fs.chmodSync(envFile, 0o600); } catch { /* not ours */ }
  } catch (e) {
    // e.g. a read-only container: keep the keys for this run; phones must re-subscribe after a restart.
    console.warn(`[push] could not save VAPID keys to ${envFile} (${e.code || e.message}); set TEKNIK_VAPID_PUBLIC/TEKNIK_VAPID_PRIVATE to keep notifications working across restarts`);
  }
  process.env.TEKNIK_VAPID_PUBLIC = pub; process.env.TEKNIK_VAPID_PRIVATE = priv;
  return true;
}

const publicKey = () => process.env.TEKNIK_VAPID_PUBLIC || '';

function vapidPrivateKey() {
  const pub = fromB64u(process.env.TEKNIK_VAPID_PUBLIC); const d = process.env.TEKNIK_VAPID_PRIVATE;
  if (pub.length !== 65 || !d) throw new Error('VAPID keys are missing; restart Teknik Core to create them');
  return crypto.createPrivateKey({ key: { kty: 'EC', crv: 'P-256', d, x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33, 65)) }, format: 'jwk' });
}

function vapidHeader(endpoint) {
  const aud = new URL(endpoint).origin;
  // The push service's contact for this sender: TEKNIK_VAPID_SUBJECT (mailto: or https:), else this Core's https
  // address, else a neutral placeholder. Never another server's address.
  const pub = config.publicUrl;
  const sub = process.env.TEKNIK_VAPID_SUBJECT || (/^https:\/\//.test(pub) ? pub : 'mailto:teknik-core@localhost');
  const head = b64u(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const body = b64u(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub }));
  const sig = crypto.sign('sha256', Buffer.from(`${head}.${body}`), { key: vapidPrivateKey(), dsaEncoding: 'ieee-p1363' });
  return `vapid t=${head}.${body}.${b64u(sig)}, k=${publicKey()}`;
}

// ---------- RFC 8291 encryption ----------
function encrypt(payload, p256dhB64u, authB64u, { salt = crypto.randomBytes(16), asKeys } = {}) {
  const uaPublic = fromB64u(p256dhB64u); const authSecret = fromB64u(authB64u);
  if (uaPublic.length !== 65 || authSecret.length < 16) throw new Error('bad push subscription keys');
  const ecdh = asKeys || crypto.createECDH('prime256v1'); if (!asKeys) ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const shared = ecdh.computeSecret(uaPublic);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', shared, authSecret, keyInfo, 32));
  const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const plain = Buffer.concat([Buffer.from(payload), Buffer.from([0x02])]); // last record, no padding
  const c = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const ct = Buffer.concat([c.update(plain), c.final(), c.getAuthTag()]);
  const header = Buffer.alloc(21); salt.copy(header, 0); header.writeUInt32BE(4096, 16); header[20] = asPublic.length;
  return Buffer.concat([header, asPublic, ct]);
}

// Send one push; returns {ok, status, gone}.
async function sendOne(sub, data, { ttl = 86400, urgency = 'normal' } = {}) {
  if (!endpointAllowed(sub.endpoint)) return { ok: false, status: 0, gone: true, error: 'endpoint not allowed' };
  const body = encrypt(Buffer.from(JSON.stringify(data)), sub.p256dh, sub.auth);
  let r;
  try {
    r = await fetch(sub.endpoint, {
      method: 'POST', body, signal: AbortSignal.timeout(15000),
      headers: { ttl: String(ttl), urgency, 'content-encoding': 'aes128gcm', 'content-type': 'application/octet-stream', authorization: vapidHeader(sub.endpoint) },
    });
  } catch (e) { return { ok: false, status: 0, error: e.message }; }
  await r.arrayBuffer().catch(() => {});
  return { ok: r.status >= 200 && r.status < 300, status: r.status, gone: r.status === 404 || r.status === 410 };
}

// Notify every device of a user. data: {title, body, url, tag?}
async function notify(userId, { title, body, url = '/', tag } = {}) {
  const subs = (await db.query('SELECT * FROM push_subscriptions WHERE user_id = $1', [userId])).rows;
  const payload = { title: String(title || 'Teknik').slice(0, 120), body: String(body || '').slice(0, 500), url: String(url || '/').startsWith('/') ? String(url) : '/', ...(tag ? { tag: String(tag).slice(0, 64) } : {}) };
  let sent = 0;
  for (const s of subs) {
    const r = await sendOne(s, payload);
    if (r.ok) { sent++; await db.query('UPDATE push_subscriptions SET last_ok_at = now(), fail_count = 0 WHERE id = $1', [s.id]); }
    else if (r.gone || s.fail_count >= 9) await db.query('DELETE FROM push_subscriptions WHERE id = $1', [s.id]);
    else await db.query('UPDATE push_subscriptions SET fail_count = fail_count + 1 WHERE id = $1', [s.id]);
  }
  return { sent, devices: subs.length };
}

async function subscribe(userId, { endpoint, keys = {} }, userAgent) {
  if (!endpointAllowed(endpoint)) throw Object.assign(new Error('that push endpoint is not a known browser push service'), { status: 400 });
  if (fromB64u(keys.p256dh).length !== 65 || fromB64u(keys.auth).length < 16) throw Object.assign(new Error('bad subscription keys'), { status: 400 });
  await db.query(
    `INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth, user_agent) VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (endpoint) DO UPDATE SET user_id = EXCLUDED.user_id, p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth, user_agent = EXCLUDED.user_agent, fail_count = 0`,
    [userId, endpoint, keys.p256dh, keys.auth, String(userAgent || '').slice(0, 300)]);
  return true;
}

async function unsubscribe(userId, endpoint) {
  const r = await db.query('DELETE FROM push_subscriptions WHERE user_id = $1 AND endpoint = $2', [userId, String(endpoint || '')]);
  return r.rowCount > 0;
}

module.exports = { ensureVapidKeys, publicKey, encrypt, sendOne, notify, subscribe, unsubscribe, endpointAllowed, vapidHeader };
