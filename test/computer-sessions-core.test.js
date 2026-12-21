'use strict';
// Coding sessions on a linked computer through the Core (docs/contracts.md section 36, WP-R6): a real Core on in-memory
// PGlite, a real engine (node/teknik-engine.js startNode) with sessions on and a fake `teknik` (test/fixtures/
// fake-teknik.js) that shares itself like the plugin, plus an engine with sessions off. The minted 24 h key, owner
// only and the computers scope, confirm, the folder rules, limits, every way a session ends (each revokes the key,
// checked with GET /api/keys), and keys that end by themselves (migration 020). The live .env is never read.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
process.env.TEKNIK_DB = 'pglite'; process.env.TEKNIK_PGLITE_DIR = 'memory://'; process.env.NODE_ENV = 'test';
process.env.TEKNIK_FILES_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-files-cs-'));
process.env.TEKNIK_SECRET_KEY = crypto.randomBytes(32).toString('base64');
process.env.TEKNIK_ENV_FILE = path.join(os.tmpdir(), `teknik-cs-no-env-${process.pid}`);
process.env.TEKNIK_SESSION_WATCH_MS = '100';
delete process.env.TEKNIK_OWNER; delete process.env.TEKNIK_PUBLIC_URL;

const db = require('../core/db');
const auth = require('../core/auth');
const nodes = require('../core/nodes');
const live = require('../core/live');
const { createServer } = require('../core/server');
const { startNode } = require('../node/teknik-engine');

const FAKE = path.join(__dirname, 'fixtures', 'fake-teknik.js');
fs.chmodSync(FAKE, 0o755);
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-cs-pc-')));
const ws = path.join(tmp, 'TeknikWork'); const app = path.join(tmp, 'src', 'app'); const docs = path.join(tmp, 'docs');
for (const d of [path.join(ws, 'site'), app, docs]) fs.mkdirSync(d, { recursive: true });
const LOG = path.join(tmp, 'fake.log'); const CTL = path.join(tmp, 'fake.ctl');
const mode = (m) => fs.writeFileSync(CTL, m);
const logLines = () => (fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

let core; let base; let ownerKey; let bobKey; let convKey; let engine; let quiet;
async function call(method, p, body, key = ownerKey) {
  const r = await fetch(base + p, { method, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: r.status, json, text, type: json && json.error ? json.error.type : null };
}
const st = (r) => [r.status, r.type];
const waitFor = async (fn, ms = 10000) => { const end = Date.now() + ms; while (Date.now() < end) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 25)); } throw new Error('timed out waiting'); };
const sessionKeys = async () => (await call('GET', '/api/keys')).json.data.filter((k) => /^Session on /.test(k.name));
const auditRows = async (action) => (await db.query('SELECT target, details FROM audit_log WHERE action = $1 ORDER BY id', [action])).rows;
const start = (body = {}, key) => call('POST', '/api/computers/vps/sessions', { root: 'f1', path: '', mode: 'full', confirm: true, ...body }, key);

test.before(async () => {
  await db.migrate();
  ownerKey = await auth.createApiKey('owner', 'sessions test');
  convKey = await auth.createApiKey('owner', 'chats only', ['conversations']);
  bobKey = await auth.createApiKey('bob', 'bob key');
  core = createServer();
  await new Promise((r) => core.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${core.address().port}`;
  const env = { ...process.env, FAKE_TEKNIK_LOG: LOG, FAKE_TEKNIK_CTL: CTL };
  engine = startNode({ core: base, token: await auth.createNodeToken('vps'), backend: 'http://127.0.0.1:9', name: 'vps', workspace: ws, tools: true, sandbox: 'none', mcp: false, admin: false,
    folders: [{ path: app, label: 'app' }, { path: docs, write: false }], sessions: true }, { sessions: { teknikBin: FAKE, env } });
  // Sessions off (the default): the same computer software, nothing in engine.json.
  quiet = startNode({ core: base, token: await auth.createNodeToken('quiet'), backend: 'http://127.0.0.1:9', name: 'quiet', workspace: path.join(tmp, 'QuietWork'), tools: true, sandbox: 'none', mcp: false, admin: false },
    { sessions: { teknikBin: FAKE, env } });
  await waitFor(() => nodes.list().some((n) => n.name === 'vps' && n.capabilities.sessions) && nodes.list().some((n) => n.name === 'quiet'));
});
test.after(async () => {
  engine.stop(); quiet.stop();
  nodes.closeAll(); core.closeAllConnections?.(); core.close();
  await auth.stopRevokeListener().catch(() => {}); await db.pool.end();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('the computer list says which computers can start sessions', async () => {
  const r = await call('GET', '/api/computers');
  const by = Object.fromEntries(r.json.data.map((c) => [c.name, c]));
  assert.equal(by.vps.sessions, true);
  assert.equal(by.quiet.sessions, false);
  const caps = nodes.list().find((n) => n.name === 'vps').capabilities;
  assert.deepEqual(caps.session_info, { on: true, opencode: '2.6.4', teknik: '9.9.9' });
});

test('owner only, the computers scope, confirm, mode, and refused while sessions are off on that computer', async () => {
  assert.deepEqual(st(await start({}, bobKey)), [403, 'forbidden']);
  assert.deepEqual(st(await start({}, convKey)), [403, 'insufficient_scope']);
  assert.deepEqual(st(await start({ confirm: undefined })), [400, 'confirm_required']);
  assert.deepEqual(st(await start({ mode: 'view' })), [400, 'invalid_request']);
  const off = await call('POST', '/api/computers/quiet/sessions', { root: 'workspace', path: '', confirm: true });
  assert.deepEqual(st(off), [409, 'sessions_off']);
  assert.match(off.json.error.message, /teknik-core settings set sessions on/);
  assert.deepEqual(st(await call('POST', '/api/computers/nope/sessions', { root: 'workspace', confirm: true })), [404, 'not_found']);
  assert.equal(logLines().filter((l) => l.argv).length, 0, 'nothing ran');
  assert.equal((await sessionKeys()).length, 0, 'no key was made');
});

test('folder rules: read-only and unknown roots are refused by Core; escapes by the computer, and the key is revoked', async () => {
  assert.deepEqual(st(await start({ root: 'f2' })), [403, 'read_only']);
  assert.deepEqual(st(await start({ root: 'f9' })), [404, 'no_root']);
  assert.deepEqual(st(await start({ root: 'workspace', path: '../..' })), [400, 'outside_root']);
  assert.deepEqual(st(await start({ root: 'workspace', path: 'gone' })), [404, 'not_found']);
  assert.equal((await sessionKeys()).length, 0);
  const keys = await db.query("SELECT revoked_at FROM api_keys WHERE name LIKE 'Session on %'");
  assert.ok(keys.rows.length >= 2 && keys.rows.every((k) => k.revoked_at), 'keys minted for refused starts are revoked');
});

test('a session: a minted 24 h key, the live session it shares, the first message; DELETE stops it and revokes the key', async () => {
  mode('share'); fs.rmSync(LOG, { force: true });
  const t0 = Date.now();
  const r = await start({ root: 'workspace', path: 'site', prompt: 'make the header blue' });
  assert.equal(r.status, 201, r.text);
  assert.deepEqual(Object.keys(r.json).sort(), ['computer', 'folder', 'id', 'live_id', 'path', 'root']);
  assert.equal(r.json.computer, 'vps'); assert.equal(r.json.folder, 'Workspace/site');
  // The key: for the owner, chat + conversations + tools, ends in 24 hours.
  const [k] = await sessionKeys();
  assert.equal(k.name, 'Session on vps (Workspace/site)');
  assert.deepEqual(k.scopes, ['chat', 'conversations', 'tools']);
  const left = Date.parse(k.expires_at) - t0;
  assert.ok(left > 23.9 * 3600e3 && left <= 24 * 3600e3 + 60e3, `expires in 24 h (${left})`);
  // The live session is the one that key shares.
  const l = live._sessions.get(r.json.live_id);
  assert.ok(l && !l.ended);
  assert.equal(l.keyId, Number(k.id));
  assert.equal(l.folder, path.join(ws, 'site'));
  // The child: the folder, the key only in its environment.
  const run = logLines().find((x) => x.argv);
  assert.deepEqual(run.argv, ['code', '--headless', '--share=full', path.join(ws, 'site')]);
  assert.match(run.env.TEKNIK_API_KEY, /^tk_/); assert.equal(run.env.TEKNIK_CORE, base);
  assert.ok(!run.argv.join(' ').includes('tk_'));
  await waitFor(async () => ((await call('GET', `/api/live/${r.json.live_id}`)).json.events || []).some((e) => e.type === 'user_message' && e.from === 'app' && e.text === 'make the header blue'));
  const list = await call('GET', '/api/computers/vps/sessions');
  assert.deepEqual(list.json.data.map((x) => [x.id, x.live_id, x.folder]), [[r.json.id, r.json.live_id, 'Workspace/site']]);
  assert.deepEqual(list.json.data.map((x) => [x.root, x.path]), [['workspace', 'site']]); // section 42: Code in the browser finds its project's sessions
  assert.deepEqual(st(await call('GET', '/api/computers/vps/sessions', undefined, bobKey)), [403, 'forbidden']);
  assert.deepEqual(st(await call('DELETE', `/api/computers/vps/sessions/${r.json.id}`, undefined, bobKey)), [403, 'forbidden']);
  // Stop it.
  const del = await call('DELETE', `/api/computers/vps/sessions/${r.json.id}`);
  assert.deepEqual([del.status, del.json], [200, { stopped: true }]);
  assert.equal((await sessionKeys()).length, 0, 'GET /api/keys no longer lists the session key');
  assert.equal((await fetch(`${base}/api/me`, { headers: { authorization: `Bearer ${run.env.TEKNIK_API_KEY}` } })).status, 401, 'the key no longer works');
  assert.equal((await call('GET', `/api/live/${r.json.live_id}`)).json.state, 'ended');
  await waitFor(() => logLines().some((x) => x.signal === 'SIGTERM' || x.stopped || x.host_closed));
  assert.deepEqual((await call('GET', '/api/computers/vps/sessions')).json.data, []);
  assert.deepEqual(st(await call('DELETE', `/api/computers/vps/sessions/${r.json.id}`)), [404, 'not_found']);
  // Audited without the prompt text.
  const a = await auditRows('computer.session.start');
  const last = a[a.length - 1].details;
  assert.equal(last.id, r.json.id); assert.equal(last.prompt_length, 'make the header blue'.length);
  assert.ok(!JSON.stringify(a).includes('header blue'));
  assert.equal((await auditRows('computer.session.stop')).length, 1);
});

test('stopping sharing in the app (DELETE /api/live/:id) ends the session: key revoked, the computer told to stop', async () => {
  mode('share');
  const r = await start();
  assert.equal(r.status, 201, r.text);
  const pid = logLines().filter((x) => x.argv).pop().pid;
  assert.equal((await sessionKeys()).length, 1);
  assert.equal((await call('DELETE', `/api/live/${r.json.live_id}`)).status, 200);
  await waitFor(async () => !(await sessionKeys()).length);
  await waitFor(() => logLines().some((x) => x.pid === pid && (x.stopped || x.signal || x.host_closed)));
  assert.deepEqual((await call('GET', '/api/computers/vps/sessions')).json.data, []);
});

test('the child ending by itself ends the session and revokes the key; so does revoking the key', async () => {
  mode('share-exit');
  const r = await start();
  assert.equal(r.status, 201, r.text);
  await waitFor(async () => !(await sessionKeys()).length);
  await waitFor(async () => (await call('GET', `/api/live/${r.json.live_id}`)).json.state === 'ended');
  assert.deepEqual((await call('GET', '/api/computers/vps/sessions')).json.data, []);
  mode('share');
  const r2 = await start();
  assert.equal(r2.status, 201);
  const [k] = await sessionKeys();
  assert.equal((await call('DELETE', `/api/keys/${k.id}`)).status, 200);
  await waitFor(async () => (await call('GET', `/api/live/${r2.json.live_id}`)).json.state === 'ended');
  await waitFor(async () => !(await call('GET', '/api/computers/vps/sessions')).json.data.length);
});

test('a live id the key did not share is refused (the computer is told to stop, the key revoked)', async () => {
  mode('exit'); // prints a live id without sharing anything
  assert.deepEqual(st(await start()), [502, 'failed']);
  assert.equal((await sessionKeys()).length, 0);
});

test('a start that fails or times out answers 502 / 504 and revokes the key', async () => {
  mode('fail');
  const f = await start();
  assert.equal(f.status, 502); assert.match(f.json.error.message, /OpenCode is not installed/);
  mode('hang');
  process.env.TEKNIK_SESSION_START_TIMEOUT_S = '1';
  try {
    const t = await start();
    assert.deepEqual(st(t), [504, 'timeout']);
  } finally { delete process.env.TEKNIK_SESSION_START_TIMEOUT_S; }
  assert.equal((await sessionKeys()).length, 0);
  // The computer was told to stop the one that hung.
  await waitFor(() => logLines().some((x) => x.signal === 'SIGTERM'));
});

test('at most 3 sessions on one computer', async () => {
  mode('share');
  const ids = [];
  for (let i = 0; i < 3; i++) { const r = await start(); assert.equal(r.status, 201, r.text); ids.push(r.json.id); }
  assert.deepEqual(st(await start()), [429, 'too_many_sessions']);
  for (const id of ids) assert.equal((await call('DELETE', `/api/computers/vps/sessions/${id}`)).status, 200);
  assert.equal((await sessionKeys()).length, 0);
});

test('keys with expires_at: refused once past, swept to revoked, listed with expires_at', async () => {
  const owner = await auth.ensureUser('owner');
  const soon = await auth.insertApiKey(db, owner.id, 'ends later', ['conversations'], { expiresAt: new Date(Date.now() + 3600e3) });
  const past = await auth.insertApiKey(db, owner.id, 'ended', ['conversations'], { expiresAt: new Date(Date.now() - 1000) });
  assert.equal((await fetch(`${base}/api/me`, { headers: { authorization: `Bearer ${soon.key}` } })).status, 200);
  assert.equal((await fetch(`${base}/api/me`, { headers: { authorization: `Bearer ${past.key}` } })).status, 401);
  const keys = (await call('GET', '/api/keys')).json.data;
  assert.ok(keys.find((k) => k.name === 'ends later').expires_at);
  assert.equal(keys.find((k) => k.name === 'sessions test').expires_at, null);
  assert.ok(!keys.some((k) => k.name === 'ended'));
  let told = null; const off = auth.onRevoke('key', (id) => { if (id === Number(past.id)) told = id; });
  const swept = await auth.sweepExpiredKeys();
  off();
  assert.deepEqual(swept, [Number(past.id)]);
  assert.equal(told, Number(past.id));
  assert.ok((await db.query('SELECT revoked_at FROM api_keys WHERE id = $1', [past.id])).rows[0].revoked_at);
  assert.deepEqual(await auth.sweepExpiredKeys(), []);
});
