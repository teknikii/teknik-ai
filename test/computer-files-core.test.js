'use strict';
// A linked computer's folders through the Core (docs/contracts.md section 34, WP-R4): a real Core on in-memory PGlite
// and a real Teknik Core engine (node/teknik-engine.js startNode) dialling in with a tn_ token, plus an old engine
// that does not announce files. Owner only, the computers scope, confirm for runs and overwrites, the error mapping,
// and the audit log (no file text, no output). The live .env is never read.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
process.env.TEKNIK_DB = 'pglite'; process.env.TEKNIK_PGLITE_DIR = 'memory://'; process.env.NODE_ENV = 'test';
process.env.TEKNIK_FILES_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-files-cf-'));
process.env.TEKNIK_SECRET_KEY = crypto.randomBytes(32).toString('base64');
process.env.TEKNIK_ENV_FILE = path.join(os.tmpdir(), `teknik-cf-no-env-${process.pid}`);
delete process.env.TEKNIK_OWNER; delete process.env.TEKNIK_PUBLIC_URL;

const WebSocket = require('ws');
const db = require('../core/db');
const auth = require('../core/auth');
const nodes = require('../core/nodes');
const { createServer } = require('../core/server');
const { startNode } = require('../node/teknik-engine');

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-cf-pc-')));
const ws = path.join(tmp, 'TeknikWork'); const app = path.join(tmp, 'src', 'app'); const docs = path.join(tmp, 'docs');
for (const d of [ws, app, docs]) fs.mkdirSync(d, { recursive: true });
fs.writeFileSync(path.join(app, 'index.js'), 'console.log("hi")\n');
fs.writeFileSync(path.join(docs, 'notes.md'), 'notes\n');
fs.writeFileSync(path.join(tmp, 'secret.txt'), 'secret');

let core; let base; let ownerKey; let bobKey; let convKey; let engine; let old;
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
async function call(method, p, body, key = ownerKey) {
  const r = await fetch(base + p, { method, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: r.status, json, text, type: json && json.error ? json.error.type : null };
}
const q = (o) => new URLSearchParams(o).toString();
const auditRows = async (action) => (await db.query('SELECT actor, target, details FROM audit_log WHERE action = $1 ORDER BY id', [action])).rows;
const waitFor = async (fn) => { for (let i = 0; i < 200; i++) { if (await fn()) return; await new Promise((r) => setTimeout(r, 25)); } throw new Error('timed out waiting'); };

test.before(async () => {
  await db.migrate();
  ownerKey = await auth.createApiKey('owner', 'files test');
  convKey = await auth.createApiKey('owner', 'chats only', ['conversations']);
  bobKey = await auth.createApiKey('bob', 'bob key');
  core = createServer();
  await new Promise((r) => core.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${core.address().port}`;
  engine = startNode({ core: base, token: await auth.createNodeToken('vps'), backend: 'http://127.0.0.1:9', name: 'vps', workspace: ws, tools: true, sandbox: 'none', mcp: false, admin: false,
    folders: [{ path: app, label: 'app' }, { path: docs, write: false }] });
  await waitFor(() => nodes.list().some((n) => n.name === 'vps' && n.capabilities.files));
  // An older engine: tools, but no files in its hello.
  old = new WebSocket(`${base.replace('http', 'ws')}/node/connect`, { headers: { authorization: `Bearer ${await auth.createNodeToken('old-pc')}` } });
  await new Promise((r) => old.on('open', r));
  old.send(JSON.stringify({ t: 'hello', name: 'old-pc', version: '0.7.0', models: [], capabilities: { tools: ['pc_shell'], workspace: '/w', sandbox: 'none' } }));
  await waitFor(() => nodes.list().some((n) => n.name === 'old-pc'));
});
test.after(async () => {
  engine.stop(); old.close();
  nodes.closeAll(); core.closeAllConnections?.(); core.close();
  await auth.stopRevokeListener().catch(() => {}); await db.pool.end();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('the computer list reports files and the roots the computer announced', async () => {
  const r = await call('GET', '/api/computers');
  const vps = r.json.data.find((c) => c.name === 'vps');
  assert.equal(vps.files, true);
  assert.deepEqual(vps.roots, [{ id: 'workspace', label: 'Workspace', write: true }, { id: 'f1', label: 'app', write: true }, { id: 'f2', label: 'docs', write: false }]);
  assert.equal(r.json.data.find((c) => c.name === 'old-pc').files, false);
  const roots = await call('GET', '/api/computers/vps/roots');
  assert.equal(roots.status, 200); assert.deepEqual(roots.json.data.map((x) => x.id), ['workspace', 'f1', 'f2']);
});

test('owner only, scope computers, a connected computer that announced files', async () => {
  for (const p of ['/api/computers/vps/roots', `/api/computers/vps/files?${q({ root: 'f1', path: '' })}`]) {
    const bob = await call('GET', p, undefined, bobKey);
    assert.deepEqual([bob.status, bob.type], [403, 'forbidden'], p);
    const scoped = await call('GET', p, undefined, convKey);
    assert.deepEqual([scoped.status, scoped.type], [403, 'insufficient_scope'], p);
  }
  const bobRun = await call('POST', '/api/computers/vps/run', { root: 'f1', command: 'touch pwned', confirm: true }, bobKey);
  assert.equal(bobRun.status, 403); assert.ok(!fs.existsSync(path.join(app, 'pwned')));
  assert.deepEqual((({ status, type }) => [status, type])(await call('GET', '/api/computers/nope/roots')), [404, 'not_found']);
  assert.deepEqual((({ status, type }) => [status, type])(await call('GET', '/api/computers/old-pc/roots')), [409, 'not_supported']);
  const noAuth = await fetch(`${base}/api/computers/vps/roots`);
  assert.equal(noAuth.status, 401);
});

test('browse and read; escapes and unknown roots map to 400 and 404', async () => {
  const l = await call('GET', `/api/computers/vps/files?${q({ root: 'f1', path: '' })}`);
  assert.equal(l.status, 200); assert.deepEqual(l.json.entries.map((e) => e.name), ['index.js']);
  const f = await call('GET', `/api/computers/vps/file?${q({ root: 'f1', path: 'index.js' })}`);
  assert.deepEqual([f.status, f.json.text, f.json.sha256], [200, 'console.log("hi")\n', sha('console.log("hi")\n')]);
  assert.deepEqual((({ status, type }) => [status, type])(await call('GET', `/api/computers/vps/file?${q({ root: 'f1', path: '../../secret.txt' })}`)), [400, 'outside_root']);
  assert.deepEqual((({ status, type }) => [status, type])(await call('GET', `/api/computers/vps/file?${q({ root: 'f1', path: path.join(tmp, 'secret.txt') })}`)), [400, 'outside_root']);
  assert.deepEqual((({ status, type }) => [status, type])(await call('GET', `/api/computers/vps/files?${q({ root: 'f9', path: '' })}`)), [404, 'no_root']);
  assert.deepEqual((({ status, type }) => [status, type])(await call('GET', `/api/computers/vps/file?${q({ root: 'f1', path: 'gone.js' })}`)), [404, 'not_found']);
  assert.equal((await call('GET', `/api/computers/vps/file?${q({ root: '../x', path: 'a' })}`)).status, 400);
  assert.equal((await call('GET', `/api/computers/vps/file?${q({ root: 'f1' })}`)).status, 400);
});

test('write: new files need no confirm, overwriting needs base_sha256 or confirm; conflicts, read-only, too large; audited', async () => {
  const created = await call('PUT', '/api/computers/vps/file', { root: 'f1', path: 'lib/new.js', text: 'new\n' });
  assert.equal(created.status, 200, created.text); assert.equal(created.json.sha256, sha('new\n'));
  const over = await call('PUT', '/api/computers/vps/file', { root: 'f1', path: 'index.js', text: 'blind\n' });
  assert.deepEqual([over.status, over.type], [400, 'confirm_required']);
  assert.equal(fs.readFileSync(path.join(app, 'index.js'), 'utf8'), 'console.log("hi")\n');
  const ok = await call('PUT', '/api/computers/vps/file', { root: 'f1', path: 'index.js', text: 'two\n', base_sha256: sha('console.log("hi")\n') });
  assert.equal(ok.status, 200, ok.text);
  fs.writeFileSync(path.join(app, 'index.js'), 'edited on the computer\n');
  const conflict = await call('PUT', '/api/computers/vps/file', { root: 'f1', path: 'index.js', text: 'three\n', base_sha256: sha('two\n') });
  assert.deepEqual([conflict.status, conflict.type, conflict.json.sha256], [409, 'changed', sha('edited on the computer\n')]);
  const forced = await call('PUT', '/api/computers/vps/file', { root: 'f1', path: 'index.js', text: 'forced\n', confirm: true });
  assert.equal(forced.status, 200);
  assert.equal(fs.readFileSync(path.join(app, 'index.js'), 'utf8'), 'forced\n');
  const exists = await call('PUT', '/api/computers/vps/file', { root: 'f1', path: 'index.js', text: 'x', create: true, confirm: true });
  assert.deepEqual([exists.status, exists.type], [409, 'exists']);
  const ro = await call('PUT', '/api/computers/vps/file', { root: 'f2', path: 'notes.md', text: 'no', confirm: true });
  assert.deepEqual([ro.status, ro.type], [403, 'read_only']);
  const big = await call('PUT', '/api/computers/vps/file', { root: 'f1', path: 'big.txt', text: 'a'.repeat(2 * 1024 * 1024 + 1) });
  assert.deepEqual([big.status, big.type], [413, 'too_large']);
  const rows = await auditRows('computer.files.write');
  assert.deepEqual(rows.map((r) => [r.target, r.details.root, r.details.path, r.details.size]), [['vps', 'f1', 'lib/new.js', 4], ['vps', 'f1', 'index.js', 4], ['vps', 'f1', 'index.js', 7]]);
  assert.ok(rows.every((r) => r.details.computer === 'vps' && !JSON.stringify(r.details).includes('forced')), 'no file text in the audit log');
});

test('run needs confirm:true, answers with the exit code and output, and is audited without the output', async () => {
  const no = await call('POST', '/api/computers/vps/run', { root: 'f1', cwd: '', command: 'touch ran' });
  assert.deepEqual([no.status, no.type], [400, 'confirm_required']);
  assert.ok(!fs.existsSync(path.join(app, 'ran')));
  const r = await call('POST', '/api/computers/vps/run', { root: 'f1', cwd: 'lib', command: 'echo output-text-123; pwd; exit 4', confirm: true });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual([r.json.code, r.json.timed_out, r.json.truncated], [4, false, false]);
  assert.match(r.json.output, /output-text-123\n.*\/src\/app\/lib\n/);
  const out = await call('POST', '/api/computers/vps/run', { root: 'f1', cwd: '..', command: 'true', confirm: true });
  assert.deepEqual([out.status, out.type], [400, 'outside_root']);
  const rows = await auditRows('computer.run');
  assert.equal(rows.length, 2);
  assert.deepEqual((({ computer, root, cwd, command, exit }) => ({ computer, root, cwd, command, exit }))(rows[0].details), { computer: 'vps', root: 'f1', cwd: 'lib', command: 'echo output-text-123; pwd; exit 4', exit: 4 });
  assert.equal(rows[1].details.failed, 'outside_root');
  assert.ok(!JSON.stringify(rows).includes('/src/app/lib'), 'the output is not in the audit log');
});

test('search, git status and diff go through; a folder outside git is 409 not_a_repo', async () => {
  const s = await call('POST', '/api/computers/vps/search', { root: 'f1', path: '', query: 'forced' });
  assert.equal(s.status, 200); assert.deepEqual(s.json.data.map((h) => [h.path, h.line]), [['index.js', 1]]);
  const g = await call('GET', `/api/computers/vps/git?${q({ root: 'f1', path: '' })}`);
  assert.deepEqual([g.status, g.type], [409, 'not_a_repo']);
  const { spawnSync } = require('child_process');
  if (spawnSync('git', ['--version']).status !== 0) return;
  const gg = (...a) => spawnSync('git', ['-c', 'user.email=t@e.st', '-c', 'user.name=T', ...a], { cwd: app });
  gg('init', '-q', '-b', 'main'); gg('add', '.'); gg('commit', '-qm', 'one');
  fs.writeFileSync(path.join(app, 'index.js'), 'changed\n');
  const st = await call('GET', `/api/computers/vps/git?${q({ root: 'f1', path: '' })}`);
  assert.equal(st.status, 200, st.text);
  assert.equal(st.json.branch, 'main'); assert.deepEqual(st.json.files, [{ path: 'index.js', index: '.', work: 'M' }]);
  const d = await call('GET', `/api/computers/vps/git/diff?${q({ root: 'f1', path: '', file: 'index.js', staged: '0' })}`);
  assert.equal(d.status, 200); assert.match(d.json.text, /-forced\n\+changed/);
});

test('a computer that goes away mid-request answers 502, not a hang', async () => {
  const pc = new WebSocket(`${base.replace('http', 'ws')}/node/connect`, { headers: { authorization: `Bearer ${await auth.createNodeToken('flaky')}` } });
  await new Promise((r) => pc.on('open', r));
  pc.send(JSON.stringify({ t: 'hello', name: 'flaky', version: '0.9.0', models: [], capabilities: { tools: ['pc_shell'], files: true, roots: [{ id: 'workspace', label: 'Workspace', write: true }] } }));
  await waitFor(() => nodes.list().some((n) => n.name === 'flaky' && n.capabilities.files));
  pc.on('message', (raw) => { if (JSON.parse(raw).t === 'files') pc.terminate(); });
  const r = await call('GET', `/api/computers/flaky/files?${q({ root: 'workspace', path: '' })}`);
  assert.deepEqual([r.status, r.type], [502, 'failed']);
});
