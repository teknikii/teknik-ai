'use strict';
// Teknik Core -> Teknik Cloud backups (Settings > Backups): link an account, back up (encrypted before it leaves
// Core), restore with replace and merge, provider keys only when opted in, files only when opted in, the daily
// schedule, and a round trip into an empty account. Core runs on PGlite in memory; the Cloud server is real
// (Postgres test database teknik_cloud_test).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
process.env.TEKNIK_DB = 'pglite'; process.env.TEKNIK_PGLITE_DIR = 'memory://'; process.env.NODE_ENV = 'test';
process.env.TEKNIK_FILES_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-files-cloud-'));
process.env.TEKNIK_SECRET_KEY = crypto.randomBytes(32).toString('base64');

const { startCloud } = require('./cloud-helpers');
const db = require('../core/db');
const auth = require('../core/auth');
const secrets = require('../core/secrets');
const files = require('../core/files');
const cb = require('../core/cloud-backup');
const { createServer } = require('../core/server');

const MARK = 'CORE-PLAINTEXT-9d1c';
let cloud; let core; let base; let key; let uid;
const call = async (method, p, body) => {
  const r = await fetch(base + p, { method, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, json: await r.json().catch(() => null) };
};

async function seed(userId) {
  const prov = (await db.query(`INSERT INTO providers (user_id, name, slug, kind, base_url, key_enc, key_last4, default_model, models)
    VALUES ($1, 'My OpenRouter', 'openrouter', 'openai', 'https://openrouter.ai/api/v1', $2, 'abcd', 'gpt-x', '["gpt-x","gpt-y"]'::jsonb) RETURNING id`, [userId, secrets.encrypt('sk-secret-abcd')])).rows[0].id;
  await db.query('UPDATE users SET settings = $2 WHERE id = $1', [userId, JSON.stringify({ instructions: `Be brief ${MARK}`, default_model: 'main', aliases: { main: { provider_id: Number(prov), model: 'gpt-x' } } })]);
  await db.query('INSERT INTO memories (user_id, text) VALUES ($1, $2), ($1, $3)', [userId, `Likes teal ${MARK}`, 'Lives in Lisbon']);
  const proj = (await db.query("INSERT INTO projects (user_id, name, instructions) VALUES ($1, 'Garden', 'metric units') RETURNING id", [userId])).rows[0].id;
  const f = await files.save(userId, 'notes.txt', 'text/plain', Buffer.from(`file body ${MARK}`));
  await db.query('INSERT INTO project_files (project_id, file_id) VALUES ($1, $2)', [proj, f.id]);
  const ada = (await db.query("INSERT INTO crew_members (user_id, name, role, notes) VALUES ($1, 'Ada', 'Researcher', '[\"short answers\"]'::jsonb) RETURNING id", [userId])).rows[0].id;
  const conv = (await db.query("INSERT INTO conversations (user_id, title, project_id, crew_id) VALUES ($1, 'Plan the garden', $2, $3) RETURNING id", [userId, proj, ada])).rows[0].id;
  const m1 = (await db.query("INSERT INTO messages (conversation_id, role, content) VALUES ($1, 'user', $2) RETURNING id", [conv, JSON.stringify(`What to plant? ${MARK}`)])).rows[0].id;
  await db.query("INSERT INTO messages (conversation_id, role, content, crew_id, tool_calls) VALUES ($1, 'assistant', $2, $3, $4)", [conv, JSON.stringify([{ type: 'text', text: 'Tomatoes.' }]), ada, JSON.stringify([{ id: 't1', name: 'recall', arguments: { q: 'x' } }])]);
  await db.query('INSERT INTO conversation_summaries (conversation_id, upto_message_id, summary) VALUES ($1, $2, $3)', [conv, m1, 'asked about plants']);
  await db.query("INSERT INTO conversations (user_id, title) VALUES ($1, 'Second chat')", [userId]);
  await db.query("INSERT INTO crew_routines (user_id, member_id, name, kind, cron, prompt) VALUES ($1, $2, 'Morning', 'schedule', '0 8 * * *', 'brief me')", [userId, ada]);
  await db.query("INSERT INTO crew_tasks (user_id, member_id, title, conversation_id) VALUES ($1, $2, 'Buy seeds', $3)", [userId, ada, conv]);
  await db.query("INSERT INTO schedules (user_id, name, cron, prompt, conversation_id) VALUES ($1, 'Weekly', '0 9 * * 1', 'weekly review', $2)", [userId, conv]);
  return { fileId: f.id };
}

// Everything that should survive a round trip, by natural keys (ids may be renumbered).
async function snapshot(userId) {
  const q = async (sql) => (await db.query(sql, [userId])).rows;
  const crew = await q('SELECT id, name, role, notes FROM crew_members WHERE user_id = $1 ORDER BY name');
  const crewName = new Map(crew.map((c) => [String(c.id), c.name]));
  const convs = await q('SELECT id, title, project_id, crew_id, (SELECT name FROM projects p WHERE p.id = c.project_id) AS project FROM conversations c WHERE user_id = $1 ORDER BY title');
  const out = { conversations: [] };
  for (const c of convs) {
    const msgs = (await db.query('SELECT role, content, tool_calls, crew_id FROM messages WHERE conversation_id = $1 ORDER BY id', [c.id])).rows
      .map((m) => ({ role: m.role, content: m.content, tool_calls: m.tool_calls, crew: m.crew_id ? crewName.get(String(m.crew_id)) : null }));
    const sum = (await db.query('SELECT s.summary, m.content FROM conversation_summaries s JOIN messages m ON m.id = s.upto_message_id WHERE s.conversation_id = $1', [c.id])).rows;
    out.conversations.push({ id: c.id, title: c.title, project: c.project, crew: c.crew_id ? crewName.get(String(c.crew_id)) : null, msgs, sum });
  }
  out.memories = (await q('SELECT text FROM memories WHERE user_id = $1 ORDER BY text')).map((r) => r.text);
  out.projects = await q('SELECT id, name, instructions, (SELECT COUNT(*)::int FROM project_files pf WHERE pf.project_id = p.id) AS nfiles FROM projects p WHERE user_id = $1 ORDER BY name');
  out.crew = crew.map(({ id, ...r }) => r);
  out.routines = (await q('SELECT r.name, r.cron, r.prompt, m.name AS member FROM crew_routines r JOIN crew_members m ON m.id = r.member_id WHERE r.user_id = $1 ORDER BY r.name'));
  out.tasks = await q('SELECT t.title, t.conversation_id, m.name AS member FROM crew_tasks t LEFT JOIN crew_members m ON m.id = t.member_id WHERE t.user_id = $1 ORDER BY t.title');
  out.schedules = await q('SELECT name, cron, prompt, conversation_id FROM schedules WHERE user_id = $1 ORDER BY name');
  const s = (await q('SELECT settings FROM users WHERE id = $1'))[0].settings;
  const provs = await q('SELECT id, name, slug, base_url, default_model, models FROM providers WHERE user_id = $1 ORDER BY slug');
  out.settings = { ...s, aliases: Object.fromEntries(Object.entries(s.aliases || {}).map(([k, v]) => [k, { model: v.model, provider: (provs.find((p) => String(p.id) === String(v.provider_id)) || {}).slug }])) };
  out.providers = provs.map(({ id, ...p }) => p);
  return out;
}
const providerKey = async (userId) => {
  const r = (await db.query("SELECT key_enc FROM providers WHERE user_id = $1 AND slug = 'openrouter'", [userId])).rows[0];
  return r && r.key_enc ? secrets.decrypt(r.key_enc) : null;
};

test.before(async () => {
  cloud = await startCloud({ quotaBytes: 20 * 1024 * 1024, backupsKeep: 3 });
  await db.migrate();
  key = await auth.createApiKey('owner', 'test');
  uid = (await db.query("SELECT id FROM users WHERE name = 'owner'")).rows[0].id;
  core = createServer();
  await new Promise((r) => core.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${core.address().port}`;
});
test.after(async () => {
  cb.stop();
  core.closeAllConnections?.(); core.close();
  await db.pool.end();
  if (cloud) await cloud.stop();
  fs.rmSync(process.env.TEKNIK_FILES_DIR, { recursive: true, force: true });
});

let original; let seeded;
test('not linked: status says so, backups need a link', async () => {
  const s = await call('GET', '/api/cloud');
  assert.equal(s.status, 200); assert.equal(s.json.linked, false);
  assert.equal((await call('POST', '/api/cloud/backups')).status, 409);
});

test('link creates the Cloud account; token and key never come back to the app', async () => {
  seeded = await seed(uid);
  original = await snapshot(uid);
  assert.equal(original.conversations.length, 2);
  const weak = await call('POST', '/api/cloud/link', { url: cloud.url, username: 'coreowner', password: 'a long password 1', passphrase: 'short', create: true });
  assert.equal(weak.status, 400);
  const r = await call('POST', '/api/cloud/link', { url: cloud.url, username: 'coreowner', password: 'a long password 1', passphrase: 'garden passphrase', create: true });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.linked, true); assert.equal(r.json.username, 'coreowner'); assert.equal(r.json.schedule, 'daily');
  assert.equal(r.json.include_secrets, false); assert.equal(r.json.include_files, false);
  const txt = JSON.stringify((await call('GET', '/api/cloud')).json);
  assert.ok(!/tc_|token|key_enc/.test(txt), txt);
});

test('back up: only ciphertext reaches the Cloud; no provider key, no files by default', async () => {
  const r = await call('POST', '/api/cloud/backups');
  assert.equal(r.status, 201, JSON.stringify(r.json));
  assert.equal(r.json.counts.conversations, 2);
  assert.equal(r.json.counts.files, undefined);
  const accountId = (await cloud.pool.query("SELECT id FROM accounts WHERE username = 'coreowner'")).rows[0].id;
  const blob = fs.readFileSync(path.join(cloud.dataDir, 'backups', String(accountId), r.json.id));
  assert.ok(!blob.includes(MARK) && !blob.includes('sk-secret-abcd') && !blob.includes('Lisbon'));
  assert.ok(!JSON.stringify((await cloud.pool.query('SELECT * FROM backups')).rows).includes(MARK));
  // Decrypt it here (as Core would) and check what is inside.
  const link = await cb.getLink(uid);
  const C = await import('../packages/cloud-client/index.js');
  const k = await C.importRawKey(secrets.decrypt(link.key_enc));
  const data = await cb.unpack(blob, k);
  assert.equal(data.format, 'teknik-core-backup');
  assert.equal(data.tables.providers[0].api_key, null);
  assert.equal(data.tables.providers[0].key_enc, undefined);
  assert.equal(data.tables.files, undefined);
  const list = await call('GET', '/api/cloud/backups');
  assert.equal(list.json.data.length, 1); assert.ok(list.json.usage.used > 0);
  const st = (await call('GET', '/api/cloud')).json;
  assert.equal(st.last_status, 'ok'); assert.ok(st.last_backup_at);
});

test('restore replace brings the Core back exactly; confirm is required', async () => {
  const id = (await call('GET', '/api/cloud/backups')).json.data[0].id;
  // Damage the data.
  await db.query("DELETE FROM conversations WHERE user_id = $1 AND title = 'Plan the garden'", [uid]);
  await db.query("INSERT INTO memories (user_id, text) VALUES ($1, 'added after the backup')", [uid]);
  await db.query("DELETE FROM crew_members WHERE user_id = $1", [uid]);
  await db.query("UPDATE users SET settings = '{}'::jsonb WHERE id = $1", [uid]);
  assert.notDeepEqual(await snapshot(uid), original);
  assert.equal((await call('POST', `/api/cloud/backups/${id}/restore`, { mode: 'replace' })).status, 400);
  const r = await call('POST', `/api/cloud/backups/${id}/restore`, { mode: 'replace', confirm: true });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.deepEqual(await snapshot(uid), original);
  assert.equal(await providerKey(uid), 'sk-secret-abcd', 'the existing provider key is kept when the backup has none');
});

test('restore merge adds only what is missing, twice in a row without duplicates', async () => {
  const id = (await call('GET', '/api/cloud/backups')).json.data[0].id;
  await db.query("DELETE FROM conversations WHERE user_id = $1 AND title = 'Second chat'", [uid]);
  await db.query("DELETE FROM memories WHERE user_id = $1 AND text = 'Lives in Lisbon'", [uid]);
  await db.query("INSERT INTO memories (user_id, text) VALUES ($1, 'kept local memory')", [uid]);
  for (let i = 0; i < 2; i++) assert.equal((await call('POST', `/api/cloud/backups/${id}/restore`, { mode: 'merge', confirm: true })).status, 200);
  const s = await snapshot(uid);
  assert.deepEqual(s.memories, [...original.memories, 'kept local memory'].sort());
  assert.deepEqual(s.conversations, original.conversations);
  assert.deepEqual(s.crew, original.crew);
  assert.deepEqual(s.routines, original.routines);
  assert.deepEqual(s.tasks, original.tasks);
  assert.deepEqual(s.schedules, original.schedules);
  await db.query("DELETE FROM memories WHERE user_id = $1 AND text = 'kept local memory'", [uid]);
});

test('with secrets + files opted in: keys and file bytes round trip into an empty account', async () => {
  const p = await call('PATCH', '/api/cloud', { include_secrets: true, include_files: true });
  assert.equal(p.json.include_secrets, true); assert.equal(p.json.include_files, true);
  assert.equal((await call('PATCH', '/api/cloud', { schedule: 'hourly' })).status, 400);
  const b = await call('POST', '/api/cloud/backups');
  assert.equal(b.status, 201); assert.equal(b.json.counts.files, 1);
  // Download + decrypt as the restore does, then restore into a brand-new, empty user.
  const link = await cb.getLink(uid);
  const C = await import('../packages/cloud-client/index.js');
  const client = new C.CloudClient(link.url, { token: secrets.decrypt(link.token_enc) });
  const k = await C.importRawKey(secrets.decrypt(link.key_enc));
  const data = await cb.unpack(Buffer.from(await client.downloadBackup(b.json.id)), k);
  assert.equal(data.tables.providers[0].api_key, 'sk-secret-abcd');
  const fresh = (await auth.ensureUser('restored-user'));
  const freshId = fresh.id || fresh.userId || (await db.query("SELECT id FROM users WHERE name = 'restored-user'")).rows[0].id;
  // A second account cannot take the same conversation ids, so restore into it from a copy with new ids.
  await db.query('DELETE FROM conversations WHERE user_id = $1', [uid]);
  await db.query('DELETE FROM projects WHERE user_id = $1', [uid]);
  await db.query('DELETE FROM files WHERE user_id = $1', [uid]);
  fs.rmSync(files.filePath(seeded.fileId), { force: true });
  await cb.restoreData(freshId, data, { mode: 'replace' });
  const s = await snapshot(freshId);
  assert.deepEqual(s.conversations, original.conversations);
  assert.deepEqual(s.memories, original.memories);
  assert.deepEqual(s.projects, original.projects);
  assert.deepEqual(s.settings, original.settings);
  assert.deepEqual(s.providers, original.providers);
  assert.equal(await providerKey(freshId), 'sk-secret-abcd');
  assert.equal(fs.readFileSync(files.filePath(seeded.fileId), 'utf8'), `file body ${MARK}`);
});

test('daily schedule: a due link backs up on tick; old backups are trimmed by the Cloud', async () => {
  await call('PATCH', '/api/cloud', { include_files: false, include_secrets: false, schedule: 'daily' });
  await db.query("UPDATE cloud_links SET next_run_at = now() - interval '1 minute' WHERE user_id = $1", [uid]);
  assert.equal(await cb.tick(), 1);
  const st = (await call('GET', '/api/cloud')).json;
  assert.equal(st.last_status, 'ok');
  assert.ok(new Date(st.next_run_at) > new Date(Date.now() + 23 * 3600e3));
  assert.equal(await cb.tick(), 0, 'not due again');
  await call('POST', '/api/cloud/backups');
  const list = (await call('GET', '/api/cloud/backups')).json.data;
  assert.equal(list.length, 3, 'the Cloud keeps the newest 3 here');
  assert.equal(list.filter((x) => x.name.startsWith('daily')).length, 1);
  await call('PATCH', '/api/cloud', { schedule: 'off' });
  await db.query("UPDATE cloud_links SET next_run_at = now() - interval '1 minute' WHERE user_id = $1", [uid]);
  assert.equal(await cb.tick(), 0);
});

test('a second Core with the wrong passphrase is refused; unlink signs out', async () => {
  await db.query("INSERT INTO users (name) VALUES ('second') ON CONFLICT DO NOTHING");
  const second = (await db.query("SELECT id FROM users WHERE name = 'second'")).rows[0].id;
  await assert.rejects(cb.link(second, { url: cloud.url, username: 'coreowner', password: 'a long password 1', passphrase: 'not the passphrase' }), /does not match/);
  await assert.rejects(cb.link(second, { url: cloud.url, username: 'coreowner', password: 'wrong password!!', passphrase: 'garden passphrase' }), /Wrong username or password/);
  const ok = await cb.link(second, { url: cloud.url, username: 'coreowner', password: 'a long password 1', passphrase: 'garden passphrase' });
  assert.equal(ok.linked, true);
  const del = await call('DELETE', '/api/cloud/link');
  assert.equal(del.json.linked, false);
  assert.equal((await call('GET', '/api/cloud')).json.linked, false);
  assert.equal((await cloud.pool.query("SELECT COUNT(*)::int AS n FROM sessions s JOIN accounts a ON a.id = s.account_id WHERE a.username = 'coreowner'")).rows[0].n, 1, 'only the second Core stays signed in');
});
