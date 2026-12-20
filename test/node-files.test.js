'use strict';
// A linked computer's folders, the computer side (docs/contracts.md section 34, node/engine/files.js): roots from
// engine.json, no escape through `..`, absolute paths or symlinks, read-only roots, the caps, the write conflict,
// git status and diff, run, and the folders list that only this computer edits. Real temporary folders, real git.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const F = require('../node/engine/files');

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-node-files-')));
const ws = path.join(tmp, 'work'); const app = path.join(tmp, 'app'); const docs = path.join(tmp, 'docs'); const secret = path.join(tmp, 'secret');
for (const d of [ws, app, docs, secret]) fs.mkdirSync(d, { recursive: true });
fs.writeFileSync(path.join(secret, 'key.txt'), 'top secret');
fs.writeFileSync(path.join(docs, 'readme.md'), 'read only\n');
let folders = [{ path: app, label: 'app' }, { path: path.join(tmp, 'missing') }, { path: docs, write: false }];
const running = new Set();
const files = F.createFiles({ wsReal: ws, getFolders: () => folders, sandbox: () => ({ kind: 'none' }), running });
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const op = (o, a) => files.handle(o, a);
async function code(o, a) { try { await op(o, a); } catch (e) { return e.code; } return 'ok'; }
// The frame form, as the engine answers Core.
const frame = (o, a) => new Promise((resolve) => files.onFrame({ id: 'x1', op: o, args: a }, resolve));
const haveGit = spawnSync('git', ['--version']).status === 0;

test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test('roots: the workspace first, then the folders in list order; a missing one keeps its id out of the list', async () => {
  assert.deepEqual(await op('roots'), [
    { id: 'workspace', label: 'Workspace', write: true },
    { id: 'f1', label: 'app', write: true },
    { id: 'f3', label: 'docs', write: false },
  ]);
  assert.equal(await code('list', { root: 'f2', path: '' }), 'no_root');
  assert.equal(await code('list', { root: 'nope', path: '' }), 'no_root');
  assert.equal(await code('list', { path: '' }), 'bad_args');
});

test('no escape: .., absolute paths and symlinks out of a root are refused as outside_root', async () => {
  fs.symlinkSync(secret, path.join(app, 'out-dir'));
  fs.symlinkSync(path.join(secret, 'key.txt'), path.join(app, 'out-file'));
  fs.symlinkSync(path.join(tmp, 'nowhere'), path.join(app, 'dangling'));
  fs.mkdirSync(path.join(app, 'src')); fs.writeFileSync(path.join(app, 'src', 'a.js'), 'x');
  fs.symlinkSync(path.join(app, 'src'), path.join(app, 'in-link')); // a link that stays inside is fine
  for (const [o, a] of [
    ['list', { root: 'f1', path: '..' }],
    ['list', { root: 'f1', path: '../secret' }],
    ['read', { root: 'f1', path: 'src/../../secret/key.txt' }],
    ['read', { root: 'f1', path: path.join(secret, 'key.txt') }],
    ['read', { root: 'f1', path: '/etc/passwd' }],
    ['list', { root: 'f1', path: 'out-dir' }],
    ['read', { root: 'f1', path: 'out-dir/key.txt' }],
    ['read', { root: 'f1', path: 'out-file' }],
    ['write', { root: 'f1', path: 'out-dir/new.txt', text: 'x' }],
    ['write', { root: 'f1', path: 'out-file', text: 'x' }],
    ['write', { root: 'f1', path: 'dangling', text: 'x' }],
    ['write', { root: 'f1', path: '../secret/new.txt', text: 'x' }],
    ['search', { root: 'f1', path: 'out-dir', query: 'secret' }],
    ['run', { root: 'f1', cwd: 'out-dir', command: 'true' }],
    ['run', { root: 'f1', cwd: '..', command: 'true' }],
  ]) assert.equal(await code(o, a), 'outside_root', `${o} ${JSON.stringify(a)}`);
  assert.equal(fs.readFileSync(path.join(secret, 'key.txt'), 'utf8'), 'top secret');
  assert.ok(!fs.existsSync(path.join(secret, 'new.txt')));
  assert.equal((await op('read', { root: 'f1', path: 'in-link/a.js' })).text, 'x');
  // Searching the root never follows the links out of it.
  assert.deepEqual(await op('search', { root: 'f1', path: '', query: 'secret' }), []);
  const f = await frame('read', { root: 'f1', path: '../secret/key.txt' });
  assert.deepEqual([f.t, f.id, f.ok, f.code], ['files_result', 'x1', false, 'outside_root']);
});

test('list: folders first, then by name; entries carry dir, size and mtime; capped at 2000', async () => {
  const d = path.join(ws, 'many'); fs.mkdirSync(d);
  fs.mkdirSync(path.join(d, 'zdir')); fs.writeFileSync(path.join(d, 'B.txt'), 'bb'); fs.writeFileSync(path.join(d, 'a.txt'), 'a');
  const r = await op('list', { root: 'workspace', path: 'many' });
  assert.equal(r.path, 'many');
  assert.deepEqual(r.entries.map((e) => [e.name, e.dir, e.size]), [['zdir', true, 0], ['a.txt', false, 1], ['B.txt', false, 2]]);
  assert.equal(typeof r.entries[0].mtime_ms, 'number');
  assert.equal(r.truncated, false);
  for (let i = 0; i < 2005; i++) fs.writeFileSync(path.join(d, `f${i}`), '');
  const big = await op('list', { root: 'workspace', path: './many' });
  assert.equal(big.entries.length, F.LIST_CAP); assert.equal(big.truncated, true);
  assert.equal((await op('list', { root: 'workspace', path: '' })).path, '');
  assert.equal(await code('list', { root: 'workspace', path: 'many/a.txt' }), 'bad_args');
  assert.equal(await code('list', { root: 'workspace', path: 'nope' }), 'not_found');
});

test('read: text with sha256; binary and non-UTF-8 as binary; over 2 MB as text null, not an error', async () => {
  fs.writeFileSync(path.join(ws, 't.txt'), 'héllo\n');
  const t = await op('read', { root: 'workspace', path: 't.txt' });
  assert.deepEqual([t.path, t.text, t.binary, t.size, t.sha256], ['t.txt', 'héllo\n', false, 7, sha('héllo\n')]);
  fs.writeFileSync(path.join(ws, 'nul.bin'), Buffer.from([1, 2, 0, 3]));
  assert.deepEqual((({ text, binary }) => [text, binary])(await op('read', { root: 'workspace', path: 'nul.bin' })), [null, true]);
  fs.writeFileSync(path.join(ws, 'latin1.txt'), Buffer.from([0x63, 0x61, 0x66, 0xe9]));
  assert.deepEqual((({ text, binary }) => [text, binary])(await op('read', { root: 'workspace', path: 'latin1.txt' })), [null, true]);
  fs.writeFileSync(path.join(ws, 'big.txt'), 'a'.repeat(F.READ_CAP + 1));
  const big = await op('read', { root: 'workspace', path: 'big.txt' });
  assert.deepEqual([big.text, big.binary, big.size], [null, false, F.READ_CAP + 1]);
  assert.equal(big.sha256, sha('a'.repeat(F.READ_CAP + 1)));
  assert.equal(await code('read', { root: 'workspace', path: 'many' }), 'bad_args');
  assert.equal(await code('read', { root: 'workspace', path: 'missing.txt' }), 'not_found');
});

test('write: creates folders, conflicts on a changed base, create-only, read-only roots, 2 MB cap', async () => {
  const w = await op('write', { root: 'f1', path: 'new/dir/x.txt', text: 'one' });
  assert.deepEqual([w.path, w.size, w.sha256], ['new/dir/x.txt', 3, sha('one')]);
  assert.equal(fs.readFileSync(path.join(app, 'new/dir/x.txt'), 'utf8'), 'one');
  // Saved from what you opened: fine. Changed since: changed, with the file's sha256 now, and nothing written.
  await op('write', { root: 'f1', path: 'new/dir/x.txt', text: 'two', base_sha256: sha('one') });
  fs.writeFileSync(path.join(app, 'new/dir/x.txt'), 'changed elsewhere');
  const f = await frame('write', { root: 'f1', path: 'new/dir/x.txt', text: 'three', base_sha256: sha('two') });
  assert.deepEqual([f.ok, f.code, f.result.sha256], [false, 'changed', sha('changed elsewhere')]);
  assert.equal(fs.readFileSync(path.join(app, 'new/dir/x.txt'), 'utf8'), 'changed elsewhere');
  fs.rmSync(path.join(app, 'new/dir/x.txt'));
  assert.equal(await code('write', { root: 'f1', path: 'new/dir/x.txt', text: 'x', base_sha256: sha('two') }), 'changed');
  await op('write', { root: 'f1', path: 'c.txt', text: 'c', create: true });
  assert.equal(await code('write', { root: 'f1', path: 'c.txt', text: 'again', create: true }), 'exists');
  assert.equal(await code('write', { root: 'f3', path: 'readme.md', text: 'no' }), 'read_only');
  assert.equal(await code('write', { root: 'f3', path: 'new.md', text: 'no' }), 'read_only');
  assert.equal(fs.readFileSync(path.join(docs, 'readme.md'), 'utf8'), 'read only\n');
  assert.equal(await code('write', { root: 'f1', path: 'huge.txt', text: 'a'.repeat(F.WRITE_CAP + 1) }), 'too_large');
  assert.ok(!fs.existsSync(path.join(app, 'huge.txt')));
  assert.equal(await code('write', { root: 'f1', path: 'new', text: 'x' }), 'bad_args'); // a folder
  assert.equal(await code('write', { root: 'f1', path: '', text: 'x' }), 'bad_args');
  assert.equal(await code('write', { root: 'f1', path: 'x.txt', text: 5 }), 'bad_args');
  // Reading a read-only root works.
  assert.equal((await op('read', { root: 'f3', path: 'readme.md' })).text, 'read only\n');
});

test('search: hits relative to the root, the remote search rules', async () => {
  fs.mkdirSync(path.join(app, 'lib'), { recursive: true });
  fs.writeFileSync(path.join(app, 'lib', 'm.js'), 'const needle = 1;\nNeedle again\n');
  fs.writeFileSync(path.join(app, '.hidden.js'), 'needle hidden');
  const hits = await op('search', { root: 'f1', path: 'lib', query: 'needle', case_sensitive: true, max: 10 });
  assert.deepEqual(hits, [{ path: 'lib/m.js', line: 1, col: 7, text: 'const needle = 1;' }]);
  const all = await op('search', { root: 'f1', path: '', query: 'needle', max: 10 });
  assert.deepEqual(all.map((h) => `${h.path}:${h.line}`), ['lib/m.js:1', 'lib/m.js:2']);
  assert.deepEqual(await op('search', { root: 'f1', path: '', query: '' }), []);
});

test('git status and diff in a root inside a repository: paths relative to the root, only under it', { skip: !haveGit && 'git missing' }, async () => {
  const repo = path.join(tmp, 'repo'); const sub = path.join(repo, 'site');
  fs.mkdirSync(sub, { recursive: true });
  const g = (...a) => { const r = spawnSync('git', ['-c', 'user.email=t@e.st', '-c', 'user.name=T', ...a], { cwd: repo, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout; };
  g('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(sub, 'index.html'), '<p>one</p>\n'); fs.writeFileSync(path.join(repo, 'outside.txt'), 'outside\n');
  g('add', '.'); g('commit', '-qm', 'one');
  fs.writeFileSync(path.join(sub, 'index.html'), '<p>two</p>\n'); fs.writeFileSync(path.join(repo, 'outside.txt'), 'changed\n');
  fs.writeFileSync(path.join(sub, 'new file.css'), 'body{}\n'); fs.writeFileSync(path.join(sub, 'staged.js'), 'x\n'); g('add', 'site/staged.js');
  folders = [...folders, { path: sub, label: 'site' }]; // f4
  const st = await op('git_status', { root: 'f4', path: '' });
  assert.equal(st.branch, 'main'); assert.equal(st.upstream, null); assert.deepEqual([st.ahead, st.behind], [0, 0]);
  assert.deepEqual(st.files.map((f) => [f.path, f.index, f.work]).sort(), [['index.html', '.', 'M'], ['new file.css', '?', '?'], ['staged.js', 'A', '.']]);
  const d = await op('git_diff', { root: 'f4', path: '', file: 'index.html' });
  assert.match(d.text, /-<p>one<\/p>\n\+<p>two<\/p>/); assert.equal(d.truncated, false);
  assert.match((await op('git_diff', { root: 'f4', path: '', file: 'staged.js', staged: true })).text, /\+x/);
  assert.match((await op('git_diff', { root: 'f4', path: '', file: 'new file.css' })).text, /\+body\{\}/);
  assert.equal(await code('git_diff', { root: 'f4', path: '', file: '../outside.txt' }), 'outside_root');
  // Diffs are capped at 200 KB.
  fs.writeFileSync(path.join(sub, 'index.html'), 'y\n'.repeat(200000));
  const capped = await op('git_diff', { root: 'f4', path: '', file: 'index.html' });
  assert.equal(capped.truncated, true); assert.ok(Buffer.byteLength(capped.text) <= F.DIFF_CAP);
  assert.equal(await code('git_status', { root: 'f1', path: '' }), 'not_a_repo');
  folders = folders.slice(0, 3);
});

test('run: in a folder of the root, exit code and output, 100 KB cap, timeout, read-only roots need the sandbox', async () => {
  const r = await op('run', { root: 'f1', cwd: 'lib', command: 'pwd; echo err >&2; exit 3' });
  assert.equal(r.code, 3); assert.equal(r.timed_out, false); assert.equal(r.truncated, false);
  assert.match(r.output, new RegExp(`${path.join(app, 'lib')}\n`)); assert.match(r.output, /err/);
  const big = await op('run', { root: 'workspace', cwd: '', command: 'head -c 300000 /dev/zero | tr "\\0" a' });
  assert.equal(big.truncated, true); assert.equal(big.output.length, F.RUN_OUTPUT_CAP);
  const slow = await op('run', { root: 'workspace', command: 'sleep 5', timeout_s: 1 });
  assert.deepEqual([slow.timed_out, slow.code], [true, null]);
  assert.equal(running.size, 0);
  assert.equal(await code('run', { root: 'f3', command: 'touch x' }), 'read_only');
  assert.ok(!fs.existsSync(path.join(docs, 'x')));
  assert.equal(await code('run', { root: 'f1', command: '  ' }), 'bad_args');
  const broken = F.createFiles({ wsReal: ws, getFolders: () => [], sandbox: () => ({ kind: 'broken' }) });
  await assert.rejects(broken.handle('run', { root: 'workspace', command: 'true' }), (e) => e.code === 'failed');
  assert.equal(await code('nope', {}), 'bad_args');
});

test('the folders list: add, keep the place on change, remove; refuses the whole disk and home', () => {
  let cfg = {};
  const read = () => cfg; const write = (patch) => { cfg = { ...cfg, ...patch }; return cfg; };
  F.foldersAdd(read, write, app, { label: 'app' });
  F.foldersAdd(read, write, docs, { readOnly: true });
  assert.deepEqual(F.foldersList(read), [{ path: app, label: 'app', write: true }, { path: docs, label: null, write: false }]);
  F.foldersAdd(read, write, app, { readOnly: true });
  assert.deepEqual(F.foldersList(read).map((f) => [f.path, f.write]), [[app, false], [docs, false]]);
  F.foldersRemove(read, write, app);
  assert.deepEqual(F.foldersList(read).map((f) => f.path), [docs]);
  assert.throws(() => F.foldersAdd(read, write, '/'), /whole disk/);
  assert.throws(() => F.foldersAdd(read, write, os.homedir()), /home folder/);
  assert.throws(() => F.foldersAdd(read, write, path.join(tmp, 'nope')), /does not exist/);
  assert.throws(() => F.foldersRemove(read, write, app), /not in the list/);
});

test('the engine announces files and roots with tools on, and nothing with tools off', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'node', 'teknik-engine.js'), 'utf8');
  assert.match(src, /files: !!cfg\.tools,\s*\n\s*roots: cfg\.tools \? files\.roots\(\) : \[\]/);
  assert.match(src, /msg\.t === 'files'\) handleFiles\(msg\)/);
});
