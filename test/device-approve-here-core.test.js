'use strict';
// Pairing the browser extension with Teknik Core on this computer, approved in the Teknik app (no password, no
// address): the desktop app's Core says approve_in_app to a request from 127.0.0.1, the request shows in the
// approvals inbox as "Firefox wants to connect" with the code, only a signed-in browser session can Allow or Deny it,
// codes are single use, and the extension's new key (and only such a key) pairs its browser for the browser tools.
// Real Core on in-memory PGlite.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
process.env.TEKNIK_DB = 'pglite'; process.env.TEKNIK_PGLITE_DIR = 'memory://'; process.env.NODE_ENV = 'test';
process.env.TEKNIK_FILES_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-files-devhere-'));
process.env.TEKNIK_SECRET_KEY = crypto.randomBytes(32).toString('base64');
process.env.TEKNIK_ENV_FILE = path.join(os.tmpdir(), `teknik-devhere-no-env-${process.pid}`);
delete process.env.TEKNIK_PUBLIC_URL;
process.env.TEKNIK_DESKTOP_SECRET = crypto.randomBytes(16).toString('hex'); // the desktop app runs this Core

const db = require('../core/db');
const auth = require('../core/auth');
const device = require('../core/api/device');
const { createServer } = require('../core/server');
const { safeComputerName } = require('../core/computer-name');

let core; let base; let cookie; let plainKey;
async function call(method, p, body, { key, session, headers = {} } = {}) {
  const h = { 'content-type': 'application/json', ...headers };
  if (key) h.authorization = `Bearer ${key}`;
  if (session) { h.cookie = `tk_session=${session}`; h['x-teknik-app'] = '1'; }
  const r = await fetch(base + p, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: r.status, json, text };
}
const allowPoll = (code) => db.query(`UPDATE device_links SET last_poll_at = now() - interval '10 seconds' WHERE user_code = $1`, [code]);

test.before(async () => {
  await db.migrate();
  plainKey = await auth.createApiKey('owner', 'a key made in Settings');
  const uid = (await db.query("SELECT id FROM users WHERE name = 'owner'")).rows[0].id;
  cookie = (await auth.createSession(uid, 'the Teknik app')).secret;
  core = createServer();
  await new Promise((r) => core.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${core.address().port}`;
});
test.beforeEach(async () => { device._reset(); await db.query('DELETE FROM device_links'); });
test.after(async () => { core.closeAllConnections?.(); core.close(); await auth.stopRevokeListener().catch(() => {}); await db.pool.end(); });

test('on this computer the desktop app approves: approve_in_app, and the /link page is told so', async () => {
  const s = await call('POST', '/api/device/start', { name: 'Firefox extension', client: 'extension' });
  assert.equal(s.status, 201, s.text);
  assert.equal(s.json.approve_in_app, true);
  assert.deepEqual((await call('GET', '/api/device/here')).json, { approve_in_app: true });
  // Through a proxy it is not "this computer": the normal sign-in flow.
  const viaProxy = await call('POST', '/api/device/start', { name: 'Chrome extension', client: 'extension' }, { headers: { 'x-forwarded-for': '203.0.113.9' } });
  assert.equal(viaProxy.json.approve_in_app, false);
  assert.deepEqual((await call('GET', '/api/device/here', undefined, { headers: { 'x-forwarded-for': '203.0.113.9' } })).json, { approve_in_app: false });
  // A Core that is not the desktop app's (a server, or one started by hand) keeps the sign-in page.
  const secret = process.env.TEKNIK_DESKTOP_SECRET; delete process.env.TEKNIK_DESKTOP_SECRET;
  try { assert.deepEqual((await call('GET', '/api/device/here')).json, { approve_in_app: false }); } finally { process.env.TEKNIK_DESKTOP_SECRET = secret; }
});

test('"Firefox wants to connect" waits in the app with the same code; only the signed-in app can allow it, once', async () => {
  const s = await call('POST', '/api/device/start', { name: 'Firefox extension', client: 'extension' });
  const code = s.json.user_code;
  // The signed-in app sees it in Waiting for you.
  const inbox = await call('GET', '/api/approvals', undefined, { session: cookie });
  const item = inbox.json.data.find((a) => a.kind === 'device');
  assert.ok(item, inbox.text);
  assert.equal(item.title, 'Firefox wants to connect');
  assert.equal(item.here, true, 'asked from this computer: the app pops the sheet up');
  assert.equal(item.code, code);
  assert.equal(item.id, `device:${(await db.query('SELECT id FROM device_links WHERE user_code = $1', [code])).rows[0].id}`);
  assert.deepEqual(item.decisions, ['once', 'refuse']);
  // Any program can start a request, but a key (even a full one) neither sees nor answers it.
  const asKey = await call('GET', '/api/approvals', undefined, { key: plainKey });
  assert.equal(asKey.json.data.filter((a) => a.kind === 'device').length, 0);
  const keyTry = await call('POST', `/api/approvals/${encodeURIComponent(item.id)}/decide`, { decision: 'once' }, { key: plainKey });
  assert.equal(keyTry.status, 403, keyTry.text);
  assert.equal(keyTry.json.error.type, 'session_required');
  const always = await call('POST', `/api/approvals/${encodeURIComponent(item.id)}/decide`, { decision: 'always' }, { session: cookie });
  assert.equal(always.status, 400);
  // Still waiting: the extension keeps polling.
  await allowPoll(code);
  assert.equal((await call('POST', '/api/device/token', { device_code: s.json.device_code })).json.error.type, 'authorization_pending');
  // Allow in the app.
  const ok = await call('POST', `/api/approvals/${encodeURIComponent(item.id)}/decide`, { decision: 'once' }, { session: cookie });
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.json.status, 'allowed');
  assert.deepEqual(ok.json.scopes, ['chat', 'conversations', 'files', 'tools'], 'the access the extension asked for');
  const again = await call('POST', `/api/approvals/${encodeURIComponent(item.id)}/decide`, { decision: 'once' }, { session: cookie });
  assert.equal(again.status, 409, 'single use');
  assert.equal((await call('GET', '/api/approvals', undefined, { session: cookie })).json.data.filter((a) => a.kind === 'device').length, 0);
  await allowPoll(code);
  const tok = await call('POST', '/api/device/token', { device_code: s.json.device_code });
  assert.equal(tok.status, 200, tok.text);
  assert.match(tok.json.api_key, /^tk_/);

  // The extension pairs its browser with that key: "Firefox on <this computer>", a tb_ token for the browser tools.
  const pair = await call('POST', '/api/browser/pair', { browser: 'firefox' }, { key: tok.json.api_key });
  assert.equal(pair.status, 201, pair.text);
  assert.match(pair.json.token, /^tb_/);
  assert.equal(pair.json.name, `Firefox on ${safeComputerName(os.hostname(), 'this computer')}`);
  // A key made any other way cannot pair a browser (it would receive what the AI types in the owner's browser).
  const other = await call('POST', '/api/browser/pair', { browser: 'firefox' }, { key: plainKey });
  assert.equal(other.status, 403, other.text);
  const bad = await call('POST', '/api/browser/pair', { browser: 'firefox' }, { key: 'tk_nope' });
  assert.equal(bad.status, 401);
});

test('Deny in the app turns the extension down; expired codes cannot be answered', async () => {
  const s = await call('POST', '/api/device/start', { name: 'Chrome extension', client: 'extension' });
  const item = (await call('GET', '/api/approvals?kind=device', undefined, { session: cookie })).json.data[0];
  assert.equal(item.title, 'Chrome wants to connect');
  const no = await call('POST', `/api/approvals/${encodeURIComponent(item.id)}/decide`, { decision: 'refuse' }, { session: cookie });
  assert.equal(no.json.status, 'refused');
  await allowPoll(s.json.user_code);
  assert.equal((await call('POST', '/api/device/token', { device_code: s.json.device_code })).json.error.type, 'access_denied');
  const s2 = await call('POST', '/api/device/start', { name: 'Firefox extension', client: 'extension' });
  await db.query(`UPDATE device_links SET expires_at = now() - interval '1 second' WHERE user_code = $1`, [s2.json.user_code]);
  const id = (await db.query('SELECT id FROM device_links WHERE user_code = $1', [s2.json.user_code])).rows[0].id;
  const late = await call('POST', `/api/approvals/${encodeURIComponent(`device:${id}`)}/decide`, { decision: 'once' }, { session: cookie });
  assert.equal(late.status, 410, late.text);
});
