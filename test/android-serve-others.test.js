'use strict';
// A phone's Teknik Core serving other devices (contracts section 47.5): "Let other devices use this phone's AI", off by
// default. Against a real Core on PGlite in memory started the way the phone starts it (TEKNIK_LINK_SERVE=0,
// TEKNIK_LINK_LAN=0): while off there are no codes, no network listener, no relay and frames are dropped; on, a
// device links the same way a phone links to a computer; off again ends the open link at once, and the device
// reconnects when it is on again. Only the runtime's control API (the phone's own app) has the switch.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
process.env.TEKNIK_DB = 'pglite'; process.env.TEKNIK_PGLITE_DIR = 'memory://'; process.env.NODE_ENV = 'test';
process.env.TEKNIK_FILES_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-files-serve-'));
process.env.TEKNIK_SECRET_KEY = crypto.randomBytes(32).toString('base64');
process.env.TEKNIK_ENV_FILE = path.join(os.tmpdir(), `teknik-serve-no-env-${process.pid}`);
process.env.TEKNIK_LINK_SERVE = '0'; process.env.TEKNIK_LINK_LAN = '0'; // a phone's Core
process.env.TEKNIK_LINK_PORT = '0'; process.env.TEKNIK_LINK_HOST = '127.0.0.1';
process.env.TEKNIK_COMPUTER_NAME = 'Pixel 9';
delete process.env.TEKNIK_PUBLIC_URL;

const db = require('../core/db');
const auth = require('../core/auth');
const phoneLink = require('../core/phone-link');
const { createServer } = require('../core/server');
const { createRelay } = require('../packages/phone-link/relay.cjs');

let L; let core; let base; let cookie; let relaySrv; let relayUrl; const seen = [];
async function owner(method, p, body) {
  const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json', cookie: `tk_session=${cookie}`, 'x-teknik-app': '1' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: r.status, json };
}
const lanUrl = () => `http://127.0.0.1:${phoneLink._state.lanPort}`;
const wait = async (fn, ms = 3000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 30)); } return false; };

test.before(async () => {
  L = await import('../packages/phone-link/index.js');
  process.env.TEKNIK_LINK_RELAY = 'off';
  await db.migrate();
  const uid = (await auth.ensureUser('owner')).id;
  cookie = (await auth.createSession(uid, 'test-browser')).secret;
  core = createServer();
  await new Promise((r) => core.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${core.address().port}`;
  const relay = createRelay({ tap: (dir, id, ch, m) => seen.push({ dir, id, ch, m }) });
  relaySrv = http.createServer((req, res) => { res.setHeader('access-control-allow-origin', '*'); if (!relay.handle(req, res, new URL(req.url, 'http://relay'))) { res.writeHead(404); res.end(); } });
  relaySrv.relay = relay;
  await new Promise((r) => relaySrv.listen(0, '127.0.0.1', r));
  relayUrl = `http://127.0.0.1:${relaySrv.address().port}`;
  await phoneLink.start(core);
});
test.after(async () => {
  phoneLink.stop();
  relaySrv.relay.close(); relaySrv.closeAllConnections?.(); relaySrv.close();
  core.closeAllConnections?.(); core.close();
  await auth.stopRevokeListener().catch(() => {});
  await db.pool.end();
});

test('off by default on a phone: no codes, no network listener, no relay, frames from other devices dropped', async () => {
  const st = await owner('GET', '/api/phone-link');
  assert.equal(st.status, 200);
  assert.equal(st.json.serving, false);
  assert.equal(st.json.network.on, false, 'no listener on the network');
  const o = await owner('POST', '/api/phone-link/offers');
  assert.equal(o.status, 403);
  assert.match(JSON.stringify(o.json), /link_off|Let other devices use this phone/);
  // Picking a relay does not open it while off.
  await owner('PUT', '/api/phone-link/relay', { url: relayUrl });
  assert.equal(phoneLink._state.relay, null, 'the relay stream stays closed');
  // A frame that reaches Core's own mailbox is answered by nobody.
  const replies = [];
  await phoneLink.receive('direct', 'ch1', JSON.stringify({ t: 'hello', x: 1 }), (m) => replies.push(m));
  assert.deepEqual(replies, []);
  // Core's own API has no switch: it is the phone's, in the runtime's control API.
  assert.equal((await owner('PUT', '/api/phone-link/serving', { on: true })).status, 404);
  assert.equal(phoneLink.serving(), false);
});

test('on: a device links like a phone to a computer; off ends the link at once; on again it reconnects', async () => {
  const on = await phoneLink.setServing(true);
  assert.equal(on.serving, true);
  assert.equal(on.network.on, true, 'the network listener opens with the switch (TEKNIK_LINK_LAN is 0 on a phone)');
  const o = await owner('POST', '/api/phone-link/offers');
  assert.equal(o.status, 201, JSON.stringify(o.json));
  assert.ok(await wait(() => phoneLink._state.relay), 'a code is out: the relay is used as on a computer');
  const parsed = L.parseLink(o.json.link);
  parsed.direct = [lanUrl()];
  const { record, conn } = await L.linkWithOffer(parsed, { name: 'Laptop', platform: 'linux' });
  assert.equal(conn.via, 'direct');
  assert.equal((await conn.fetch('/api/me')).status, 200);
  let closed = null; conn.onClose = (e) => { closed = e || {}; };
  // Off: the open link ends, the listener and the relay close, no new codes.
  const off = await phoneLink.setServing(false);
  assert.equal(off.serving, false);
  assert.equal(off.network.on, false);
  assert.ok(await wait(() => conn.closed), 'the open link ended');
  assert.equal(phoneLink._state.sessions.size, 0);
  assert.equal(phoneLink._state.relay, null);
  assert.equal((await owner('POST', '/api/phone-link/offers')).status, 403);
  await assert.rejects(conn.fetch('/api/me'));
  assert.ok(closed !== null);
  await assert.rejects(L.connect({ ...record, direct: [lanUrl().replace(/:\d+$/, ':1')], relay: null }, { openMs: 800 }), (e) => e.code === 'unreachable');
  // The device stays in the list and reconnects when the phone turns it on again.
  await phoneLink.setServing(true);
  const again = await L.connect({ ...record, direct: [lanUrl()] });
  try { assert.equal((await again.fetch('/api/me')).status, 200); } finally { again.close(); }
  const devs = (await owner('GET', '/api/phone-link')).json.devices;
  assert.ok(devs.some((d) => d.name === 'Laptop'));
  await phoneLink.setServing(false);
});

test('while off, a real first frame from another device gets no answer at all', async () => {
  await phoneLink.setServing(true);
  const o = await owner('POST', '/api/phone-link/offers');
  const parsed = L.parseLink(o.json.link);
  const kp = await L.newKeyPair();
  const claim = await L.makeClaim({ computerPub: parsed.pub, secret: parsed.secret, phonePub: kp.pub, name: 'Late', platform: 'linux' });
  await phoneLink.setServing(false);
  const replies = [];
  await phoneLink.receive('direct', 'ch-late', JSON.stringify(claim.frame || claim), (m) => replies.push(m));
  await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual(replies, [], 'nothing answers, not even an error');
});

test('the runtime: the switch is the control API\'s and a phone\'s only; the phone starts Core with it off', async () => {
  const { App } = require('../packages/core-runtime/main.js');
  const { createControl } = require('../packages/core-runtime/control.js');
  const ROOT = path.join(__dirname, '..');
  // A computer always serves the devices linked to it: no switch there.
  const desk = new App({ data: fs.mkdtempSync(path.join(os.tmpdir(), 'tk-serve-')), resources: ROOT, hw: { platform: 'linux', arch: 'x64', ramTotal: 8e9, cpuCores: 4, gpu: null, backend: 'cpu' } });
  await assert.rejects(desk.setLinkOthers(true), (e) => e.status === 400);
  const phone = new App({ data: fs.mkdtempSync(path.join(os.tmpdir(), 'tk-serve-p-')), resources: ROOT, hw: { platform: 'android', arch: 'arm64', ramTotal: 8e9, cpuCores: 8, gpu: null, backend: 'cpu', phone: true } });
  assert.equal(phone.settings.get().linkOthers, undefined, 'off by default');
  const ctl = createControl(phone);
  const url = `http://127.0.0.1:${await ctl.listen(0)}`;
  try {
    const put = (body, token = ctl.token) => fetch(`${url}/phone-link/serving`, { method: 'PUT', headers: { 'content-type': 'application/json', ...(token ? { 'x-teknik-control': token } : {}) }, body: JSON.stringify(body) });
    assert.equal((await put({ on: true }, null)).status, 401, 'needs the control token (the phone app only)');
    assert.equal((await put({ on: 'yes' })).status, 400);
    const r = await put({ on: true });
    assert.equal(r.status, 200);
    assert.equal((await r.json()).linkOthers, true);
    assert.equal(phone.settings.get().linkOthers, true, 'kept for the next start');
  } finally { ctl.server.close(); ctl.server.closeAllConnections(); }
  // The phone starts Core with TEKNIK_LINK_SERVE from the switch.
  const src = fs.readFileSync(path.join(ROOT, 'packages/core-runtime/main.js'), 'utf8');
  assert.match(src, /this\.hw\.phone \? \{ TEKNIK_LINK_SERVE: s\.linkOthers === true \? '1' : '0' \}/);
});
