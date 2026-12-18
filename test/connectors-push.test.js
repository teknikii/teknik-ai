'use strict';
// Web Push: VAPID keys, subscription rules, and the encrypted payload, checked by playing the browser:
// decrypt what Core sent with the subscription's private key (RFC 8291) and verify the VAPID JWT (RFC 8292).
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');

const envFile = fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8');
process.env.DATABASE_URL = envFile.match(/DATABASE_URL=(.*)/)[1].replace(/\/teknik_ai$/, '/teknik_ai_test_conn');
process.env.NODE_ENV = 'test';
process.env.TEKNIK_SECRET_KEY = crypto.randomBytes(32).toString('base64');
process.env.TEKNIK_PUBLIC_URL = 'https://core.example.test';

const db = require('../core/db');
const auth = require('../core/auth');
const push = require('../core/push');
const { createServer } = require('../core/server');

const received = []; let reply = 201;
const pushSrv = http.createServer((req, res) => {
  const chunks = []; req.on('data', (c) => chunks.push(c));
  req.on('end', () => { received.push({ headers: req.headers, body: Buffer.concat(chunks), url: req.url }); res.writeHead(reply); res.end(); });
});
let core, base, key, pushOrigin;

async function call(method, p, body, k = key) {
  const r = await fetch(base + p, { method, headers: { authorization: `Bearer ${k}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* */ }
  return { status: r.status, json, text };
}

// The browser's side of a subscription.
const ua = crypto.createECDH('prime256v1'); ua.generateKeys();
const authSecret = crypto.randomBytes(16);
const subscription = (endpoint) => ({ endpoint, keys: { p256dh: ua.getPublicKey().toString('base64url'), auth: authSecret.toString('base64url') } });

// RFC 8291 decryption, written from the RFC, independent of core/push.js.
function decrypt(body) {
  const salt = body.subarray(0, 16); const rs = body.readUInt32BE(16); const idlen = body[20];
  const asPublic = body.subarray(21, 21 + idlen); const ct = body.subarray(21 + idlen);
  assert.equal(rs, 4096); assert.equal(idlen, 65);
  const shared = ua.computeSecret(asPublic);
  const prkKey = crypto.createHmac('sha256', authSecret).update(shared).digest();
  const ikm = crypto.createHmac('sha256', prkKey).update(Buffer.concat([Buffer.from('WebPush: info\0'), ua.getPublicKey(), asPublic, Buffer.from([1])])).digest();
  const prk = crypto.createHmac('sha256', salt).update(ikm).digest();
  const cek = crypto.createHmac('sha256', prk).update(Buffer.concat([Buffer.from('Content-Encoding: aes128gcm\0'), Buffer.from([1])])).digest().subarray(0, 16);
  const nonce = crypto.createHmac('sha256', prk).update(Buffer.concat([Buffer.from('Content-Encoding: nonce\0'), Buffer.from([1])])).digest().subarray(0, 12);
  const d = crypto.createDecipheriv('aes-128-gcm', cek, nonce);
  d.setAuthTag(ct.subarray(ct.length - 16));
  const plain = Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]);
  assert.equal(plain[plain.length - 1], 2, 'last-record delimiter');
  return JSON.parse(plain.subarray(0, plain.length - 1).toString('utf8'));
}

test.before(async () => {
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await db.migrate();
  // config.js loaded the real .env (which may hold the live VAPID keys); start this test from none.
  delete process.env.TEKNIK_VAPID_PUBLIC; delete process.env.TEKNIK_VAPID_PRIVATE;
  const tmpEnv = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tk-push-')), '.env');
  assert.equal(push.ensureVapidKeys(tmpEnv), true);
  assert.match(fs.readFileSync(tmpEnv, 'utf8'), /^TEKNIK_VAPID_PUBLIC=.+\nTEKNIK_VAPID_PRIVATE=.+\n$/);
  assert.equal(fs.statSync(tmpEnv).mode & 0o777, 0o600);
  await new Promise((r) => pushSrv.listen(0, '127.0.0.1', r));
  pushOrigin = `http://127.0.0.1:${pushSrv.address().port}`;
  process.env.TEKNIK_PUSH_ALLOW_HOSTS = `127.0.0.1:${pushSrv.address().port}`;
  process.env.TEKNIK_PUSH_ALLOW_INSECURE = '1';
  key = await auth.createApiKey('owner', 'test');
  core = createServer(); await new Promise((r) => core.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${core.address().port}`;
});
test.after(async () => { core.closeAllConnections?.(); core.close(); pushSrv.close(); await db.pool.end();
  // Core may hold a LISTEN connection (key revocations) that never closes by itself.
  setTimeout(() => process.exit(0), 50).unref();
});

test('only real browser push services can be subscribed (no requests to private addresses)', async () => {
  for (const ep of ['http://169.254.169.254/latest', 'https://evil.example.com/push', 'http://fcm.googleapis.com/fcm/send/x', 'file:///etc/passwd']) {
    const r = await call('POST', '/api/push/subscribe', subscription(ep));
    assert.equal(r.status, 400, ep);
  }
  assert.equal(push.endpointAllowed('https://fcm.googleapis.com/fcm/send/abc'), true);
  assert.equal(push.endpointAllowed('https://web.push.apple.com/QW'), true);
  assert.equal(push.endpointAllowed('https://updates.push.services.mozilla.com/wpush/v2/x'), true);
  assert.equal((await call('POST', '/api/push/test')).status, 400, 'no devices yet');
});

test('a notification is encrypted for the device and signed with VAPID', async () => {
  const k = await call('GET', '/api/push/key');
  assert.equal(k.json.public_key, process.env.TEKNIK_VAPID_PUBLIC);
  assert.equal((await call('POST', '/api/push/subscribe', subscription(`${pushOrigin}/send/abc`))).status, 201);
  const r = await call('POST', '/api/push/test');
  assert.equal(r.status, 200, r.text); assert.deepEqual(r.json, { sent: 1, devices: 1 });
  const got = received.at(-1);
  assert.equal(got.url, '/send/abc');
  assert.equal(got.headers['content-encoding'], 'aes128gcm');
  assert.equal(got.headers.ttl, '86400');
  const msg = decrypt(got.body);
  assert.deepEqual(msg, { title: 'Teknik', body: 'Notifications work on this device.', url: '/', tag: 'test' });
  // VAPID: "vapid t=<jwt>, k=<public key>", ES256 over header.payload, aud = push service origin
  const m = got.headers.authorization.match(/^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/);
  assert.ok(m, got.headers.authorization);
  assert.equal(m[4], process.env.TEKNIK_VAPID_PUBLIC);
  const claims = JSON.parse(Buffer.from(m[2], 'base64url').toString());
  assert.equal(claims.aud, pushOrigin); assert.equal(claims.sub, 'https://core.example.test');
  assert.ok(claims.exp > Date.now() / 1000 && claims.exp < Date.now() / 1000 + 24 * 3600 + 60);
  const pub = Buffer.from(m[4], 'base64url');
  const pubKey = crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: pub.subarray(1, 33).toString('base64url'), y: pub.subarray(33).toString('base64url') }, format: 'jwk' });
  assert.ok(crypto.verify('sha256', Buffer.from(`${m[1]}.${m[2]}`), { key: pubKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(m[3], 'base64url')), 'VAPID signature verifies');
});

test('notify() reaches every device of the user and only that user; a gone subscription is removed', async () => {
  const other = await auth.createApiKey('someone-else', 'k');
  const userId = (await db.query("SELECT id FROM users WHERE name = 'owner'")).rows[0].id;
  const n = received.length;
  const r = await push.notify(userId, { title: 'Mail', body: 'From Ana', url: '/c/123', tag: 'mail:1' });
  assert.deepEqual(r, { sent: 1, devices: 1 });
  assert.deepEqual(decrypt(received.at(-1).body), { title: 'Mail', body: 'From Ana', url: '/c/123', tag: 'mail:1' });
  const evil = await push.notify(userId, { title: 'x', url: 'https://evil.example.com' });
  assert.equal(decrypt(received.at(-1).body).url, '/', 'only in-app links');
  assert.equal(evil.sent, 1);
  assert.equal((await call('POST', '/api/push/test', undefined, other)).status, 400, 'another user has no devices');
  reply = 410;
  await push.notify(userId, { title: 'gone' });
  assert.equal((await db.query('SELECT count(*)::int AS n FROM push_subscriptions')).rows[0].n, 0);
  assert.equal(received.length, n + 3);
  reply = 201;
});
