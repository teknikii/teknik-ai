'use strict';
// Teknik Cloud server (cloud/server.js) against a real Postgres test database (teknik_cloud_test):
// sign-up proof of work, rate limits, E2E (server never sees plaintext), sync conflicts, quotas, the global cap,
// backups with retention, devices, account deletion, the idle-account CLI, and two devices syncing.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { startCloud } = require('./cloud-helpers');

let C; let cloud;
const MARK = 'PLAINTEXT-MARKER-7f3a';

async function raw(base, method, p, { token, body, headers = {} } = {}) {
  const h = { ...headers };
  if (token) h.authorization = `Bearer ${token}`;
  let b = body;
  if (body !== undefined && !(body instanceof Uint8Array) && !Buffer.isBuffer(body)) { h['content-type'] = 'application/json'; b = JSON.stringify(body); }
  const r = await fetch(base + p, { method, headers: h, body: b });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: r.status, json, text };
}
let userN = 0;
const uname = (p = 'user') => `${p}${process.pid % 1000}x${++userN}`;
async function signup(base, username = uname(), password = 'a long password 1') {
  // Each test account signs up from its own "address" so the per-address signup limit is not hit.
  const ip = `192.0.2.${(userN % 250) + 1}`;
  const c = new C.CloudClient(base, { device: 'test device', fetch: (u, o) => fetch(u, { ...o, headers: { ...o.headers, 'x-forwarded-for': ip } }) });
  const r = await c.signup(username, password);
  return { client: c, token: r.token, username, password, account: r.account };
}

test.before(async () => {
  C = await import(path.join(__dirname, '..', 'packages/cloud-client/index.js'));
  cloud = await startCloud({ quotaBytes: 2 * 1024 * 1024, maxUploadBytes: 1024 * 1024, backupsKeep: 3 });
});
test.after(async () => { if (cloud) await cloud.stop(); });

test('GET / is a built-in neutral page (no redirect to any other site); CLOUD_HOME_URL redirects', async () => {
  const r = await fetch(cloud.url + '/', { redirect: 'manual' });
  assert.equal(r.status, 200);
  const html = await r.text();
  assert.match(html, /Teknik Cloud server/);
  assert.ok(html.includes(cloud.url.replace('http://', 'http://')), 'shows this server\'s own address, worked out from the request');
  assert.doesNotMatch(html, /teknik\.sh/);
  // Behind a trusted local proxy the forwarded proto/host win.
  const p = await (await fetch(cloud.url + '/', { headers: { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'sync.example.org' } })).text();
  assert.match(p, /https:\/\/sync\.example\.org/);
  const other = await startCloud({ homeUrl: 'https://example.org/about-our-cloud' }, { reset: false });
  try {
    const red = await fetch(other.url + '/', { redirect: 'manual' });
    assert.equal(red.status, 302);
    assert.equal(red.headers.get('location'), 'https://example.org/about-our-cloud');
  } finally { await other.stop(); }
});

test('info is public and tells the limits', async () => {
  const r = await raw(cloud.url, 'GET', '/v1/info');
  assert.equal(r.status, 200);
  assert.equal(r.json.end_to_end_encrypted, true);
  assert.equal(r.json.signups_open, true);
  assert.equal(r.json.limits.quota_bytes, 2 * 1024 * 1024);
  assert.equal(r.json.kdf.iterations >= 600000, true);
  assert.equal((await raw(cloud.url, 'GET', '/v1/account')).status, 401);
});

test('the phone link relay: on by default, needs no account, serves the /link page; CLOUD_RELAY=off turns it off', async () => {
  const info = await raw(cloud.url, 'GET', '/v1/relay');
  assert.equal(info.status, 200);
  assert.equal(info.json.relay, true);
  const token = crypto.randomBytes(32).toString('base64url');
  const id = crypto.createHash('sha256').update(token).digest('base64url').slice(0, 32);
  // Nobody listening: the phone is told the computer is offline; a wrong token cannot listen.
  assert.equal((await raw(cloud.url, 'POST', `/v1/relay/${id}/up`, { body: { ch: 'c'.repeat(24), m: 'x' } })).status, 503);
  const wrong = await fetch(`${cloud.url}/v1/relay/${id}/listen`, { headers: { authorization: 'Bearer nope' } });
  assert.equal(wrong.status, 401); await wrong.body?.cancel();
  const page = await fetch(`${cloud.url}/link`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy') || '', /default-src/);
  assert.match(await page.text(), /Open in Teknik/);
  const off = await startCloud({ relay: false }, { reset: false });
  try {
    assert.equal((await raw(off.url, 'GET', '/v1/relay')).status, 404);
    assert.equal((await fetch(`${off.url}/link`)).status, 404);
  } finally { await off.stop(); }
});

test('sign-up needs a valid, unused proof of work', async () => {
  const none = await raw(cloud.url, 'POST', '/v1/signup', { body: { username: uname(), password: 'a long password 1' } });
  assert.equal(none.status, 400); assert.equal(none.json.error.type, 'pow_required');
  const ch = (await raw(cloud.url, 'POST', '/v1/signup/challenge', { body: {} })).json;
  assert.equal(ch.difficulty, 8);
  // A wrong solution (find one that does NOT meet the difficulty).
  let bad = 0; for (;; bad++) { const h = crypto.createHash('sha256').update(`${ch.challenge}:${bad}`).digest(); if (C.leadingZeroBits(h) < 8) break; }
  const w = await raw(cloud.url, 'POST', '/v1/signup', { body: { username: uname(), password: 'a long password 1', challenge: ch.challenge, solution: String(bad) } });
  assert.equal(w.status, 400); assert.match(w.json.error.message, /wrong/);
  // A forged challenge (signature does not match).
  const forged = ch.challenge.replace(/\.8\./, '.1.');
  const f = await raw(cloud.url, 'POST', '/v1/signup', { body: { username: uname(), password: 'a long password 1', challenge: forged, solution: '0' } });
  assert.equal(f.status, 400);
  const sol = await C.solvePow(ch.challenge, ch.difficulty);
  const name = uname();
  const ok = await raw(cloud.url, 'POST', '/v1/signup', { body: { username: name, password: 'a long password 1', challenge: ch.challenge, solution: sol } });
  assert.equal(ok.status, 201); assert.match(ok.json.token, /^tc_/);
  assert.equal(ok.json.account.key_check, null);
  const reuse = await raw(cloud.url, 'POST', '/v1/signup', { body: { username: uname(), password: 'a long password 1', challenge: ch.challenge, solution: sol } });
  assert.equal(reuse.status, 400); assert.match(reuse.json.error.message, /already used/);
  // Taken username, weak password.
  await assert.rejects(new C.CloudClient(cloud.url).signup(name, 'a long password 1'), (e) => e.status === 409);
  await assert.rejects(new C.CloudClient(cloud.url).signup(uname(), 'short'), (e) => e.status === 400);
});

test('login: wrong password 401, then 429 after 10 failures from one address', async () => {
  const u = await signup(cloud.url);
  const ok = await new C.CloudClient(cloud.url).login(u.username, u.password);
  assert.match(ok.token, /^tc_/);
  // Failures from a "different client" behind the local proxy, so other tests from 127.0.0.1 are not blocked.
  const hdr = { 'x-forwarded-for': '203.0.113.9' };
  for (let i = 0; i < 10; i++) {
    const r = await raw(cloud.url, 'POST', '/v1/login', { body: { username: u.username, password: 'nope nope nope' }, headers: hdr });
    assert.equal(r.status, 401);
  }
  const r = await raw(cloud.url, 'POST', '/v1/login', { body: { username: u.username, password: u.password }, headers: { 'x-forwarded-for': '203.0.113.9' } });
  assert.equal(r.status, 429);
});

test('signup rate limit per address', async () => {
  const hdr = { 'x-forwarded-for': '198.51.100.7' };
  let last;
  for (let i = 0; i < 6; i++) {
    const ch = (await raw(cloud.url, 'POST', '/v1/signup/challenge', { body: {}, headers: hdr })).json;
    const sol = await C.solvePow(ch.challenge, ch.difficulty);
    last = await raw(cloud.url, 'POST', '/v1/signup', { body: { username: uname('rl'), password: 'a long password 1', challenge: ch.challenge, solution: sol }, headers: hdr });
    if (i < 5) assert.equal(last.status, 201, `signup ${i}`);
  }
  assert.equal(last.status, 429);
});

test('X-Forwarded-For is trusted only from a local proxy', () => {
  const { clientIp } = require('../cloud/server');
  const req = (addr, h) => ({ socket: { remoteAddress: addr }, headers: h });
  assert.equal(clientIp(req('127.0.0.1', { 'x-forwarded-for': 'spoofed, 192.0.2.4' })), '192.0.2.4');
  assert.equal(clientIp(req('::ffff:127.0.0.1', { 'x-real-ip': '192.0.2.5' })), '192.0.2.5');
  assert.equal(clientIp(req('203.0.113.1', { 'x-forwarded-for': '1.2.3.4' })), '203.0.113.1');
});

test('E2E: the server stores only ciphertext; a second device with the passphrase reads it; a wrong one is refused', async () => {
  const u = await signup(cloud.url);
  const key = await C.unlock(u.client, u.account, 'my sync passphrase');
  const acct = await u.client.account();
  assert.ok(acct.key_check);
  const ct = await C.encryptItem(key, 'conversations', 'c1', { data: { title: MARK }, updated_at: new Date().toISOString() });
  const put = await u.client.putItems([{ collection: 'conversations', id: 'c1', base_rev: 0, ciphertext: ct }]);
  assert.equal(put.status, 200); assert.equal(put.body.results[0].rev, 1);
  // Nothing in the database holds the plaintext or the passphrase.
  for (const t of ['items', 'accounts', 'sessions']) {
    const dump = JSON.stringify((await cloud.pool.query(`SELECT * FROM ${t}`)).rows);
    assert.ok(!dump.includes(MARK), `${t} contains plaintext`);
    assert.ok(!dump.includes('my sync passphrase'), `${t} contains the passphrase`);
  }
  // Second device.
  const d2 = await C.connect({ url: cloud.url, username: u.username, password: u.password, passphrase: 'my sync passphrase', device: 'phone' });
  const ch = await d2.client.changes(0);
  assert.equal(ch.items.length, 1);
  assert.equal((await C.decryptItem(d2.key, 'conversations', 'c1', ch.items[0].ciphertext)).data.title, MARK);
  await assert.rejects(C.connect({ url: cloud.url, username: u.username, password: u.password, passphrase: 'not it' }), /does not match/);
  // The key check cannot be silently replaced.
  await assert.rejects(u.client.setKeyCheck(await C.makeKeyCheck(key)), (e) => e.status === 409);
});

test('sync: stale base_rev gets 409 with the current item; tombstones; changes cursor and paging', async () => {
  const u = await signup(cloud.url);
  const key = await C.unlock(u.client, u.account, 'pp');
  const ct = (v) => C.encryptItem(key, 'notes', 'n1', { data: { v }, updated_at: new Date().toISOString() });
  assert.equal((await u.client.putItems([{ collection: 'notes', id: 'n1', base_rev: 0, ciphertext: await ct(1) }])).status, 200);
  assert.equal((await u.client.putItems([{ collection: 'notes', id: 'n1', base_rev: 1, ciphertext: await ct(2) }])).status, 200);
  const stale = await u.client.putItems([{ collection: 'notes', id: 'n1', base_rev: 1, ciphertext: await ct(3) }, { collection: 'notes', id: 'n2', base_rev: 0, ciphertext: await C.encryptItem(key, 'notes', 'n2', { data: 1 }) }]);
  assert.equal(stale.status, 409);
  assert.equal(stale.body.conflicts.length, 1);
  assert.equal(stale.body.conflicts[0].current.rev, 2);
  assert.equal((await C.decryptItem(key, 'notes', 'n1', stale.body.conflicts[0].current.ciphertext)).data.v, 2);
  assert.equal(stale.body.results.length, 1, 'the non-conflicting item still applied');
  // New item with base_rev > 0 is also a conflict (current null).
  const ghost = await u.client.putItems([{ collection: 'notes', id: 'ghost', base_rev: 4, ciphertext: await C.encryptItem(key, 'notes', 'ghost', {}) }]);
  assert.equal(ghost.status, 409); assert.equal(ghost.body.conflicts[0].current, null);
  // Delete = tombstone.
  const tomb = await C.encryptItem(key, 'notes', 'n2', { deleted: true, updated_at: new Date().toISOString() });
  await u.client.putItems([{ collection: 'notes', id: 'n2', base_rev: 1, deleted: true, ciphertext: tomb }]);
  const all = await u.client.changes(0);
  const n2 = all.items.find((x) => x.id === 'n2');
  assert.equal(n2.deleted, true);
  const first = await u.client.req('GET', '/v1/changes?since=0&limit=1');
  assert.equal(first.items.length, 1); assert.equal(first.more, true);
  const next = await u.client.changes(first.cursor);
  assert.ok(next.items.every((x) => x.seq > first.cursor));
  assert.deepEqual((await u.client.changes(all.cursor)).items, []);
  // Bad input.
  await assert.rejects(u.client.putItems([{ collection: 'Bad Name', id: 'x', ciphertext: 'AA==' }]), (e) => e.status === 400);
  await assert.rejects(u.client.putItems([{ collection: 'notes', id: 'x', ciphertext: 'not base64!' }]), (e) => e.status === 400);
  // Other accounts never see these items.
  const other = await signup(cloud.url);
  assert.deepEqual((await other.client.changes(0)).items, []);
});

test('quota: an account past its space gets 507 for items and backups; usage endpoint', async () => {
  const u = await signup(cloud.url);
  const big = Buffer.alloc(700 * 1024, 7).toString('base64'); // ~933 KB of base64
  assert.equal((await u.client.putItems([{ collection: 'blob', id: 'a', base_rev: 0, ciphertext: big }])).status, 200);
  assert.equal((await u.client.putItems([{ collection: 'blob', id: 'b', base_rev: 0, ciphertext: big }])).status, 200);
  const usage = await u.client.usage();
  assert.equal(usage.quota, 2 * 1024 * 1024);
  assert.equal(usage.items, 2);
  assert.ok(usage.used >= 2 * big.length);
  await assert.rejects(u.client.putItems([{ collection: 'blob', id: 'c', base_rev: 0, ciphertext: big }]), (e) => e.status === 507 && e.type === 'quota_exceeded');
  await assert.rejects(u.client.uploadBackup(new Uint8Array(400 * 1024)), (e) => e.status === 507 && e.type === 'quota_exceeded');
  // Over the single-upload limit -> 413.
  const u2 = await signup(cloud.url);
  await assert.rejects(u2.client.uploadBackup(new Uint8Array(1024 * 1024 + 10)), (e) => e.status === 413);
  // Deleting (tombstone with a small payload) frees space again.
  await u.client.putItems([{ collection: 'blob', id: 'a', base_rev: 1, deleted: true, ciphertext: 'AAAA' }]);
  assert.equal((await u.client.putItems([{ collection: 'blob', id: 'c', base_rev: 0, ciphertext: big }])).status, 200);
});

test('backups: upload, list, download byte-identical, keep only the newest N, delete', async () => {
  const u = await signup(cloud.url);
  const blobs = [];
  for (let i = 0; i < 5; i++) {
    const b = new Uint8Array(crypto.randomBytes(1000 + i));
    blobs.push(b);
    const r = await u.client.uploadBackup(b, { name: `b${i}` });
    assert.equal(r.size, b.length);
    await new Promise((res) => setTimeout(res, 5));
  }
  const list = (await u.client.listBackups()).data;
  assert.deepEqual(list.map((x) => x.name), ['b4', 'b3', 'b2']);
  const accountId = (await cloud.pool.query('SELECT id FROM accounts WHERE username = $1', [u.username])).rows[0].id;
  const dir = path.join(cloud.dataDir, 'backups', String(accountId));
  assert.equal(fs.readdirSync(dir).length, 3, 'old backup files are removed from disk');
  const got = await u.client.downloadBackup(list[0].id);
  assert.deepEqual(Buffer.from(got), Buffer.from(blobs[4]));
  const usage1 = await u.client.usage();
  assert.equal(usage1.backups_bytes, blobs[2].length + blobs[3].length + blobs[4].length);
  await u.client.deleteBackup(list[0].id);
  assert.equal((await u.client.listBackups()).data.length, 2);
  assert.equal((await u.client.usage()).backups_bytes, blobs[2].length + blobs[3].length);
  await assert.rejects(u.client.downloadBackup(list[0].id), (e) => e.status === 404);
  // Someone else cannot read it.
  const other = await signup(cloud.url);
  await assert.rejects(other.client.downloadBackup(list[1].id), (e) => e.status === 404);
});

test('devices: list and revoke; a revoked token stops working; password change signs out other devices', async () => {
  const u = await signup(cloud.url);
  const d2 = new C.CloudClient(cloud.url, { device: 'laptop' });
  await d2.login(u.username, u.password);
  const list = (await u.client.devices()).data;
  assert.equal(list.length, 2);
  assert.equal(list.filter((d) => d.current).length, 1);
  const laptop = list.find((d) => d.name === 'laptop');
  await u.client.revokeDevice(laptop.id);
  await assert.rejects(d2.account(), (e) => e.status === 401);
  const d3 = new C.CloudClient(cloud.url); await d3.login(u.username, u.password);
  await u.client.changePassword(u.password, 'another long password');
  await assert.rejects(d3.account(), (e) => e.status === 401);
  assert.ok(await u.client.account());
  await u.client.logout();
  await assert.rejects(new C.CloudClient(cloud.url, { token: u.token }).account(), (e) => e.status === 401);
});

test('delete account removes rows and backup files; replace key check wipes data', async () => {
  const u = await signup(cloud.url);
  const key = await C.unlock(u.client, u.account, 'pp');
  await u.client.uploadBackup(new Uint8Array([1, 2, 3]));
  await u.client.putItems([{ collection: 'x', id: 'y', base_rev: 0, ciphertext: await C.encryptItem(key, 'x', 'y', 1) }]);
  // Start over with a new passphrase.
  const k2 = await C.deriveKey('new pp', u.account.kdf);
  await u.client.setKeyCheck(await C.makeKeyCheck(k2), { replace: true });
  assert.deepEqual((await u.client.changes(0)).items, []);
  assert.deepEqual((await u.client.listBackups()).data, []);
  assert.equal((await u.client.usage()).used, 0);
  await u.client.uploadBackup(new Uint8Array([1, 2, 3]));
  const id = (await cloud.pool.query('SELECT id FROM accounts WHERE username = $1', [u.username])).rows[0].id;
  await assert.rejects(u.client.deleteAccount('wrong password'), (e) => e.status === 401);
  await u.client.deleteAccount(u.password);
  assert.equal((await cloud.pool.query('SELECT COUNT(*)::int AS n FROM accounts WHERE id = $1', [id])).rows[0].n, 0);
  assert.equal((await cloud.pool.query('SELECT COUNT(*)::int AS n FROM backups WHERE account_id = $1', [id])).rows[0].n, 0);
  assert.equal(fs.existsSync(path.join(cloud.dataDir, 'backups', String(id))), false);
});

test('two devices sync conversations, memories and settings; edits on both sides resolve by last writer', async () => {
  const u = await signup(cloud.url);
  const keyA = await C.unlock(u.client, u.account, 'shared pp');
  const devB = await C.connect({ url: cloud.url, username: u.username, password: u.password, passphrase: 'shared pp' });
  // In-memory "devices": {collection/id: {data, updated_at}}
  const mk = (init = {}) => {
    const m = new Map(Object.entries(init));
    return { m, adapter: {
      async list() { return [...m].map(([k, v]) => { const i = k.indexOf('/'); return { collection: k.slice(0, i), id: k.slice(i + 1), data: v.data, updated_at: v.updated_at }; }); },
      async apply(c, id, data) { if (data === null) m.delete(`${c}/${id}`); else m.set(`${c}/${id}`, { data, updated_at: new Date().toISOString() }); },
    } };
  };
  const A = mk({ 'conversations/c1': { data: { title: 'from A', messages: ['hi'] }, updated_at: '2026-12-20T10:00:00Z' }, 'settings/app': { data: { instructions: 'be brief' } } });
  const B = mk({ 'conversations/c2': { data: { title: 'from B' }, updated_at: '2026-12-20T10:01:00Z' } });
  let sA = {}; let sB = {};
  sA = (await C.sync({ client: u.client, key: keyA, adapter: A.adapter, state: sA })).state;
  sB = (await C.sync({ client: devB.client, key: devB.key, adapter: B.adapter, state: sB })).state;
  sA = (await C.sync({ client: u.client, key: keyA, adapter: A.adapter, state: sA })).state;
  assert.deepEqual([...A.m.keys()].sort(), ['conversations/c1', 'conversations/c2', 'settings/app']);
  assert.deepEqual([...B.m.keys()].sort(), ['conversations/c1', 'conversations/c2', 'settings/app']);
  assert.equal(B.m.get('settings/app').data.instructions, 'be brief');
  // Both edit c1: B's edit is newer and wins on both.
  A.m.set('conversations/c1', { data: { title: 'A edit' }, updated_at: '2026-12-20T11:00:00Z' });
  B.m.set('conversations/c1', { data: { title: 'B edit' }, updated_at: '2026-12-20T12:00:00Z' });
  sA = (await C.sync({ client: u.client, key: keyA, adapter: A.adapter, state: sA })).state;
  const rB = await C.sync({ client: devB.client, key: devB.key, adapter: B.adapter, state: sB }); sB = rB.state;
  assert.equal(rB.stats.conflicts >= 1, true);
  sA = (await C.sync({ client: u.client, key: keyA, adapter: A.adapter, state: sA })).state;
  assert.equal(A.m.get('conversations/c1').data.title, 'B edit');
  assert.equal(B.m.get('conversations/c1').data.title, 'B edit');
  // An older edit loses even when it syncs last.
  B.m.set('conversations/c2', { data: { title: 'B newest' }, updated_at: '2026-12-20T15:00:00Z' });
  sB = (await C.sync({ client: devB.client, key: devB.key, adapter: B.adapter, state: sB })).state;
  A.m.set('conversations/c2', { data: { title: 'A stale' }, updated_at: '2026-12-20T14:00:00Z' });
  sA = (await C.sync({ client: u.client, key: keyA, adapter: A.adapter, state: sA })).state;
  assert.equal(A.m.get('conversations/c2').data.title, 'B newest');
  // Delete on A reaches B.
  A.m.delete('conversations/c1');
  sA = (await C.sync({ client: u.client, key: keyA, adapter: A.adapter, state: sA })).state;
  const rDel = await C.sync({ client: devB.client, key: devB.key, adapter: B.adapter, state: sB }); sB = rDel.state;
  assert.equal(B.m.has('conversations/c1'), false);
  assert.equal(rDel.stats.deleted_here, 1);
  // A quiet sync changes nothing.
  const quiet = await C.sync({ client: u.client, key: keyA, adapter: A.adapter, state: sA });
  assert.deepEqual(quiet.stats, { pulled: 0, pushed: 0, deleted_here: 0, deleted_there: 0, conflicts: 0 });
});

test('idle-account CLI warns, then deletes after the grace period', async () => {
  const { run } = require('../cloud/cli');
  const u = await signup(cloud.url);
  await u.client.uploadBackup(new Uint8Array([9]));
  const id = (await cloud.pool.query('SELECT id FROM accounts WHERE username = $1', [u.username])).rows[0].id;
  await cloud.pool.query("UPDATE accounts SET last_active_at = now() - interval '400 days' WHERE id = $1", [id]);
  const log = () => {};
  const dry = await run(['idle', '--dry-run'], { cfg: cloud.cfg, pool: cloud.pool, log });
  assert.ok(dry.warned.includes(u.username));
  assert.equal((await cloud.pool.query('SELECT idle_warned_at FROM accounts WHERE id = $1', [id])).rows[0].idle_warned_at, null);
  const warn = await run(['idle'], { cfg: cloud.cfg, pool: cloud.pool, log });
  assert.ok(warn.warned.includes(u.username)); assert.ok(!warn.deleted.includes(u.username));
  // The warning shows in the account view ... but any signed-in use clears it, so read it straight from the db.
  await cloud.pool.query("UPDATE accounts SET idle_warned_at = now() - interval '20 days', last_active_at = now() - interval '400 days' WHERE id = $1", [id]);
  const del = await run(['idle'], { cfg: cloud.cfg, pool: cloud.pool, log });
  assert.ok(del.deleted.includes(u.username));
  assert.equal(fs.existsSync(path.join(cloud.dataDir, 'backups', String(id))), false);
  await assert.rejects(u.client.account(), (e) => e.status === 401);
});

test('global cap: when the server is full, signups close and uploads get 507 (existing data still readable)', async () => {
  const u = await signup(cloud.url);
  await u.client.uploadBackup(new Uint8Array(1000));
  const used = Number((await cloud.pool.query('SELECT SUM(items_bytes + backups_bytes)::bigint AS n FROM accounts')).rows[0].n);
  const full = await startCloud({ globalCapBytes: used + 500, quotaBytes: 10 * 1024 * 1024 }, { reset: false });
  try {
    const c = new C.CloudClient(full.url, { token: u.token });
    // Below the cap a small upload still fits; one that would cross it does not.
    await assert.rejects(c.uploadBackup(new Uint8Array(800)), (e) => e.status === 507 && e.type === 'cloud_full');
    await c.uploadBackup(new Uint8Array(500)); // exactly fills the server
    const info = await raw(full.url, 'GET', '/v1/info');
    assert.equal(info.json.signups_open, false);
    const ch = await raw(full.url, 'POST', '/v1/signup/challenge', { body: {} });
    assert.equal(ch.status, 507);
    await assert.rejects(new C.CloudClient(full.url).signup(uname(), 'a long password 1'), (e) => e.status === 507);
    await assert.rejects(c.putItems([{ collection: 'x', id: 'y', base_rev: 0, ciphertext: 'AAAA' }]), (e) => e.status === 507);
    assert.equal((await c.listBackups()).data.length, 2, 'reads still work');
    assert.equal((await c.usage()).server.full, true);
  } finally { await full.stop(); }
});
