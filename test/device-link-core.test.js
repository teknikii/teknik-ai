'use strict';
// Device link (contracts section 25) against a real Core on PGlite in memory: start, poll, approve in a browser
// session, collect one scoped key; expiry, deny, scope rules, single use, session-only decisions, rate limits, sweep.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
process.env.TEKNIK_DB = 'pglite'; process.env.TEKNIK_PGLITE_DIR = 'memory://'; process.env.NODE_ENV = 'test';
process.env.TEKNIK_FILES_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-files-device-'));
process.env.TEKNIK_SECRET_KEY = crypto.randomBytes(32).toString('base64');
process.env.TEKNIK_ENV_FILE = path.join(os.tmpdir(), `teknik-device-no-env-${process.pid}`); // never read this machine's .env
delete process.env.TEKNIK_PUBLIC_URL;

const db = require('../core/db');
const auth = require('../core/auth');
const device = require('../core/api/device');
const { createServer } = require('../core/server');

let core; let base; let cookie; let fullKey; let uid;

async function call(method, p, body, { key, session, app = true } = {}) {
  const h = { 'content-type': 'application/json' };
  if (key) h.authorization = `Bearer ${key}`;
  if (session) { h.cookie = `tk_session=${session}`; if (app) h['x-teknik-app'] = '1'; }
  const r = await fetch(base + p, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: r.status, json };
}
const start = (body) => call('POST', '/api/device/start', body);
const poll = (code) => call('POST', '/api/device/token', { device_code: code });
const asOwner = (method, p, body) => call(method, p, body, { session: cookie });
const linkByCode = async (userCode) => (await db.query('SELECT * FROM device_links WHERE user_code = $1', [userCode])).rows[0];
const allowPoll = (userCode) => db.query(`UPDATE device_links SET last_poll_at = now() - interval '10 seconds' WHERE user_code = $1`, [userCode]);
const keyCount = async () => Number((await db.query('SELECT count(*)::int AS n FROM api_keys')).rows[0].n);

test.before(async () => {
  await db.migrate();
  fullKey = await auth.createApiKey('owner', 'full');
  uid = (await db.query("SELECT id FROM users WHERE name = 'owner'")).rows[0].id;
  cookie = (await auth.createSession(uid, 'test-browser')).secret;
  core = createServer();
  await new Promise((r) => core.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${core.address().port}`;
});
test.beforeEach(async () => { device._reset(); await db.query('DELETE FROM device_links'); });
test.after(async () => { core.closeAllConnections?.(); core.close(); await auth.stopRevokeListener().catch(() => {}); await db.pool.end(); });

test('flow: start, pending, approve in the app with fewer scopes, collect a working scoped key once', async () => {
  const s = await start({ name: 'teknik CLI (laptop)', client: 'cli', host: 'laptop', scopes: ['chat', 'conversations', 'files'] });
  assert.equal(s.status, 201, JSON.stringify(s.json));
  assert.match(s.json.device_code, /^tkd_[A-Za-z0-9_-]{43}$/);
  assert.match(s.json.user_code, /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}$/);
  assert.equal(s.json.verify_url, `${base}/link`);
  assert.equal(s.json.verify_url_complete, `${base}/link?code=${s.json.user_code}`);
  assert.equal(s.json.interval, 5);
  assert.equal(s.json.expires_in, 600);
  const row = await linkByCode(s.json.user_code);
  assert.equal(row.device_hash, auth.sha256(s.json.device_code), 'only the hash of the device code is stored');
  assert.ok(!JSON.stringify(row).includes(s.json.device_code));

  let p = await poll(s.json.device_code);
  assert.equal(p.status, 400); assert.equal(p.json.error.type, 'authorization_pending');
  p = await poll(s.json.device_code);
  assert.equal(p.status, 429); assert.equal(p.json.error.type, 'slow_down', 'polling sooner than interval');

  // The app finds it by the code it shows, typed in any case and without the dash.
  const typed = s.json.user_code.replace('-', '').toLowerCase();
  const list = await asOwner('GET', `/api/device/pending?user_code=${typed}`);
  assert.equal(list.status, 200);
  assert.equal(list.json.data.length, 1);
  const link = list.json.data[0];
  assert.deepEqual(Object.keys(link).sort(), ['client', 'created_at', 'expires_at', 'host', 'id', 'ip', 'name', 'scopes', 'user_agent', 'user_code']);
  assert.equal(link.name, 'teknik CLI (laptop)'); assert.equal(link.client, 'cli'); assert.equal(link.host, 'laptop');
  assert.deepEqual(link.scopes, ['chat', 'conversations', 'files']);
  assert.equal((await asOwner('GET', '/api/device/pending')).json.data.length, 1, 'unfiltered list');

  const before = await keyCount();
  const ok = await asOwner('POST', `/api/device/${link.id}/approve`, { scopes: ['chat', 'conversations'], name: 'My laptop' });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  assert.deepEqual(ok.json, { id: link.id, status: 'approved', name: 'My laptop', scopes: ['chat', 'conversations'] });
  assert.equal(await keyCount(), before, 'no key exists until the program collects it');
  assert.equal((await asOwner('POST', `/api/device/${link.id}/approve`, {})).status, 409, 'already decided');
  assert.equal((await asOwner('GET', '/api/device/pending')).json.data.length, 0, 'decided links leave the waiting list');

  const got = await poll(s.json.device_code);
  assert.equal(got.status, 200, JSON.stringify(got.json));
  assert.match(got.json.api_key, /^tk_/);
  assert.equal(got.json.name, 'My laptop');
  assert.deepEqual(got.json.scopes, ['chat', 'conversations']);
  assert.equal(got.json.core, base);
  assert.deepEqual(got.json.user, { name: 'owner' });
  assert.equal(await keyCount(), before + 1);

  // The key works, within its scopes.
  const k = got.json.api_key;
  assert.equal((await call('GET', '/api/me', undefined, { key: k })).status, 200);
  assert.equal((await call('GET', '/api/conversations', undefined, { key: k })).status, 200);
  const denied = await call('GET', '/api/keys', undefined, { key: k });
  assert.equal(denied.status, 403); assert.equal(denied.json.error.type, 'insufficient_scope');
  const listed = await call('GET', '/api/keys', undefined, { key: fullKey });
  const mine = listed.json.data.find((x) => x.id === got.json.key_id || String(x.id) === String(got.json.key_id));
  assert.ok(mine, 'the key shows in Settings > API keys'); assert.deepEqual(mine.scopes, ['chat', 'conversations']);

  // Single use: the device code is spent.
  const again = await poll(s.json.device_code);
  assert.equal(again.status, 400); assert.equal(again.json.error.type, 'invalid_grant');
  assert.equal((await linkByCode(s.json.user_code)).status, 'delivered');

  // Audit: approve, and key.create via the device link.
  await new Promise((r) => setTimeout(r, 100));
  const acts = (await db.query(`SELECT action, details FROM audit_log WHERE action IN ('device.approve','key.create') ORDER BY id`)).rows;
  assert.ok(acts.some((a) => a.action === 'device.approve'));
  const kc = acts.find((a) => a.action === 'key.create' && a.details.via === 'device_link');
  assert.ok(kc, 'key.create audited with via device_link');
  assert.equal(kc.details.link_id, link.id); assert.equal(kc.details.client, 'cli');
  assert.ok(!JSON.stringify(acts).includes(k), 'the key never reaches the audit log');

  // Revoking works like any key.
  assert.equal((await call('DELETE', `/api/keys/${got.json.key_id}`, undefined, { key: fullKey })).status, 200);
  assert.equal((await call('GET', '/api/me', undefined, { key: k })).status, 401);
});

test('default and full-access requests', async () => {
  const d = await start({ name: 'Teknik Code view (laptop)', client: 'code' });
  assert.equal(d.status, 201);
  assert.deepEqual((await linkByCode(d.json.user_code)).requested_scopes, ['chat', 'conversations', 'files', 'tools']);
  const f = await start({ name: 'teknik CLI', client: 'cli', scopes: null });
  const row = await linkByCode(f.json.user_code);
  assert.equal(row.requested_scopes, null); assert.equal(row.full_access, true);
  const shown = (await asOwner('GET', '/api/device/pending')).json.data.find((x) => x.id === row.id);
  assert.equal(shown.scopes, null, 'null shows as Full access');
  // Full access asked: the owner may keep it or give any list.
  assert.equal((await asOwner('POST', `/api/device/${row.id}/approve`, {})).json.scopes, null);
  const got = await poll(f.json.device_code);
  assert.equal(got.status, 200); assert.equal(got.json.scopes, null);
  assert.equal((await call('GET', '/api/keys', undefined, { key: got.json.api_key })).status, 200, 'full key reaches admin routes');
  const f2 = await start({ name: 'teknik CLI 2', client: 'cli', scopes: null });
  const id2 = (await linkByCode(f2.json.user_code)).id;
  const narrowed = await asOwner('POST', `/api/device/${id2}/approve`, { scopes: ['admin', 'chat'] });
  assert.equal(narrowed.status, 200); assert.deepEqual(narrowed.json.scopes, ['admin', 'chat']);
});

test('scopes: unknown names, wider than asked, and bad start bodies are refused', async () => {
  const bad = await start({ name: 'x', client: 'cli', scopes: ['chat', 'root'] });
  assert.equal(bad.status, 400); assert.equal(bad.json.error.type, 'invalid_scope');
  assert.equal((await start({ name: 'x', client: 'cli', scopes: [] })).json.error.type, 'invalid_scope');
  assert.equal((await start({ name: '', client: 'cli' })).json.error.type, 'invalid_request');
  assert.equal((await start({ name: 'a'.repeat(81), client: 'cli' })).json.error.type, 'invalid_request');
  assert.equal((await start({ name: 'line\nbreak', client: 'cli' })).json.error.type, 'invalid_request');
  assert.equal((await start({ name: 'ok', client: 'robot' })).json.error.type, 'invalid_request');
  assert.equal((await start({ name: 'ok', client: 'cli', host: 'h'.repeat(121) })).json.error.type, 'invalid_request');

  const s = await start({ name: 'ext', client: 'extension', scopes: ['chat'] });
  const id = (await linkByCode(s.json.user_code)).id;
  const wider = await asOwner('POST', `/api/device/${id}/approve`, { scopes: ['chat', 'files'] });
  assert.equal(wider.status, 400); assert.equal(wider.json.error.type, 'invalid_scope');
  const full = await asOwner('POST', `/api/device/${id}/approve`, { scopes: null });
  assert.equal(full.status, 400); assert.equal(full.json.error.type, 'invalid_scope');
  const unknown = await asOwner('POST', `/api/device/${id}/approve`, { scopes: ['nope'] });
  assert.equal(unknown.json.error.type, 'invalid_scope');
  assert.equal((await asOwner('POST', `/api/device/${id}/approve`, { name: '' })).json.error.type, 'invalid_request');
  assert.equal((await linkByCode(s.json.user_code)).status, 'pending', 'refused approvals change nothing');
});

test('deny: the program is told, and the link cannot be approved afterwards', async () => {
  const s = await start({ name: 'unknown thing', client: 'other' });
  const id = (await linkByCode(s.json.user_code)).id;
  const d = await asOwner('POST', `/api/device/${id}/deny`);
  assert.equal(d.status, 200); assert.deepEqual(d.json, { id, status: 'denied' });
  const p = await poll(s.json.device_code);
  assert.equal(p.status, 403); assert.equal(p.json.error.type, 'access_denied');
  assert.equal((await asOwner('POST', `/api/device/${id}/approve`, {})).json.error.type, 'already_decided');
  assert.equal((await asOwner('POST', `/api/device/${id}/deny`)).status, 409);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal((await db.query(`SELECT count(*)::int AS n FROM audit_log WHERE action = 'device.deny' AND target = $1`, [`device:${id}`])).rows[0].n, 1);
});

test('expiry: unapproved and approved-but-uncollected links expire with no key', async () => {
  const s = await start({ name: 'slow', client: 'cli' });
  const id = (await linkByCode(s.json.user_code)).id;
  await db.query(`UPDATE device_links SET expires_at = now() - interval '1 second' WHERE id = $1`, [id]);
  assert.equal((await asOwner('GET', '/api/device/pending')).json.data.length, 0, 'expired links are not listed');
  const a = await asOwner('POST', `/api/device/${id}/approve`, {});
  assert.equal(a.status, 410); assert.equal(a.json.error.type, 'expired_token');
  const p = await poll(s.json.device_code);
  assert.equal(p.status, 410); assert.equal(p.json.error.type, 'expired_token');

  const s2 = await start({ name: 'approved late', client: 'cli' });
  const id2 = (await linkByCode(s2.json.user_code)).id;
  assert.equal((await asOwner('POST', `/api/device/${id2}/approve`, {})).status, 200);
  await db.query(`UPDATE device_links SET expires_at = now() - interval '1 second' WHERE id = $1`, [id2]);
  const before = await keyCount();
  const p2 = await poll(s2.json.device_code);
  assert.equal(p2.status, 410); assert.equal(p2.json.error.type, 'expired_token');
  assert.equal(await keyCount(), before, 'no key ever existed');
  assert.equal((await linkByCode(s2.json.user_code)).status, 'expired');
});

test('decisions and the waiting list need a browser session, never a key', async () => {
  const s = await start({ name: 'thing', client: 'cli' });
  const id = (await linkByCode(s.json.user_code)).id;
  for (const [m, p] of [['GET', '/api/device/pending'], ['POST', `/api/device/${id}/approve`], ['POST', `/api/device/${id}/deny`]]) {
    const r = await call(m, p, m === 'POST' ? {} : undefined, { key: fullKey });
    assert.equal(r.status, 403, `${m} ${p}`); assert.equal(r.json.error.type, 'session_required');
    assert.equal((await call(m, p, m === 'POST' ? {} : undefined)).status, 401, `${m} ${p} signed out`);
  }
  // A session without the app header is refused (CSRF guard).
  assert.equal((await call('POST', `/api/device/${id}/approve`, {}, { session: cookie, app: false })).status, 403);
  assert.equal((await linkByCode(s.json.user_code)).status, 'pending');
  assert.equal((await asOwner('POST', '/api/device/not-a-uuid/approve', {})).status, 404);
  assert.equal((await asOwner('POST', `/api/device/${crypto.randomUUID()}/deny`)).status, 404);
});

test('rate limits: starts per address, waiting links per Core, wrong device codes, wrong user codes', async () => {
  for (let i = 0; i < 10; i++) assert.equal((await start({ name: `s${i}`, client: 'cli' })).status, 201);
  const r = await start({ name: 'one too many', client: 'cli' });
  assert.equal(r.status, 429); assert.equal(r.json.error.type, 'rate_limited');
  assert.ok(r.json.error.retry_after > 0 && r.json.error.retry_after <= 900, `retry_after ${r.json.error.retry_after}`);

  device._reset();
  for (let i = 0; i < 10; i++) assert.equal((await start({ name: `t${i}`, client: 'cli' })).status, 201);
  device._reset();
  const w = await start({ name: 'twenty-first waiting', client: 'cli' });
  assert.equal(w.status, 429); assert.equal(w.json.error.type, 'rate_limited', 'at most 20 waiting links per Core');
  assert.ok(w.json.error.retry_after > 0);

  device._reset();
  for (let i = 0; i < 30; i++) assert.equal((await poll(`tkd_${crypto.randomBytes(32).toString('base64url')}`)).json.error.type, 'invalid_grant');
  const g = await poll('tkd_whatever');
  assert.equal(g.status, 429); assert.equal(g.json.error.type, 'rate_limited');

  device._reset();
  for (let i = 0; i < 5; i++) {
    const f = await asOwner('GET', '/api/device/pending?user_code=ZZZZ-ZZZZ');
    assert.equal(f.status, 200); assert.deepEqual(f.json.data, []);
  }
  const locked = await asOwner('GET', '/api/device/pending?user_code=ZZZZ-ZZZZ');
  assert.equal(locked.status, 429); assert.equal(locked.json.error.type, 'rate_limited');
  assert.equal((await asOwner('GET', '/api/device/pending')).status, 429, 'locked for 15 minutes');
});

test('a right user code resets the wrong-code count', async () => {
  const s = await start({ name: 'found', client: 'cli' });
  for (let round = 0; round < 3; round++) {
    for (let i = 0; i < 4; i++) await asOwner('GET', '/api/device/pending?user_code=ZZZZ-ZZZZ');
    const ok = await asOwner('GET', `/api/device/pending?user_code=${s.json.user_code}`);
    assert.equal(ok.status, 200); assert.equal(ok.json.data.length, 1);
  }
});

test('approved links are collected without waiting for slow_down, and old rows are swept', async () => {
  const s = await start({ name: 'quick', client: 'cli' });
  await poll(s.json.device_code);
  const id = (await linkByCode(s.json.user_code)).id;
  await asOwner('POST', `/api/device/${id}/approve`, {});
  assert.equal((await poll(s.json.device_code)).status, 200, 'the key comes on the next poll');
  await allowPoll(s.json.user_code);
  await db.query(`UPDATE device_links SET created_at = now() - interval '25 hours' WHERE id = $1`, [id]);
  const s2 = await start({ name: 'fresh', client: 'cli' });
  assert.equal(await device.sweep(), 1);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM device_links')).rows[0].n, 1);
  assert.ok(await linkByCode(s2.json.user_code));
});

test('single use under a race: two polls at once get one key', async () => {
  const s = await start({ name: 'racer', client: 'cli' });
  const id = (await linkByCode(s.json.user_code)).id;
  await asOwner('POST', `/api/device/${id}/approve`, {});
  const before = await keyCount();
  const both = await Promise.all([poll(s.json.device_code), poll(s.json.device_code), poll(s.json.device_code)]);
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 400, 400]);
  assert.equal(await keyCount(), before + 1);
});
