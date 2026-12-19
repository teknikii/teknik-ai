'use strict';
// S8 (safe-fetch special ranges), S10 (append-only audit log), S11 (file quota + cleanup).
// Own database teknik_ai_test_sec2 (wiped at start).
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const envFile = fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8');
process.env.DATABASE_URL = envFile.match(/DATABASE_URL=(.*)/)[1].replace(/\/teknik_ai$/, '/teknik_ai_test_sec2');
process.env.NODE_ENV = 'test';
process.env.TEKNIK_FILES_DIR = path.join(require('os').tmpdir(), `teknik-sec2-files-${process.pid}`);
process.env.TEKNIK_SECRET_KEY = crypto.randomBytes(32).toString('base64');
delete process.env.TEKNIK_FILE_QUOTA_MB;

const db = require('../core/db');
const auth = require('../core/auth');
const nodes = require('../core/nodes');
const tools = require('../core/tools');
const audit = require('../core/audit');
const files = require('../core/files');
const { isPrivate } = require('../core/safe-fetch');
const { createServer } = require('../core/server');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let core; let base; let full; let chatKey; let otherKey;

async function call(method, p, body, k = full, headers = {}) {
  const h = { 'content-type': 'application/json', ...headers };
  if (k) h.authorization = `Bearer ${k}`;
  const r = await fetch(base + p, { method, headers: h, body: body === undefined ? undefined : (Buffer.isBuffer(body) ? body : JSON.stringify(body)) });
  const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* raw */ }
  return { status: r.status, json, text };
}
const ownerId = async () => (await db.query(`SELECT id FROM users WHERE name = 'owner'`)).rows[0].id;
const rows = async (action) => (await db.query('SELECT * FROM audit_log WHERE action = $1 ORDER BY id', [action])).rows;

test.before(async () => {
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await db.migrate();
  tools._setSearchOk(false);
  full = await auth.createApiKey('owner', 'full');
  chatKey = await auth.createApiKey('owner', 'chat-only', ['chat']);
  otherKey = await auth.createApiKey('someone', 'theirs');
  await auth.setPassword('owner', 'correct horse battery');
  core = createServer();
  await new Promise((r) => core.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${core.address().port}`;
});
test.after(async () => { nodes.closeAll(); core.closeAllConnections?.(); core.close(); await auth.stopRevokeListener?.(); await db.pool.end(); });

// ---------- S8 ----------
test('S8: every special-purpose IPv4 range is blocked, public addresses are not', () => {
  const blocked = ['0.0.0.0', '0.255.1.2', '10.0.0.1', '100.64.0.1', '100.127.255.254', '127.0.0.1', '127.255.255.255', '169.254.169.254',
    '172.16.0.1', '172.31.255.255', '192.0.0.8', '192.0.2.10', '192.88.99.1', '192.168.0.1', '198.18.0.1', '198.19.255.255',
    '198.51.100.1', '203.0.113.200', '224.0.0.251', '239.255.255.250', '240.0.0.1', '255.255.255.255'];
  for (const ip of blocked) assert.equal(isPrivate(ip), true, ip);
  const open = ['1.1.1.1', '8.8.8.8', '100.63.255.255', '100.128.0.1', '172.15.255.255', '172.32.0.1', '192.0.1.1', '192.88.100.1',
    '198.17.255.255', '198.20.0.1', '198.51.101.1', '203.0.114.1', '223.255.255.255', '93.184.216.34'];
  for (const ip of open) assert.equal(isPrivate(ip), false, ip);
});

test('S8: IPv6 special ranges and IPv4 hidden inside IPv6 are blocked', () => {
  const blocked = ['::', '::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:10.1.2.3', '::ffff:169.254.169.254', '::127.0.0.1',
    '64:ff9b::7f00:1', '64:ff9b::169.254.169.254', '64:ff9b:1::5', '100::1', '100::ffff:1', '2001::1', '2001:1ff:ffff::1', '2001:db8::1',
    '2002:7f00:1::', '2002:c0a8:101::1', 'fc00::1', 'fdff::1', 'fe80::1', 'fe80::1%eth0', 'febf::1', 'fec0::1', 'ff02::1', 'ff0e::1', '[::1]'];
  for (const ip of blocked) assert.equal(isPrivate(ip), true, ip);
  const open = ['2606:4700:4700::1111', '2a00:1450:4001::200e', '::ffff:8.8.8.8', '64:ff9b::808:808', '2001:200::1', '2002:808:808::1'];
  for (const ip of open) assert.equal(isPrivate(ip), false, ip);
  assert.equal(isPrivate('example.com'), true, 'non-IP input is never treated as safe');
});

test('S8: decimal, octal and hex IPv4 tricks in URLs are refused before any connection', async () => {
  for (const url of ['http://2130706433/', 'http://0x7f.1/', 'http://0177.0.0.1/', 'http://0x7f000001/', 'http://127.1/', 'http://017700000001/',
    'http://3232235777/', 'http://[::ffff:127.0.0.1]/', 'http://[64:ff9b::a9fe:a9fe]/latest/meta-data/', 'http://[::]/', 'http://0/']) {
    const r = await tools.run('fetch_url', { url }, { userId: 1 });
    assert.equal(r.ok, false, url);
    assert.match(r.result, /blocked|private|refused|ENOTFOUND|invalid/i, `${url}: ${r.result}`);
  }
});

// ---------- S10 ----------
test('S10: logins, failures, keys and settings are recorded, with no secrets', async () => {
  const h = { 'x-forwarded-for': '198.51.100.23', 'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) Chrome/140.0 Safari/537.36' };
  assert.equal((await call('POST', '/api/auth/login', { password: 'nope' }, null, h)).status, 401);
  assert.equal((await call('POST', '/api/auth/login', { password: 'correct horse battery' }, null, h)).status, 200);
  const k = await call('POST', '/api/keys', { name: 'laptop', scopes: ['chat'] });
  assert.equal(k.status, 201);
  assert.equal((await call('DELETE', `/api/keys/${k.json.id}`)).status, 200);
  await call('PATCH', '/api/settings', { instructions: 'be brief' });
  await call('POST', '/api/providers', { name: 'Mock', kind: 'openai', base_url: 'http://127.0.0.1:9/v1', api_key: 'sk-supersecret-123' });
  await sleep(150);
  const fail = await rows('auth.login_failed');
  assert.equal(fail.length, 1); assert.equal(fail[0].user_id, null); assert.equal(fail[0].ip, '198.51.100.23'); assert.equal(fail[0].actor, 'anonymous');
  const ok = await rows('auth.login');
  assert.equal(ok.length, 1); assert.equal(Number(ok[0].user_id), await ownerId()); assert.equal(ok[0].details.method, 'password'); assert.match(ok[0].user_agent, /Chrome/);
  const created = await rows('key.create');
  assert.equal(created[0].target, `key:${k.json.id}`); assert.deepEqual(created[0].details.scopes, ['chat']); assert.match(created[0].actor, /^key:\d+$/);
  assert.equal((await rows('key.revoke')).length, 1);
  assert.deepEqual((await rows('settings.update'))[0].details.fields, ['instructions']);
  assert.equal((await rows('provider.add')).length, 1);
  const everything = JSON.stringify((await db.query('SELECT details, target, actor FROM audit_log')).rows);
  for (const secret of ['correct horse battery', 'nope', 'sk-supersecret-123', k.json.key, full]) assert.ok(!everything.includes(secret), `leaked ${secret.slice(0, 6)}`);
});

test('S10: clean() drops credential-looking fields at any depth', () => {
  const c = audit.clean({ name: 'x', password: 'p', api_key: 'k', key: 'k2', nested: { token: 't', headers: { a: 1 }, env: { X: 1 }, ok: 1 }, recovery_codes: ['a'], key_id: 7, scopes: ['chat'] });
  assert.deepEqual(c, { name: 'x', nested: { ok: 1 }, key_id: 7, scopes: ['chat'] });
});

test('S10: the log is append-only and keeps 180 days', async () => {
  await assert.rejects(db.query(`UPDATE audit_log SET action = 'x'`), /append-only/);
  await assert.rejects(db.query(`DELETE FROM audit_log`), /kept for 180 days/);
  await db.query(`INSERT INTO audit_log (user_id, actor, action, at) VALUES ($1, 'system', 'test.old', now() - interval '200 days')`, [await ownerId()]);
  await db.query(`INSERT INTO audit_log (user_id, actor, action, at) VALUES ($1, 'system', 'test.young', now() - interval '179 days')`, [await ownerId()]);
  assert.equal(await audit.prune(), 1);
  assert.equal((await rows('test.old')).length, 0);
  assert.equal((await rows('test.young')).length, 1);
  assert.equal(await audit.prune(30), 0, 'a shorter retention is never applied');
});

test('S10: the API lists your events with filters, admin scope only, other users see nothing of yours', async () => {
  const all = await call('GET', '/api/audit');
  assert.equal(all.status, 200);
  assert.ok(all.json.data.some((r) => r.action === 'auth.login_failed'), 'owner also sees failed sign-ins');
  const keys = await call('GET', '/api/audit?action=key');
  assert.ok(keys.json.data.length >= 2 && keys.json.data.every((r) => r.action.startsWith('key.')));
  const page = await call('GET', '/api/audit?limit=2');
  assert.equal(page.json.data.length, 2);
  const next = await call('GET', `/api/audit?limit=2&before=${page.json.next_before}`);
  assert.ok(next.json.data[0].id < page.json.data[1].id);
  assert.equal((await call('GET', '/api/audit', undefined, chatKey)).status, 403);
  const theirs = await call('GET', '/api/audit', undefined, otherKey);
  assert.equal(theirs.status, 200); assert.equal(theirs.json.data.length, 0);
});

test('S10: hiring and removing crew, and MCP add/remove are recorded', async () => {
  const m = await call('POST', '/api/crew/members', { name: 'Ava', template: 'researcher' });
  assert.equal(m.status, 201, m.text);
  await call('DELETE', `/api/crew/members/${m.json.id}`);
  const s = await call('POST', '/api/mcp/servers', { name: 'gone', transport: 'http', url: 'https://mcp.invalid/mcp', headers: { Authorization: 'Bearer abc' } });
  assert.ok([201, 400].includes(s.status), s.text);
  if (s.status === 201) await call('DELETE', `/api/mcp/servers/${s.json.id}`);
  await sleep(150);
  assert.equal((await rows('crew.hire'))[0].details.name, 'Ava');
  assert.equal((await rows('crew.fire')).length, 1);
  if (s.status === 201) {
    assert.equal((await rows('mcp.add')).length, 1); assert.equal((await rows('mcp.remove')).length, 1);
    assert.ok(!JSON.stringify(await rows('mcp.add')).includes('Bearer abc'));
  }
});

// ---------- S11 ----------
test('S11: uploads stop at the quota with a clear 413, usage is reported', async () => {
  const set = await call('PUT', '/api/admin/users/owner/quota', { quota_mb: 1 });
  assert.equal(set.status, 200); assert.equal(set.json.quota_mb, 1);
  assert.equal((await call('PUT', '/api/admin/users/owner/quota', { quota_mb: 5 }, otherKey)).status, 403, 'only the owner sets quotas');
  const blob = Buffer.alloc(700 * 1024, 1);
  assert.equal((await call('POST', '/api/files?name=a.bin', blob, full, { 'content-type': 'application/octet-stream' })).status, 201);
  const over = await call('POST', '/api/files?name=b.bin', blob, full, { 'content-type': 'application/octet-stream' });
  assert.equal(over.status, 413);
  assert.match(over.json.error.message, /Storage full: you are using 0\.7 MB of 1\.0 MB/);
  const u = await call('GET', '/api/storage');
  assert.equal(u.json.files, 1); assert.equal(u.json.used, 700 * 1024); assert.equal(u.json.quota, 1048576); assert.equal(u.json.custom, true);
  assert.equal((await call('GET', '/api/storage', undefined, chatKey)).status, 403, 'needs the files scope');
  // back to the default (2048 MB, or TEKNIK_FILE_QUOTA_MB)
  assert.equal((await call('PUT', '/api/admin/users/owner/quota', { quota_mb: null })).json.quota_mb, 2048);
  process.env.TEKNIK_FILE_QUOTA_MB = '3';
  assert.equal((await files.usage(await ownerId())).quota_mb, 3);
  delete process.env.TEKNIK_FILE_QUOTA_MB;
  assert.ok((await rows('files.quota')).length >= 2);
});

test('S11: cleanup finds only old, unreferenced files; dry run first, then delete, logged', async () => {
  const uid = await ownerId();
  const up = async (n) => (await call('POST', `/api/files?name=${n}`, Buffer.from(n), full, { 'content-type': 'text/plain' })).json;
  const used = await up('used.txt'); const inProject = await up('project.txt'); const orphan = await up('orphan.txt'); const fresh = await up('fresh.txt');
  const conv = await call('POST', '/api/conversations', {});
  await db.query(`INSERT INTO messages (conversation_id, role, content) VALUES ($1, 'user', $2)`,
    [conv.json.id, JSON.stringify([{ type: 'image_url', image_url: { url: `/api/files/${used.id}` } }])]);
  const proj = await call('POST', '/api/projects', { name: 'P' });
  await db.query('INSERT INTO project_files (project_id, file_id) VALUES ($1, $2)', [proj.json.id, inProject.id]);
  await db.query(`UPDATE files SET created_at = now() - interval '40 days' WHERE id = ANY($1::uuid[])`, [[used.id, inProject.id, orphan.id]]);
  const a = await db.query(`SELECT id FROM files WHERE user_id = $1 AND name = 'a.bin'`, [uid]);
  await db.query(`UPDATE files SET created_at = now() - interval '40 days' WHERE id = $1`, [a.rows[0].id]);

  const dry = await call('GET', '/api/storage/cleanup');
  assert.equal(dry.status, 200); assert.equal(dry.json.dry_run, true);
  const ids = dry.json.files.map((f) => f.id).sort();
  assert.deepEqual(ids, [orphan.id, a.rows[0].id].sort(), 'only old files with no message or project reference');
  assert.ok(!ids.includes(fresh.id) && !ids.includes(used.id) && !ids.includes(inProject.id));
  assert.equal((await call('POST', '/api/storage/cleanup', { ids })).status, 400, 'needs confirm:true');
  // a file that became referenced after the dry run is skipped
  await db.query(`INSERT INTO messages (conversation_id, role, content) VALUES ($1, 'assistant', $2)`, [conv.json.id, JSON.stringify(`see /api/files/${a.rows[0].id}`)]);
  const del = await call('POST', '/api/storage/cleanup', { ids, confirm: true });
  assert.deepEqual([del.json.removed, del.json.skipped], [1, 1]);
  assert.equal(fs.existsSync(files.filePath(orphan.id)), false);
  assert.equal((await call('GET', `/api/files/${orphan.id}`)).status, 404);
  assert.equal((await call('GET', `/api/files/${a.rows[0].id}`)).status, 200);
  await sleep(100);
  const logged = await rows('files.cleanup');
  assert.equal(logged.length, 1); assert.equal(logged[0].details.count, 1);
});
