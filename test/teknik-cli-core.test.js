'use strict';
// The `teknik` command (packages/cli) against a test Teknik Core: device-link sign-in, status, whoami, logout, the old
// code.env import, one-off TEKNIK_CORE + TEKNIK_API_KEY, --key-stdin, and the exit codes for refused keys.
// The device link routes (docs/contracts.md section 25) are built by WP-D5 in parallel. Until they are on this branch,
// a small fake of /api/device/start and /api/device/token sits in front of the real Core and hands out real keys; the
// last test runs the real routes once core/api/device.js exists.
// Database: its own in-memory PGlite (TEKNIK_DB=pglite), so no Postgres server or shared test database is touched.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const fs = require('fs');
const os = require('os');
const http = require('http');
const crypto = require('crypto');
const { execFile } = require('child_process');

process.env.TEKNIK_DB = 'pglite'; process.env.TEKNIK_PGLITE_DIR = 'memory://'; process.env.NODE_ENV = 'test';
process.env.TEKNIK_FILES_DIR = path.join(os.tmpdir(), `teknik-files-cli-${process.pid}`);

const ROOT = path.join(__dirname, '..');
const BIN = path.join(ROOT, 'packages', 'cli', 'bin', 'teknik.js');
const { main } = require('../packages/cli/router');

let db; let auth; let httpLib;
let core; let coreBase; let front; let base;
const fake = { links: new Map(), decide: 'approve', after: 2, started: [] };

function readBody(req) {
  return new Promise((resolve) => { let s = ''; req.on('data', (c) => { s += c; }); req.on('end', () => { try { resolve(s ? JSON.parse(s) : {}); } catch { resolve(null); } }); });
}

// Fake of section 25's program side: start and token. Approval is decided by the test (fake.decide after fake.after polls).
async function fakeDevice(req, res, url) {
  const b = await readBody(req);
  if (req.method === 'POST' && url.pathname === '/api/device/start') {
    if (!b || typeof b.name !== 'string' || !b.name || b.name.length > 80) return httpLib.error(res, 400, 'name is required', 'invalid_request');
    if (!['cli', 'code', 'extension', 'desktop', 'other'].includes(b.client)) return httpLib.error(res, 400, 'bad client', 'invalid_request');
    const device = `tkd_${crypto.randomBytes(32).toString('base64url')}`;
    const user = 'ABCD-EFGH';
    const link = { device, body: b, scopes: b.scopes === undefined ? ['chat', 'conversations', 'files', 'tools'] : b.scopes, status: 'pending', polls: 0, decide: fake.decide, after: fake.after, lastPoll: 0 };
    fake.links.set(device, link); fake.started.push(link);
    return httpLib.json(res, 201, { device_code: device, user_code: user, verify_url: `${base}/link`, verify_url_complete: `${base}/link?code=${user}`, interval: 0.02, expires_in: 600 });
  }
  if (req.method === 'POST' && url.pathname === '/api/device/token') {
    const link = b && fake.links.get(b.device_code);
    if (!link || link.status === 'delivered') return httpLib.error(res, 400, 'unknown or used device code', 'invalid_grant');
    link.polls++;
    if (link.status === 'pending' && link.polls >= link.after) link.status = link.decide;
    if (link.status === 'slow_once') { link.status = 'pending'; link.decide = 'approve'; link.after = link.polls + 1; return httpLib.error(res, 429, 'slow down', 'slow_down'); }
    if (link.status === 'pending') return httpLib.error(res, 400, 'waiting for approval', 'authorization_pending');
    if (link.status === 'deny') return httpLib.error(res, 403, 'denied', 'access_denied');
    if (link.status === 'expire') return httpLib.error(res, 410, 'expired', 'expired_token');
    const scopes = link.scopes;
    const key = await auth.createApiKey('owner', link.body.name, scopes);
    const r = await db.query('SELECT id FROM api_keys WHERE hash = $1', [auth.sha256(key)]);
    link.status = 'delivered';
    return httpLib.json(res, 200, { api_key: key, key_id: Number(r.rows[0].id), name: link.body.name, scopes: scopes || null, core: base, user: { name: 'owner' } });
  }
  return httpLib.error(res, 404, 'no route', 'not_found');
}

function tmpDirs() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-cli-core-'));
  return { config: path.join(d, 'config'), home: path.join(d, 'home'), root: d };
}
function cleanEnv(dirs, extra = {}) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^TEKNIK_/.test(k) && k !== 'NO_COLOR') env[k] = v;
  return { ...env, TEKNIK_CONFIG_DIR: dirs.config, TEKNIK_HOME: dirs.home, NO_COLOR: '1', ...extra };
}
function sink() { const s = { text: '', write(c) { s.text += c; return true; }, isTTY: false }; return s; }

// In-process run (the Core lives in this process, so the CLI must not block the event loop).
async function run(argv, dirs, { env = {}, stdin } = {}) {
  const stdout = sink(); const stderr = sink();
  const code = await main(argv, { env: cleanEnv(dirs, env), stdout, stderr, interactive: false, stdin: stdin || require('stream').Readable.from([]) });
  let json = null; try { json = JSON.parse(stdout.text); } catch { /* not json */ }
  return { code, out: stdout.text, err: stderr.text, json };
}
// The real bin in a child process (async, so the in-process Core keeps answering).
function runBin(argv, dirs, { env = {}, input } = {}) {
  return new Promise((resolve) => {
    const child = execFile(process.execPath, [BIN, ...argv], { env: cleanEnv(dirs, env), timeout: 30000 }, (e, stdout, stderr) => {
      let json = null; try { json = JSON.parse(stdout); } catch { /* not json */ }
      resolve({ code: e ? (typeof e.code === 'number' ? e.code : 1) : 0, out: stdout, err: stderr, json });
    });
    if (input !== undefined) child.stdin.end(input); else child.stdin.end();
  });
}
const readJ = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const mode = (f) => fs.statSync(f).mode & 0o777;

test.before(async () => {
  db = require('../core/db');
  auth = require('../core/auth');
  httpLib = require('../core/http');
  await db.migrate();
  core = require('../core/server').createServer();
  await new Promise((r) => core.listen(0, '127.0.0.1', r));
  coreBase = `http://127.0.0.1:${core.address().port}`;
  const realDevice = fs.existsSync(path.join(ROOT, 'core', 'api', 'device.js'));
  front = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    if (/^\/api\/device\//.test(url.pathname)) return fakeDevice(req, res, url).catch((e) => { res.statusCode = 500; res.end(String(e)); });
    core.emit('request', req, res);
  });
  await new Promise((r) => front.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${front.address().port}`;
  if (realDevice) console.log('# core/api/device.js is on this branch: the last test also runs the real device link');
});
test.after(async () => {
  front.closeAllConnections?.(); front.close();
  core.closeAllConnections?.(); core.close();
  await db.pool.end();
});

test('login by device link saves the profile, a private key and the compatibility files; status and whoami work', async () => {
  const d = tmpDirs();
  fake.decide = 'approve'; fake.after = 2;
  const r = await run(['login', '--core', `${base}/`, '--json'], d);
  assert.equal(r.code, 0, r.err + r.out);
  assert.equal(r.json.profile, 'default');
  assert.equal(r.json.core, base, 'trailing slash trimmed');
  assert.equal(r.json.user, 'owner');
  assert.equal(r.json.scopes, null, 'the terminal asks for full access by default');
  assert.match(r.err, /ABCD-EFGH/, 'the code is shown (on stderr, so --json stays clean)');
  assert.match(r.err, new RegExp(`${base}/link\\?code=ABCD-EFGH`));
  const start = fake.started[fake.started.length - 1];
  assert.equal(start.body.client, 'cli');
  assert.match(start.body.name, /^teknik CLI \(.+\)$/);
  assert.equal(start.body.host, os.hostname().slice(0, 120));
  assert.equal(start.body.scopes, null);
  assert.ok(start.polls >= 2, 'it polled until approved');

  const cli = readJ(path.join(d.config, 'cli.json'));
  assert.equal(cli.current, 'default');
  assert.equal(cli.profiles.default.kind, 'core');
  assert.equal(cli.profiles.default.core, base);
  assert.equal(typeof cli.profiles.default.key_id, 'number');
  assert.doesNotMatch(JSON.stringify(cli), /tk_/, 'cli.json never holds secrets');
  const creds = readJ(path.join(d.config, 'credentials.json'));
  const key = creds.profiles.default.api_key;
  assert.match(key, /^tk_/);
  assert.equal(mode(path.join(d.config, 'credentials.json')), 0o600);
  assert.equal(fs.readFileSync(path.join(d.config, 'code.env'), 'utf8'), `TEKNIK_API_KEY=${key}\nTEKNIK_CORE=${base}\n`);
  assert.equal(fs.readFileSync(path.join(d.config, 'code.key'), 'utf8').trim(), key);
  assert.equal(mode(path.join(d.config, 'code.env')), 0o600);
  assert.equal(mode(path.join(d.config, 'code.key')), 0o600);

  const st = await runBin(['status', '--json'], d);
  assert.equal(st.code, 0, st.err);
  assert.equal(st.json.reachable, true);
  assert.equal(st.json.user, 'owner');
  assert.equal(st.json.core, base);
  assert.equal(typeof st.json.version, 'string');
  assert.deepEqual(st.json.computers, []);
  assert.deepEqual(st.json.warnings, []);

  const human = await runBin(['status'], d);
  assert.equal(human.code, 0);
  assert.match(human.out, /Signed in as\s+owner \(full access\)/);
  assert.doesNotMatch(human.out, /\x1b\[/, 'NO_COLOR is respected');

  const who = await runBin(['whoami', '--json'], d);
  assert.deepEqual({ user: who.json.user, via: who.json.via, core: who.json.core }, { user: 'owner', via: 'key', core: base });
  assert.equal((await runBin(['whoami'], d)).out.trim(), `owner on ${base}`);
});

test('a Core without the device link routes gets a clear message pointing at --key-stdin', { skip: fs.existsSync(path.join(ROOT, 'core', 'api', 'device.js')) && 'the real routes are here' }, async () => {
  const d = tmpDirs();
  const r = await run(['login', '--core', coreBase, '--json'], d);
  assert.equal(r.code, 1);
  assert.equal(r.json.error.type, 'device_link_unsupported');
  assert.match(r.json.error.message, /--key-stdin/);
  assert.equal(fs.existsSync(path.join(d.config, 'cli.json')), false);
});

test('scoped key through the fake: the request carries the scopes and the profile records them', async () => {
  const d = tmpDirs();
  fake.decide = 'slow_once'; fake.after = 1;
  const t0 = Date.now();
  const r = await run(['login', '--core', base, '--scopes', 'chat,conversations', '--profile', 'work', '--json'], d);
  assert.equal(r.code, 0, r.out);
  assert.ok(Date.now() - t0 >= 4900, 'slow_down adds 5 seconds to the interval');
  assert.deepEqual(fake.started[fake.started.length - 1].body.scopes, ['chat', 'conversations']);
  assert.deepEqual(r.json.scopes, ['chat', 'conversations']);
  assert.equal(r.json.profile, 'work');
  assert.deepEqual(readJ(path.join(d.config, 'cli.json')).profiles.work.scopes, ['chat', 'conversations']);
  const st = await run(['status', '--json'], d);
  assert.equal(st.code, 0);
  assert.equal(st.json.user, 'owner', '/api/me needs no scope');
  assert.ok(st.json.status_error === undefined || st.json.status_error.status === 403);
  const bad = await run(['login', '--core', base, '--scopes', 'chat,everything', '--json'], d);
  assert.equal(bad.code, 2);
  assert.match(bad.json.error.message, /Unknown scope everything/);
});

test('denied and expired sign-ins save nothing and exit 5 and 1', async () => {
  const d = tmpDirs();
  fake.decide = 'deny'; fake.after = 1;
  const den = await run(['login', '--core', base, '--json'], d);
  assert.equal(den.code, 5);
  assert.equal(den.json.error.type, 'access_denied');
  assert.equal(den.json.error.code, 5);
  assert.match(den.json.error.message, /denied in Teknik\. Nothing was saved/);
  assert.equal(fs.existsSync(path.join(d.config, 'credentials.json')), false);
  fake.decide = 'expire';
  const exp = await run(['login', '--core', base, '--json'], d);
  assert.equal(exp.code, 1);
  assert.equal(exp.json.error.type, 'expired_token');
  assert.equal(fs.existsSync(path.join(d.config, 'cli.json')), false);
  const nowhere = await run(['login', '--core', 'http://127.0.0.1:1', '--json'], d);
  assert.equal(nowhere.code, 1);
  assert.equal(nowhere.json.error.type, 'unreachable');
  const noCore = await run(['login', '--json'], d);
  assert.equal(noCore.code, 2, 'no address and no terminal to ask in');
  assert.match(noCore.json.error.message, /--core/);
});

test('the old code.env setup is imported and works; code.key wins; files are never deleted', async () => {
  const d = tmpDirs();
  const key = await auth.createApiKey('owner', 'old code.sh key');
  fs.mkdirSync(d.config, { recursive: true });
  fs.writeFileSync(path.join(d.config, 'code.env'), `TEKNIK_API_KEY=tk_stale\nTEKNIK_CORE=${base}/\n`, { mode: 0o600 });
  fs.writeFileSync(path.join(d.config, 'code.key'), `${key}\n`, { mode: 0o600 });
  const st = await runBin(['status', '--json'], d);
  assert.equal(st.code, 0, st.err + st.out);
  assert.equal(st.json.profile, 'default');
  assert.equal(st.json.user, 'owner');
  assert.match(st.err, /Imported your earlier Teknik Code setup/);
  assert.equal(readJ(path.join(d.config, 'credentials.json')).profiles.default.api_key, key);
  assert.ok(fs.existsSync(path.join(d.config, 'code.env')) && fs.existsSync(path.join(d.config, 'code.key')));
  assert.match(fs.readFileSync(path.join(d.config, 'code.env'), 'utf8'), /tk_stale/, 'import does not rewrite code.env');
});

test('a revoked key exits 5; logout revokes the key on the Core and forgets it here', async () => {
  const d = tmpDirs();
  fake.decide = 'approve'; fake.after = 1;
  assert.equal((await run(['login', '--core', base, '--json'], d)).code, 0);
  const key = readJ(path.join(d.config, 'credentials.json')).profiles.default.api_key;
  const out = await run(['logout', '--json'], d);
  assert.equal(out.code, 0, out.out);
  assert.equal(out.json.revoked, true, JSON.stringify(out.json));
  const r = await fetch(`${base}/api/me`, { headers: { authorization: `Bearer ${key}` } });
  assert.equal(r.status, 401, 'the key no longer works');
  assert.equal(readJ(path.join(d.config, 'credentials.json')).profiles.default, undefined);
  assert.equal(readJ(path.join(d.config, 'cli.json')).profiles.default.core, base, 'the address stays for the next login');
  const st = await run(['status', '--json'], d);
  assert.equal(st.code, 3, 'not signed in');
  const who = await run(['whoami', '--json'], d);
  assert.equal(who.code, 3);

  // A key revoked elsewhere: the Core refuses it, exit 5.
  const d2 = tmpDirs();
  const k2 = await auth.createApiKey('owner', 'to revoke');
  fs.mkdirSync(d2.config, { recursive: true });
  fs.writeFileSync(path.join(d2.config, 'code.env'), `TEKNIK_API_KEY=${k2}\nTEKNIK_CORE=${base}\n`);
  await db.query('UPDATE api_keys SET revoked_at = now() WHERE hash = $1', [auth.sha256(k2)]);
  const ref = await runBin(['whoami', '--json'], d2);
  assert.equal(ref.code, 5);
  assert.equal(ref.json.error.code, 5);
  assert.match(ref.json.error.message, /teknik login/);
  const st2 = await runBin(['status', '--json'], d2);
  assert.equal(st2.code, 5);
  assert.equal(st2.json.error.status, 401);
});

test('--key-stdin signs in with an existing key; TEKNIK_CORE + TEKNIK_API_KEY work for one run without files', async () => {
  const d = tmpDirs();
  const key = await auth.createApiKey('owner', 'pasted');
  const r = await runBin(['login', '--core', coreBase, '--key-stdin', '--json'], d, { input: `${key}\n` });
  assert.equal(r.code, 0, r.err + r.out);
  assert.equal(r.json.user, 'owner');
  assert.equal(readJ(path.join(d.config, 'credentials.json')).profiles.default.api_key, key);
  const bad = await runBin(['login', '--core', coreBase, '--key-stdin', '--json'], d, { input: 'nope\n' });
  assert.equal(bad.code, 2);

  const d2 = tmpDirs();
  const one = await runBin(['whoami', '--json'], d2, { env: { TEKNIK_CORE: coreBase, TEKNIK_API_KEY: key } });
  assert.equal(one.code, 0, one.err);
  assert.equal(one.json.user, 'owner');
  assert.equal(fs.existsSync(path.join(d2.config, 'cli.json')), false, 'a one-off run writes nothing');
  const half = await runBin(['whoami', '--json'], d2, { env: { TEKNIK_CORE: coreBase } });
  assert.equal(half.code, 2);
});

test('status shows a computer without a sandbox as a warning, like the app banner', async () => {
  const d = tmpDirs();
  const key = await auth.createApiKey('owner', 'status');
  const nodes = require('../core/nodes');
  const orig = nodes.list;
  nodes.list = () => [{ name: 'laptop', version: '0.7.0', models: [], capabilities: { tools: [], sandbox: 'none', workspace: '/home/me' }, connected_at: new Date().toISOString() }];
  try {
    const st = await run(['status', '--json'], d, { env: { TEKNIK_CORE: base, TEKNIK_API_KEY: key } });
    assert.equal(st.code, 0, st.out);
    assert.equal(st.json.computers[0].name, 'laptop');
    assert.equal(st.json.computers[0].sandbox, 'none');
    assert.match(st.json.warnings[0], /laptop: no sandbox/);
    const h = await run(['status'], d, { env: { TEKNIK_CORE: base, TEKNIK_API_KEY: key } });
    assert.match(h.out, /Warning: laptop: no sandbox/);
  } finally { nodes.list = orig; }
});

test('real device link routes (WP-D5), when they are on this branch', { skip: !fs.existsSync(path.join(ROOT, 'core', 'api', 'device.js')) && 'core/api/device.js is not on this branch yet' }, async () => {
  const d = tmpDirs();
  const user = await auth.ensureUser('owner');
  const sess = await auth.createSession(user.id, 'test');
  const cookie = `tk_session=${sess.secret}`;
  const pending = run(['login', '--core', coreBase, '--json'], d);
  let link = null;
  for (let i = 0; i < 50 && !link; i++) {
    await new Promise((r) => setTimeout(r, 100));
    const r = await fetch(`${coreBase}/api/device/pending`, { headers: { cookie } });
    const j = await r.json();
    link = (j.data || []).find((l) => l.client === 'cli');
  }
  assert.ok(link, 'the sign-in request shows in the pending list');
  const ok = await fetch(`${coreBase}/api/device/${link.id}/approve`, { method: 'POST', headers: { cookie, 'x-teknik-app': '1', 'content-type': 'application/json' }, body: '{}' });
  assert.equal(ok.status, 200);
  const r = await pending;
  assert.equal(r.code, 0, r.out);
  assert.equal(r.json.user, 'owner');
  const st = await run(['status', '--json'], d);
  assert.equal(st.json.user, 'owner');
});
