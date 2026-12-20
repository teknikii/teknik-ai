'use strict';
// Teknik Core backups to the places the owner picks, besides a Teknik Cloud server: a WebDAV folder (in-test WebDAV
// server: PUT/GET/PROPFIND/DELETE/MKCOL) and a file they download and restore. No target is chosen for them.
// Core runs on PGlite in memory.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
process.env.TEKNIK_DB = 'pglite'; process.env.TEKNIK_PGLITE_DIR = 'memory://'; process.env.NODE_ENV = 'test';
process.env.TEKNIK_FILES_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-files-targets-'));
process.env.TEKNIK_SECRET_KEY = crypto.randomBytes(32).toString('base64');
process.env.TEKNIK_WEBDAV_BACKUPS_KEEP = '2';

const { startWebDav } = require('./webdav-mock');
const db = require('../core/db');
const auth = require('../core/auth');
const secrets = require('../core/secrets');
const cb = require('../core/cloud-backup');
const { createServer } = require('../core/server');

const MARK = 'TARGETS-PLAINTEXT-51ab';
let dav; let core; let base; let key; let uid;
const call = async (method, p, body, { raw = false, headers = {} } = {}) => {
  const isBuf = Buffer.isBuffer(body);
  const r = await fetch(base + p, { method, headers: { authorization: `Bearer ${key}`, ...(isBuf ? {} : { 'content-type': 'application/json' }), ...headers }, body: body === undefined ? undefined : isBuf ? body : JSON.stringify(body) });
  if (raw) return { status: r.status, headers: r.headers, bytes: Buffer.from(await r.arrayBuffer()) };
  return { status: r.status, json: await r.json().catch(() => null) };
};
const memories = async () => (await db.query('SELECT text FROM memories WHERE user_id = $1 ORDER BY text', [uid])).rows.map((r) => r.text);
const chats = async () => (await db.query('SELECT title FROM conversations WHERE user_id = $1 ORDER BY title', [uid])).rows.map((r) => r.title);

test.before(async () => {
  dav = await startWebDav();
  await db.migrate();
  key = await auth.createApiKey('owner', 'test');
  uid = (await db.query("SELECT id FROM users WHERE name = 'owner'")).rows[0].id;
  await db.query('INSERT INTO memories (user_id, text) VALUES ($1, $2), ($1, $3)', [uid, `Likes teal ${MARK}`, 'Lives in Lisbon']);
  const conv = (await db.query("INSERT INTO conversations (user_id, title) VALUES ($1, 'Plan the garden') RETURNING id", [uid])).rows[0].id;
  await db.query("INSERT INTO messages (conversation_id, role, content) VALUES ($1, 'user', $2)", [conv, JSON.stringify(`What to plant? ${MARK}`)]);
  await db.query(`INSERT INTO providers (user_id, name, slug, kind, base_url, key_enc, key_last4, default_model)
    VALUES ($1, 'Mine', 'mine', 'openai', 'https://api.example.com/v1', $2, 'abcd', 'm')`, [uid, secrets.encrypt('sk-secret-abcd')]);
  core = createServer();
  await new Promise((r) => core.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${core.address().port}`;
});
test.after(async () => {
  cb.stop();
  core.closeAllConnections?.(); core.close();
  await db.pool.end();
  await dav.stop();
  fs.rmSync(process.env.TEKNIK_FILES_DIR, { recursive: true, force: true });
});

test('nothing is chosen for the owner: no default target, a link needs an address', async () => {
  const s = (await call('GET', '/api/cloud')).json;
  assert.deepEqual(s, { linked: false });
  const noUrl = await call('POST', '/api/cloud/link', { username: 'x', password: 'a long password 1', passphrase: 'garden passphrase' });
  assert.equal(noUrl.status, 400); assert.match(noUrl.json.error.message, /address/);
  const noUrlDav = await call('POST', '/api/cloud/link', { kind: 'webdav', username: dav.user, password: dav.pass, passphrase: 'garden passphrase' });
  assert.equal(noUrlDav.status, 400);
});

test('local file: plain and encrypted download, restore round trip, wrong passphrase refused, confirm required', async () => {
  const plain = await call('POST', '/api/cloud/export', {}, { raw: true });
  assert.equal(plain.status, 200);
  assert.match(plain.headers.get('content-disposition'), /attachment; filename="teknik-core-backup-[\d-]+\.json"/);
  const pj = JSON.parse(plain.bytes.toString('utf8'));
  assert.equal(pj.format, 'teknik-core-backup');
  assert.equal(pj.tables.providers[0].api_key, null, 'no provider key unless asked');

  const enc = await call('POST', '/api/cloud/export', { passphrase: 'file passphrase 1', include_secrets: true }, { raw: true });
  assert.equal(enc.status, 200);
  assert.match(enc.headers.get('content-disposition'), /\.tkbackup"/);
  assert.equal(enc.bytes.subarray(0, 4).toString(), 'TKP1');
  assert.ok(!enc.bytes.includes(MARK) && !enc.bytes.includes('sk-secret-abcd') && !enc.bytes.includes('Lisbon'), 'only ciphertext in the file');
  assert.equal((await call('POST', '/api/cloud/export', { passphrase: 'short' }, { raw: true })).status, 400);

  // Lose some data, then restore from the files.
  await db.query('DELETE FROM memories WHERE user_id = $1 AND text = $2', [uid, 'Lives in Lisbon']);
  await db.query('DELETE FROM conversations WHERE user_id = $1', [uid]);
  assert.equal((await call('POST', '/api/cloud/import?mode=merge', enc.bytes)).status, 400, 'confirm is required');
  const noPass = await call('POST', '/api/cloud/import?mode=merge&confirm=1', enc.bytes);
  assert.equal(noPass.status, 400); assert.equal(noPass.json.error.type, 'passphrase_required');
  const wrong = await call('POST', '/api/cloud/import?mode=merge&confirm=1', enc.bytes, { headers: { 'x-teknik-backup-passphrase': 'not the one 1' } });
  assert.equal(wrong.status, 400); assert.equal(wrong.json.error.type, 'wrong_passphrase');
  assert.deepEqual(await chats(), [], 'a refused restore changes nothing');
  const ok = await call('POST', '/api/cloud/import?mode=merge&confirm=1', enc.bytes, { headers: { 'x-teknik-backup-passphrase': encodeURIComponent('file passphrase 1') } });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  assert.equal(ok.json.mode, 'merge'); assert.equal(ok.json.counts.conversations, 1);
  assert.deepEqual(await chats(), ['Plan the garden']);
  assert.deepEqual(await memories(), [`Likes teal ${MARK}`, 'Lives in Lisbon']);
  const msg = (await db.query('SELECT m.content FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE c.user_id = $1', [uid])).rows;
  assert.equal(msg.length, 1); assert.match(JSON.stringify(msg[0].content), new RegExp(MARK));

  // The plain file restores too (replace: exactly the backup).
  await db.query("INSERT INTO memories (user_id, text) VALUES ($1, 'added after the backup')", [uid]);
  const rep = await call('POST', '/api/cloud/import?mode=replace&confirm=1', plain.bytes);
  assert.equal(rep.status, 200);
  assert.deepEqual(await memories(), [`Likes teal ${MARK}`, 'Lives in Lisbon']);
  assert.equal((await call('POST', '/api/cloud/import?mode=merge&confirm=1', Buffer.from('not a backup'))).status, 400);
});

test('WebDAV: link checks the folder, makes the key file; backups are encrypted, listed, restored, deleted, trimmed', async () => {
  const bad = await call('POST', '/api/cloud/link', { kind: 'webdav', url: dav.folder, username: dav.user, password: 'wrong password', passphrase: 'garden passphrase' });
  assert.equal(bad.status, 400); assert.match(bad.json.error.message, /refused the username or password/);
  const r = await call('POST', '/api/cloud/link', { kind: 'webdav', url: dav.folder, username: dav.user, password: dav.pass, passphrase: 'garden passphrase' });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.kind, 'webdav'); assert.equal(r.json.url, dav.folder.replace(/\/$/, ''));
  assert.ok(dav.dirs.has('/dav/teknik-backups/'), 'the folder was created');
  const kf = JSON.parse(dav.files.get('/dav/teknik-backups/teknik-key.json').toString());
  assert.equal(kf.format, 'teknik-backup-key'); assert.ok(kf.kdf.salt && kf.key_check);
  // The WebDAV password is stored encrypted, never shown.
  const link = await cb.getLink(uid);
  assert.notEqual(link.token_enc, dav.pass); assert.equal(secrets.decrypt(link.token_enc), dav.pass);
  assert.ok(!JSON.stringify((await call('GET', '/api/cloud')).json).includes(dav.pass));

  const up = await call('POST', '/api/cloud/backups');
  assert.equal(up.status, 201, JSON.stringify(up.json));
  assert.match(up.json.id, /^teknik-core-\d{8}T\d{6}Z-manual-[a-z0-9]{6}\.tkc$/);
  const stored = dav.files.get(`/dav/teknik-backups/${up.json.id}`);
  assert.ok(stored && stored.subarray(0, 4).toString() === 'TKC1');
  assert.ok(!stored.includes(MARK) && !stored.includes('Lisbon'));
  const list = await call('GET', '/api/cloud/backups');
  assert.equal(list.status, 200);
  assert.equal(list.json.data.length, 1); assert.equal(list.json.data[0].id, up.json.id); assert.equal(list.json.data[0].size, stored.length);

  await db.query('DELETE FROM memories WHERE user_id = $1', [uid]);
  const rest = await call('POST', `/api/cloud/backups/${encodeURIComponent(up.json.id)}/restore`, { mode: 'merge', confirm: true });
  assert.equal(rest.status, 200, JSON.stringify(rest.json));
  assert.deepEqual(await memories(), [`Likes teal ${MARK}`, 'Lives in Lisbon']);

  // A raw backup copied out of the folder also restores from a file, with the linked key.
  await db.query('DELETE FROM memories WHERE user_id = $1', [uid]);
  assert.equal((await call('POST', '/api/cloud/import?mode=merge&confirm=1', stored)).status, 200);
  assert.equal((await memories()).length, 2);

  // Daily schedule works for WebDAV too; only the newest TEKNIK_WEBDAV_BACKUPS_KEEP (2) are kept.
  await call('PATCH', '/api/cloud', { schedule: 'daily' });
  await db.query("UPDATE cloud_links SET next_run_at = now() - interval '1 minute' WHERE user_id = $1", [uid]);
  await new Promise((res) => setTimeout(res, 1100)); // file names have one-second resolution
  assert.equal(await cb.tick(), 1);
  await new Promise((res) => setTimeout(res, 1100));
  assert.equal((await call('POST', '/api/cloud/backups')).status, 201);
  const after = (await call('GET', '/api/cloud/backups')).json.data;
  assert.equal(after.length, 2, 'trimmed to the newest 2');
  assert.ok(after.some((b) => /^daily /.test(b.name)));
  assert.equal((await call('GET', '/api/cloud')).json.last_status, 'ok');

  const del = await call('DELETE', `/api/cloud/backups/${encodeURIComponent(after[0].id)}`);
  assert.equal(del.status, 200);
  assert.equal((await call('GET', '/api/cloud/backups')).json.data.length, 1);
  assert.equal((await call('DELETE', '/api/cloud/backups/..%2F..%2Fetc')).status, 404, 'only backup file names');

  // A second link to the same folder with another passphrase is refused.
  const wrongPass = await call('POST', '/api/cloud/link', { kind: 'webdav', url: dav.folder, username: dav.user, password: dav.pass, passphrase: 'another passphrase' });
  assert.equal(wrongPass.status, 400); assert.match(wrongPass.json.error.message, /does not match/);
  assert.equal((await call('DELETE', '/api/cloud/link')).status, 200);
  assert.deepEqual((await call('GET', '/api/cloud')).json, { linked: false });
});
