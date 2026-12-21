'use strict';
// Phone link (contracts section 46) end to end, against a real Core on PGlite in memory, its own network listener on
// 127.0.0.1 and a relay (packages/phone-link/relay.cjs) on another port: one scan links a phone; single use, expiry,
// wrong secret; the relay sees only ciphertext; the computer's own address first, the relay second; chat streaming,
// approvals and files through the link; unlink cuts it off; the sign-in flow waits for Allow with the same code.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
process.env.TEKNIK_DB = 'pglite'; process.env.TEKNIK_PGLITE_DIR = 'memory://'; process.env.NODE_ENV = 'test';
process.env.TEKNIK_FILES_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-files-phone-'));
process.env.TEKNIK_SECRET_KEY = crypto.randomBytes(32).toString('base64');
process.env.TEKNIK_ENV_FILE = path.join(os.tmpdir(), `teknik-phone-no-env-${process.pid}`);
process.env.TEKNIK_LINK_LAN = '1'; process.env.TEKNIK_LINK_PORT = '0'; process.env.TEKNIK_LINK_HOST = '127.0.0.1';
process.env.TEKNIK_COMPUTER_NAME = 'studio';
process.env.TEKNIK_LINK_RELAY = 'off'; // no default relay here; the default is tested below with a local relay
delete process.env.TEKNIK_PUBLIC_URL;

const db = require('../core/db');
const auth = require('../core/auth');
const phoneLink = require('../core/phone-link');
const { createServer, _router } = require('../core/server');
const { createRelay } = require('../packages/phone-link/relay.cjs');

let L; let core; let base; let cookie; let uid; let relaySrv; let relayUrl; const seen = [];
const SECRET_WORD = 'PLAINTEXT-MARK-4b1d';

async function owner(method, p, body) {
  const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json', cookie: `tk_session=${cookie}`, 'x-teknik-app': '1' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: r.status, json };
}
const lanUrl = () => `http://127.0.0.1:${phoneLink._state.lanPort}`;
async function offer({ direct = [lanUrl()], relay = true } = {}) {
  const o = await owner('POST', '/api/phone-link/offers');
  assert.equal(o.status, 201, JSON.stringify(o.json));
  const parsed = L.parseLink(o.json.link);
  assert.ok(parsed, 'the link parses');
  parsed.direct = direct; // this machine's real network addresses are not reachable in the test (listener on 127.0.0.1)
  if (!relay) parsed.relay = null;
  return { o: o.json, parsed };
}
const relayHits = () => seen.length;

test.before(async () => {
  L = await import('../packages/phone-link/index.js');
  await db.migrate();
  uid = (await auth.ensureUser('owner')).id;
  cookie = (await auth.createSession(uid, 'test-browser')).secret;
  // A route that echoes, so the test can see what reached Core and with which credentials.
  _router.add('POST', '/api/test-echo', async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks).toString('utf8');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ via: req.user.via, keyId: req.user.keyId || null, length: body.length, head: body.slice(0, 20), phone: req.headers['x-teknik-phone-link'] || null, cookie: req.headers.cookie || null }));
  });
  _router.add('GET', '/api/test-stream', async (req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (let i = 0; i < 3; i++) { res.write(`data: {"n":${i},"w":"${SECRET_WORD}"}\n\n`); await new Promise((r) => setTimeout(r, 30)); }
    res.end();
  });
  core = createServer();
  await new Promise((r) => core.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${core.address().port}`;
  const relay = createRelay({ tap: (dir, id, ch, m) => seen.push({ dir, id, ch, m }) });
  relaySrv = http.createServer((req, res) => {
    res.setHeader('access-control-allow-origin', '*');
    if (!relay.handle(req, res, new URL(req.url, 'http://relay'))) { res.writeHead(404); res.end(); }
  });
  relaySrv.relay = relay;
  await new Promise((r) => relaySrv.listen(0, '127.0.0.1', r));
  relayUrl = `http://127.0.0.1:${relaySrv.address().port}`;
  await phoneLink.start(core);
  const set = await owner('PUT', '/api/phone-link/relay', { url: relayUrl });
  assert.equal(set.status, 200, JSON.stringify(set.json));
  for (let i = 0; i < 50 && !(phoneLink._state.relay && phoneLink._state.relay.connected); i++) await new Promise((r) => setTimeout(r, 40));
  assert.ok(phoneLink._state.relay.connected, 'the computer listens on the relay');
});
test.after(async () => {
  phoneLink.stop();
  relaySrv.relay.close(); relaySrv.closeAllConnections?.(); relaySrv.close();
  core.closeAllConnections?.(); core.close();
  await auth.stopRevokeListener().catch(() => {});
  await db.pool.end();
});

test('the QR link carries the key, a one-time secret, the addresses and the relay; no address to type', async () => {
  const o = await owner('POST', '/api/phone-link/offers');
  assert.equal(o.status, 201);
  assert.match(o.json.link, /^teknik:\/\/link\?v=1&/);
  assert.ok(o.json.qr.startsWith(`${relayUrl}/link#v=1&`), 'with a relay the QR is an https-style link whose secret sits after #');
  const p = L.parseLink(o.json.qr);
  assert.equal(p.name, 'studio');
  assert.deepEqual(p.relay, { url: relayUrl, id: phoneLink._state.ident.relayId });
  assert.equal(L.unb64u(p.secret).length, 16);
  assert.deepEqual(L.parseLink(o.json.link), p, 'both forms say the same');
  assert.equal(L.parseLink('https://example.com/'), null);
  assert.equal(L.parseLink('teknik://link?v=2&k=x'), null);
  // Keys cannot make offers: only a signed-in browser.
  const key = await auth.createApiKey('owner', 'full key');
  const r = await fetch(`${base}/api/phone-link/offers`, { method: 'POST', headers: { authorization: `Bearer ${key}` } });
  assert.equal(r.status, 403);
});

test('one scan links: same network first, the relay never sees it, and requests reach Core with the phone key', async () => {
  const before = relayHits();
  const { o, parsed } = await offer();
  const { record, conn } = await L.linkWithOffer(parsed, { name: 'Pixel 9', platform: 'android' });
  try {
    assert.equal(conn.via, 'direct', 'the computer\'s own address answered first');
    assert.equal(relayHits(), before, 'nothing went through the relay');
    assert.equal(record.name, 'studio');
    assert.ok(record.device_id && record.key.jwk.d, 'the phone keeps its own private key');
    assert.ok(!JSON.stringify(record).includes('tk_'), 'the phone never gets the API key');
    const st = await owner('GET', `/api/phone-link/offers/${o.id}`);
    assert.equal(st.json.status, 'linked');
    assert.equal(st.json.device.name, 'Pixel 9');
    const r = await conn.fetch('/api/test-echo', { method: 'POST', headers: { 'content-type': 'application/json', cookie: 'tk_session=stolen' }, body: JSON.stringify({ hi: 1 }) });
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.equal(j.via, 'key'); assert.equal(j.phone, '1'); assert.equal(j.cookie, null, 'cookies from the phone are not passed on');
    const me = await (await conn.fetch('/api/me')).json();
    assert.equal(me.user.name, 'owner');
    const list = await owner('GET', '/api/phone-link');
    assert.equal(list.json.devices.length >= 1, true);
    assert.equal(list.json.devices[0].name, 'Pixel 9');
    assert.equal(list.json.devices[0].online, true);
  } finally { conn.close(); }
});

test('single use: the same code cannot link a second phone', async () => {
  const { parsed } = await offer();
  const a = await L.linkWithOffer(parsed, { name: 'First' });
  a.conn.close();
  await assert.rejects(L.linkWithOffer(parsed, { name: 'Second' }), (e) => e.code === 'used');
});

test('expired codes and wrong secrets do not link', async () => {
  const { o, parsed } = await offer();
  phoneLink._state.offers.get(o.id).expires = Date.now() - 1000;
  await assert.rejects(L.linkWithOffer(parsed, { name: 'Late' }), (e) => e.code === 'used');
  const { parsed: p2 } = await offer();
  const wrong = { ...p2, secret: L.b64u(crypto.randomBytes(16)) };
  await assert.rejects(L.linkWithOffer(wrong, { name: 'Guess' }), (e) => e.code === 'used');
  // A forged computer key: the phone refuses the welcome (nobody can open the claim).
  const { parsed: p3 } = await offer();
  const other = await L.newKeyPair();
  await assert.rejects(L.linkWithOffer({ ...p3, pub: other.pub }, { name: 'Fooled' }), (e) => e.code === 'used' || e.code === 'unreachable');
});

test('away from home: the relay carries it, and sees only ciphertext', async () => {
  const from = seen.length;
  const { parsed } = await offer({ direct: ['http://127.0.0.1:1'] }); // the home address does not answer
  const { record, conn } = await L.linkWithOffer(parsed, { name: 'On mobile data' });
  try {
    assert.equal(conn.via, 'relay');
    const big = SECRET_WORD + 'x'.repeat(400 * 1024); // more than two body frames
    const r = await conn.fetch('/api/test-echo', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: big });
    const j = await r.json();
    assert.equal(j.length, big.length); assert.equal(j.head, big.slice(0, 20));
    // Streaming answers arrive as a stream.
    const s = await conn.fetch('/api/test-stream');
    assert.equal(s.headers.get('content-type'), 'text/event-stream');
    const text = await s.text();
    assert.equal((text.match(/data:/g) || []).length, 3);
    const keyRow = (await db.query('SELECT key_enc FROM phone_links WHERE id::text = $1', [record.device_id])).rows[0];
    const apiKey = require('../core/secrets').decrypt(keyRow.key_enc);
    const traffic = seen.slice(from).map((x) => x.m).join('\n');
    assert.ok(seen.length - from > 5, 'the relay carried the traffic');
    for (const plain of [SECRET_WORD, '/api/test-echo', '/api/test-stream', 'text/event-stream', apiKey, 'On mobile data', parsed.secret, record.device_id]) {
      assert.ok(!traffic.includes(plain), `the relay never sees ${plain.slice(0, 24)}`);
    }
  } finally { conn.close(); }
});

test('reconnect: the linked phone says hello, own address first, then the relay', async () => {
  const { parsed } = await offer();
  const { record, conn } = await L.linkWithOffer(parsed, { name: 'Again' });
  conn.close();
  record.direct = [lanUrl()];
  const c1 = await L.connect(record);
  assert.equal(c1.via, 'direct'); c1.close();
  record.direct = ['http://127.0.0.1:1'];
  const c2 = await L.connect(record);
  assert.equal(c2.via, 'relay');
  assert.equal((await c2.fetch('/api/me')).status, 200);
  c2.close();
});

test('chat, approvals, sessions and a computer\'s folders answer through the link', async () => {
  const { parsed } = await offer();
  const { conn } = await L.linkWithOffer(parsed, { name: 'Remote' });
  try {
    const conv = await conn.fetch('/api/conversations', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: 'From the phone' }) });
    assert.equal(conv.status, 201, await conv.clone().text());
    for (const p of ['/api/conversations', '/api/approvals', '/api/live', '/api/computers', '/api/status', '/v1/models']) {
      const r = await conn.fetch(p);
      assert.ok(r.status === 200, `${p} answered ${r.status}`);
    }
    const blocked = await conn.fetch('/api/auth/desktop?t=1.2');
    assert.equal(blocked.status, 403);
    const notApi = await conn.fetch('/index.html');
    assert.equal(notApi.status, 403);
    // Only the Core it was started with: no server known, nothing is forwarded to a guessed port.
    const was = phoneLink._state.server; phoneLink._state.server = null;
    try { await assert.rejects(conn.fetch('/api/status'), /still starting/); } finally { phoneLink._state.server = was; }
    assert.equal((await conn.fetch('/api/status')).status, 200);
  } finally { conn.close(); }
});

test('unlink cuts the phone off at once and it cannot come back', async () => {
  const { parsed } = await offer();
  const { record, conn } = await L.linkWithOffer(parsed, { name: 'Lost phone' });
  const closed = new Promise((r) => { conn.onClose = r; });
  const del = await owner('DELETE', `/api/phone-link/devices/${record.device_id}`);
  assert.equal(del.status, 200);
  const e = await closed;
  assert.equal(e.code, 'unlinked');
  await assert.rejects(L.connect({ ...record, direct: [lanUrl()] }), (x) => x.code === 'unlinked');
  const key = (await db.query('SELECT k.revoked_at FROM phone_links p JOIN api_keys k ON k.id = p.key_id WHERE p.id::text = $1', [record.device_id])).rows[0];
  assert.ok(key.revoked_at, 'its key is revoked');
});

test('sign in instead: the phone asks, both screens show the same code, the owner allows on the computer', async () => {
  const ident = phoneLink._state.ident;
  const entry = { name: 'studio', pub: ident.pub, direct: ['http://127.0.0.1:1'], relay: { url: relayUrl, id: ident.relayId } };
  let shown = null;
  const p = L.askToLink(entry, { name: 'Tablet', onCode: (c) => { shown = c; } });
  let ask = null;
  for (let i = 0; i < 100 && !ask; i++) { const s = await owner('GET', '/api/phone-link'); ask = s.json.asks[0]; if (!ask) await new Promise((r) => setTimeout(r, 30)); }
  assert.ok(ask, 'the computer lists the waiting phone');
  assert.equal(ask.name, 'Tablet');
  assert.match(ask.code, /^\d{6}$/);
  for (let i = 0; i < 50 && !shown; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(shown, ask.code, 'the same six digits on both screens');
  const key = await auth.createApiKey('owner', 'a key cannot allow');
  const viaKey = await fetch(`${base}/api/phone-link/asks/${ask.id}/allow`, { method: 'POST', headers: { authorization: `Bearer ${key}` } });
  assert.equal(viaKey.status, 403);
  const ok = await owner('POST', `/api/phone-link/asks/${ask.id}/allow`);
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  const { record, conn } = await p;
  assert.equal(conn.via, 'relay');
  assert.equal((await conn.fetch('/api/me')).status, 200);
  assert.ok(record.device_id);
  conn.close();
  // Deny: the phone hears no.
  const p2 = L.askToLink(entry, { name: 'Stranger' });
  let ask2 = null;
  for (let i = 0; i < 100 && !ask2; i++) { const s = await owner('GET', '/api/phone-link'); ask2 = s.json.asks.find((a) => a.name === 'Stranger'); if (!ask2) await new Promise((r) => setTimeout(r, 30)); }
  await owner('POST', `/api/phone-link/asks/${ask2.id}/deny`);
  await assert.rejects(p2, (e) => /said no/.test(e.message));
});

test('the relay: only the token holder listens on its id; frames for nobody are refused', async () => {
  const id = phoneLink._state.ident.relayId;
  const wrong = await fetch(`${relayUrl}/v1/relay/${id}/listen`, { headers: { authorization: 'Bearer not-the-token-at-all-000' } });
  assert.equal(wrong.status, 401);
  const sendWrong = await fetch(`${relayUrl}/v1/relay/${id}/send`, { method: 'POST', headers: { authorization: 'Bearer not-the-token-at-all-000', 'content-type': 'application/json' }, body: '{"ch":"aaaaaaaaaaaaaaaaaaaa","m":"x"}' });
  assert.equal(sendWrong.status, 401);
  const offline = await fetch(`${relayUrl}/v1/relay/${'z'.repeat(32)}/up`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"ch":"aaaaaaaaaaaaaaaaaaaa","m":"x"}' });
  assert.equal(offline.status, 503);
  const info = await (await fetch(`${relayUrl}/v1/relay`)).json();
  assert.equal(info.relay, true);
  assert.equal(await L.relayIdFor(phoneLink._state.ident.relayToken), id);
  // Core's own address serves the phone side only, for its own id.
  const listen = await fetch(`${base}/v1/relay/${id}/listen`);
  assert.equal(listen.status, 404);
  const other = await fetch(`${base}/v1/relay/${'z'.repeat(32)}/down?ch=aaaaaaaaaaaaaaaaaaaa`);
  assert.equal(other.status, 404);
});

test('a relay address that is not a relay is refused; choosing none turns it off', async () => {
  const bad = await owner('PUT', '/api/phone-link/relay', { url: base });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.error.type, 'not_a_relay');
  const none = await owner('PUT', '/api/phone-link/relay', { url: null });
  assert.equal(none.json.relay, null);
  const o = await owner('POST', '/api/phone-link/offers');
  assert.match(o.json.qr, /^teknik:\/\/link\?/, 'no relay: the QR is the app link');
  assert.ok(!o.json.qr.includes('&r='));
  await owner('PUT', '/api/phone-link/relay', { url: relayUrl });
});

test('zero choices: the default relay is used until the owner picks another or turns it off', async () => {
  // The shipped default (owner, 2026-12-21) with nothing set; read only, nothing connects to it here.
  assert.equal(phoneLink.defaultRelay({ NODE_ENV: 'production' }), 'https://cloud.teknik.sh');
  assert.equal(phoneLink.defaultRelay({}), 'https://cloud.teknik.sh');
  assert.equal(phoneLink.defaultRelay({ TEKNIK_LINK_RELAY: 'off' }), null);
  assert.equal(phoneLink.defaultRelay({ TEKNIK_LINK_RELAY: 'https://relay.example.org/' }), 'https://relay.example.org');
  assert.equal(phoneLink.defaultRelay({ NODE_ENV: 'test' }), null, 'tests never reach the hosted relay by themselves');
  // A computer whose default is the test relay, owner has picked nothing.
  process.env.TEKNIK_LINK_RELAY = relayUrl;
  try {
    const d = await owner('PUT', '/api/phone-link/relay', { url: 'default' });
    assert.equal(d.status, 200);
    let st = (await owner('GET', '/api/phone-link')).json;
    assert.equal(st.relay.url, relayUrl); assert.equal(st.relay.default, true);
    assert.equal((await db.query('SELECT relay_url FROM phone_link_identity')).rows[0].relay_url, null, 'stored as "the default", not as an address');
    const o = await owner('POST', '/api/phone-link/offers');
    assert.ok(o.json.qr.startsWith(`${relayUrl}/link#`), 'the code carries the default relay');
    for (let i = 0; i < 50 && !(phoneLink._state.relay && phoneLink._state.relay.connected); i++) await new Promise((r) => setTimeout(r, 40));
    // Linking from "mobile data" (no direct address) works with no choice made.
    const { record, conn } = await L.linkWithOffer({ ...L.parseLink(o.json.link), direct: [] }, { name: 'Default phone', fetch });
    assert.equal(conn.via, 'relay'); conn.close();
    assert.ok(record.relay && record.relay.url === relayUrl);
    // "Only on the same Wi-Fi" overrides the default and stays off.
    await owner('PUT', '/api/phone-link/relay', { url: null });
    st = (await owner('GET', '/api/phone-link')).json;
    assert.equal(st.relay, null);
    assert.equal((await db.query('SELECT relay_url FROM phone_link_identity')).rows[0].relay_url, '');
    assert.equal(phoneLink._state.relay, null, 'nothing listens on any relay');
  } finally {
    process.env.TEKNIK_LINK_RELAY = 'off';
    await owner('PUT', '/api/phone-link/relay', { url: relayUrl });
  }
});
