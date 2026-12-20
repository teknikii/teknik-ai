'use strict';
// `teknik remote --stdio` (WP-R3a, docs/contracts.md section 33): conformance with the desktop's Rust commands in
// desktop/src-tauri/src/code/*.rs. The check_name and git_check_args cases are the ones from their `cargo test`.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { PassThrough } = require('stream');
const { spawn, execFileSync } = require('child_process');

const { runStdio, SENTINEL } = require('../packages/cli/remote/stdio');
const { gitCheckArgs } = require('../packages/cli/remote/git');
const { MAX_LINE } = require('../packages/cli/remote/rpc');

const FAKE_LSP = path.join(__dirname, 'fixtures', 'fake-lsp.js');
const tmp = (tag) => fs.mkdtempSync(path.join(os.tmpdir(), `teknik-remote-${tag}-`));
// A HOME with no git config, so the machine's own global excludes never leak in.
const cleanEnv = (extra = {}) => {
  const home = tmp('home');
  return { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: path.join(home, '.config'), GIT_CONFIG_NOSYSTEM: '1', ...extra };
};

// A client on a pair of in-memory streams, talking to runStdio directly.
function client(env = cleanEnv()) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let raw = '';
  let sentinelSeen = null;
  let buf = '';
  const waiting = new Map();
  const notes = [];
  const noteWaiters = [];
  stdout.on('data', (b) => {
    const s = b.toString('utf8');
    raw += s;
    buf += s;
    if (sentinelSeen === null) {
      if (buf.length < SENTINEL.length) return;
      sentinelSeen = buf.slice(0, SENTINEL.length);
      buf = buf.slice(SENTINEL.length);
    }
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
      const msg = JSON.parse(line);
      if (msg.method) {
        notes.push(msg);
        for (const w of noteWaiters.splice(0)) w();
      } else if (waiting.has(msg.id)) { waiting.get(msg.id)(msg); waiting.delete(msg.id); } else notes.push(msg);
    }
  });
  let next = 0;
  const done = runStdio({ stdin, stdout, stderr, env, version: '9.9.9' });
  const send = (obj) => stdin.write(`${JSON.stringify(obj)}\n`);
  const request = (method, params) => {
    const id = ++next;
    const p = new Promise((r) => waiting.set(id, r));
    send({ jsonrpc: '2.0', id, method, params });
    return p;
  };
  const call = async (method, params) => {
    const m = await request(method, params);
    if (m.error) { const e = new Error(m.error.message); e.code = m.error.code; throw e; }
    return m.result;
  };
  const waitNote = async (pred, ms = 5000) => {
    const t0 = Date.now();
    for (;;) {
      const i = notes.findIndex(pred);
      if (i >= 0) return notes.splice(i, 1)[0];
      if (Date.now() - t0 > ms) throw new Error(`no notification; have ${JSON.stringify(notes)}`);
      await new Promise((r) => { noteWaiters.push(r); setTimeout(r, 50); });
    }
  };
  return { stdin, stdout, stderr, request, call, send, done, notes, waitNote, raw: () => raw, sentinel: () => sentinelSeen, nextId: () => ++next, waiting };
}
const rejects = (p, message, code = -32000) => assert.rejects(p, (e) => { assert.equal(e.message, message); assert.equal(e.code, code); return true; });

test('sentinel first, then hello; stdin EOF ends with 0', async () => {
  const c = client();
  const hello = await c.call('hello', { client: 'teknik-desktop', version: '1.0.0', protocol: 1 });
  assert.equal(c.sentinel(), '\x1eTEKNIK RPC 1\n');
  assert.ok(c.raw().startsWith('\x1eTEKNIK RPC 1\n{'));
  assert.deepEqual(hello, {
    protocol: 1, version: '9.9.9', platform: process.platform, hostname: os.hostname(), home: os.homedir(),
    features: { fs: true, search: true, git: true, lsp: true, pty: false },
  });
  c.stdin.end();
  assert.equal(await c.done, 0);
});

test('errors: unknown method -32601, bad params -32602, not JSON -32700, notifications get no answer', async () => {
  const c = client();
  await rejects(c.call('pty.spawn', {}), 'unknown method pty.spawn', -32601);
  await assert.rejects(c.call('fs.listDir', {}), (e) => e.code === -32602);
  await assert.rejects(c.call('fs.listDir', { dir: 5 }), (e) => e.code === -32602);
  await assert.rejects(c.call('search', { root: '/', query: 'x', caseSensitive: 'no', max: 5 }), (e) => e.code === -32602);
  await assert.rejects(c.call('search', { root: '/', query: 'x', caseSensitive: false, max: -1 }), (e) => e.code === -32602);
  await assert.rejects(c.call('git.run', { cwd: '/', args: ['status', 3] }), (e) => e.code === -32602);
  c.stdin.write('this is not json\n');
  c.send({ jsonrpc: '2.0', method: 'fs.listDir', params: { dir: '/' } }); // a notification: no reply
  const after = await c.request('hello', {});
  assert.ok(after.result);
  const parseErr = c.notes.find((m) => m.error);
  assert.deepEqual(parseErr, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } });
  assert.equal(c.notes.length, 1, 'the notification was not answered');
  await c.call('shutdown', {});
  assert.equal(await c.done, 0);
});

test('fs.listDir: folders first (symlinks to folders count), then by lowercased name; OS errors as Rust prints them', async () => {
  const d = tmp('ls');
  fs.writeFileSync(path.join(d, 'B.txt'), '');
  fs.writeFileSync(path.join(d, 'a.txt'), '');
  fs.mkdirSync(path.join(d, 'Zdir'));
  fs.mkdirSync(path.join(d, 'cdir'));
  fs.symlinkSync(path.join(d, 'cdir'), path.join(d, 'link'));
  fs.symlinkSync(path.join(d, 'nowhere'), path.join(d, 'dangling'));
  const c = client();
  const list = await c.call('fs.listDir', { dir: d });
  assert.deepEqual(list.map((e) => [e.name, e.dir]), [['cdir', true], ['link', true], ['Zdir', true], ['a.txt', false], ['B.txt', false], ['dangling', false]]);
  assert.equal(list[0].path, `${d}/cdir`);
  // Rust joins without normalising: a trailing slash stays single.
  assert.equal((await c.call('fs.listDir', { dir: `${d}/` }))[0].path, `${d}/cdir`);
  await rejects(c.call('fs.listDir', { dir: path.join(d, 'missing') }), 'No such file or directory (os error 2)');
  await rejects(c.call('fs.listDir', { dir: path.join(d, 'a.txt') }), 'Not a directory (os error 20)');
  c.stdin.end(); await c.done;
});

test('fs.readFile / writeFile: text, the 20 MB and not-UTF-8 messages, a BOM kept', async () => {
  const d = tmp('read');
  const c = client();
  const f = path.join(d, 'x.txt');
  assert.equal(await c.call('fs.writeFile', { path: f, text: 'héllo\n' }), null);
  assert.equal(await c.call('fs.readFile', { path: f }), 'héllo\n');
  fs.writeFileSync(path.join(d, 'bom.txt'), Buffer.from([0xef, 0xbb, 0xbf, 0x61]));
  assert.equal(await c.call('fs.readFile', { path: path.join(d, 'bom.txt') }), '\ufeffa');
  fs.writeFileSync(path.join(d, 'bin'), Buffer.from([0x61, 0xff, 0xfe]));
  await rejects(c.call('fs.readFile', { path: path.join(d, 'bin') }), 'This file is not text (or not UTF-8), so it cannot be opened here.');
  const big = path.join(d, 'big');
  fs.writeFileSync(big, ''); fs.truncateSync(big, 20 * 1024 * 1024 + 1);
  await rejects(c.call('fs.readFile', { path: big }), 'This file is too large to open in the editor (over 20 MB).');
  const edge = path.join(d, 'edge');
  fs.writeFileSync(edge, ''); fs.truncateSync(edge, 20 * 1024 * 1024); // exactly 20 MB opens (NULs are valid UTF-8)
  assert.equal((await c.call('fs.readFile', { path: edge })).length, 20 * 1024 * 1024);
  await rejects(c.call('fs.readFile', { path: path.join(d, 'nope') }), 'No such file or directory (os error 2)');
  await rejects(c.call('fs.readFile', { path: d }), 'Is a directory (os error 21)');
  c.stdin.end(); await c.done;
});

test('names: check_name cases from fs.rs, create is exclusive, rename stays in the folder', async () => {
  const d = tmp('names');
  const c = client();
  for (const n of ['a.txt', 'src', ' notes.md ', '.gitignore', '..hidden', 'a..b']) {
    const made = await c.call(n === 'src' ? 'fs.createDir' : 'fs.createFile', { dir: d, name: n });
    assert.equal(made, `${d}/${n.trim()}`, `${JSON.stringify(n)} should pass`);
  }
  for (const n of ['', '   ', '.', '..', ' .. ', 'a/b', '../x', 'a\\b', '..\\x', '/', '\\']) {
    await rejects(c.call('fs.createFile', { dir: d, name: n }), `"${n}" is not a valid name`);
  }
  await rejects(c.call('fs.createFile', { dir: d, name: '../escape.txt' }), '"../escape.txt" is not a valid name');
  await rejects(c.call('fs.createDir', { dir: d, name: '..' }), '".." is not a valid name');
  const made = await c.call('fs.createFile', { dir: d, name: 'ok.txt' });
  await rejects(c.call('fs.createFile', { dir: d, name: ' ok.txt ' }), 'ok.txt already exists');
  await rejects(c.call('fs.createDir', { dir: d, name: 'ok.txt' }), 'ok.txt already exists');
  await rejects(c.call('fs.rename', { path: made, newName: '../moved.txt' }), '"../moved.txt" is not a valid name');
  await rejects(c.call('fs.rename', { path: made, newName: 'a.txt' }), 'a.txt already exists');
  const moved = await c.call('fs.rename', { path: made, newName: ' moved.txt' });
  assert.equal(moved, `${d}/moved.txt`);
  assert.ok(fs.existsSync(moved) && !fs.existsSync(made));
  await rejects(c.call('fs.rename', { path: '/', newName: 'x' }), 'cannot rename this path');
  await rejects(c.call('fs.createFile', { dir: path.join(d, 'missing'), name: 'x' }), 'No such file or directory (os error 2)');
  c.stdin.end(); await c.done;
});

test('fs.remove: folders recursively, a symlink is removed and never followed', async () => {
  const d = tmp('rm');
  const target = tmp('rm-target');
  fs.writeFileSync(path.join(target, 'keep.txt'), 'keep');
  fs.symlinkSync(target, path.join(d, 'link'));
  fs.mkdirSync(path.join(d, 'tree', 'deep'), { recursive: true });
  fs.writeFileSync(path.join(d, 'tree', 'deep', 'f'), 'x');
  const c = client();
  assert.equal(await c.call('fs.remove', { path: path.join(d, 'link') }), null);
  assert.ok(fs.existsSync(path.join(target, 'keep.txt')), 'the link target is untouched');
  assert.equal(await c.call('fs.remove', { path: path.join(d, 'tree') }), null);
  assert.deepEqual(fs.readdirSync(d), []);
  await rejects(c.call('fs.remove', { path: path.join(d, 'tree') }), 'No such file or directory (os error 2)');
  c.stdin.end(); await c.done;
});

test('git: git_check_args cases from git.rs, the exact messages', async () => {
  const v = (...a) => a;
  for (const a of [v('status', '--porcelain=v1'), v('diff', '--', 'src/main.js'), v('add', '--', 'a.txt'), v('commit', '-m', 'message'),
    v('switch', 'feature'), v('switch', '--', 'feature'), v('rev-parse', '--abbrev-ref', 'HEAD')]) {
    assert.doesNotThrow(() => gitCheckArgs(a), `${a} should pass`);
  }
  for (const a of [v(), v('push'), v('config', 'core.hooksPath', 'x'), v('-c', 'x=y', 'status'), v('clone', 'url'), v('--exec-path')]) {
    assert.throws(() => gitCheckArgs(a), `${a} should fail`);
  }
  const c = client();
  const d = tmp('gitmsg');
  await rejects(c.call('git.run', { cwd: d, args: [] }), 'no git command');
  await rejects(c.call('git.run', { cwd: d, args: ['push'] }), 'git push is not allowed here');
  await rejects(c.call('git.run', { cwd: d, args: ['-c', 'x=y', 'status'] }), 'git -c is not allowed here');
  await rejects(c.call('git.run', { cwd: d, args: ['status', 'a\0b'] }), 'bad argument');
  for (const a of [['switch', '--orphan', 'x'], ['switch', '-c', 'x'], ['switch', '--detach']]) {
    await rejects(c.call('git.run', { cwd: d, args: a }), 'bad branch name');
  }
  c.stdin.end(); await c.done;
});

test('git.run: -c options first, prompts and optional locks off, stdin closed, lossy output; missing git', async () => {
  const bin = tmp('fakegit');
  const rec = path.join(bin, 'rec.json');
  fs.writeFileSync(path.join(bin, 'git'), `#!${process.execPath}
const fs = require('fs');
let stdin = 'open';
try { stdin = fs.readFileSync(0).length ? 'data' : 'empty'; } catch (e) { stdin = e.code; }
fs.writeFileSync(${JSON.stringify(rec)}, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), prompt: process.env.GIT_TERMINAL_PROMPT, locks: process.env.GIT_OPTIONAL_LOCKS, stdin }));
process.stdout.write(Buffer.from([0x6f, 0x6b, 0xff, 0x0a]));
process.stderr.write('warn\\n');
process.exit(3);
`, { mode: 0o755 });
  const cwd = tmp('gitcwd');
  const c = client(cleanEnv({ PATH: `${bin}:${process.env.PATH}` }));
  const out = await c.call('git.run', { cwd, args: ['status', '--porcelain=v1'] });
  assert.deepEqual(out, { code: 3, stdout: 'ok\ufffd\n', stderr: 'warn\n' });
  const r = JSON.parse(fs.readFileSync(rec, 'utf8'));
  assert.deepEqual(r.argv, ['-c', 'core.quotepath=off', '-c', 'color.ui=false', 'status', '--porcelain=v1']);
  assert.equal(fs.realpathSync(r.cwd), fs.realpathSync(cwd));
  assert.equal(r.prompt, '0'); assert.equal(r.locks, '0');
  assert.equal(r.stdin, 'empty');
  c.stdin.end(); await c.done;
  const c2 = client(cleanEnv({ PATH: tmp('empty-path') }));
  await rejects(c2.call('git.run', { cwd, args: ['status'] }), 'git is not installed');
  c2.stdin.end(); await c2.done;
});

test('git.run with the real git in a repository', async () => {
  const d = tmp('realgit');
  execFileSync('git', ['init', '-q', d]);
  fs.writeFileSync(path.join(d, 'ünïcode.txt'), 'x');
  const c = client();
  const out = await c.call('git.run', { cwd: d, args: ['status', '--porcelain=v1'] });
  assert.equal(out.code, 0);
  assert.equal(out.stdout, '?? ünïcode.txt\n', 'core.quotepath=off keeps the name readable');
  c.stdin.end(); await c.done;
});

// ---------- search

function writeTree(root, files) {
  for (const [rel, body] of Object.entries(files)) {
    const f = path.join(root, rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, body);
  }
}
const hitFiles = (hits, root) => [...new Set(hits.map((h) => path.relative(root, h.path)))].sort();

test('search outside a git repo: .gitignore does not apply, .ignore does, hidden skipped, symlinks not followed', async () => {
  const d = tmp('s-nogit');
  writeTree(d, {
    '.gitignore': 'ignored-by-git.txt\n',
    '.ignore': 'ignored-by-ignore.txt\n',
    'ignored-by-git.txt': 'needle\n',
    'ignored-by-ignore.txt': 'needle\n',
    'plain.txt': 'needle\n',
    '.hidden.txt': 'needle\n',
    '.hdir/in.txt': 'needle\n',
    'sub/deep.txt': 'needle\n',
  });
  fs.symlinkSync(path.join(d, 'plain.txt'), path.join(d, 'link.txt'));
  fs.symlinkSync(path.join(d, 'sub'), path.join(d, 'linkdir'));
  const c = client();
  const hits = await c.call('search', { root: d, query: 'needle', caseSensitive: false, max: 100 });
  assert.deepEqual(hitFiles(hits, d), ['ignored-by-git.txt', 'plain.txt', 'sub/deep.txt']);
  c.stdin.end(); await c.done;
});

test('search inside a git repo: .gitignore (also from above the root), info/exclude, global excludes, whitelists', async () => {
  const outer = tmp('s-git');
  const d = path.join(outer, 'repo');
  fs.mkdirSync(d);
  execFileSync('git', ['init', '-q', d]);
  writeTree(outer, { '.gitignore': 'outside-rule.txt\n', 'outside.txt': 'needle\n' });
  writeTree(d, {
    '.gitignore': 'build/\n*.log\n!keep.log\n/rooted.txt\n!.env\nlogs/\n',
    'logs': 'needle\n', // a file: the folder-only rule logs/ does not match it
    'build/out.txt': 'needle\n',
    'a.log': 'needle\n',
    'keep.log': 'needle\n',
    'rooted.txt': 'needle\n',
    'src/rooted.txt': 'needle\n',
    'src/.gitignore': 'local.txt\n',
    'src/local.txt': 'needle\n',
    'local.txt': 'needle\n',
    'outside-rule.txt': 'needle\n',
    'excluded.txt': 'needle\n',
    'global.txt': 'needle\n',
    '.env': 'needle\n',
    'src/main.js': 'needle\n',
  });
  fs.appendFileSync(path.join(d, '.git', 'info', 'exclude'), 'excluded.txt\n');
  const env = cleanEnv();
  writeTree(env.HOME, { '.config/git/ignore': 'global.txt\n' });
  const c = client(env);
  const hits = await c.call('search', { root: d, query: 'NEEDLE', caseSensitive: false, max: 100 });
  assert.deepEqual(hitFiles(hits, d), ['.env', 'keep.log', 'local.txt', 'logs', 'outside-rule.txt', 'src/main.js', 'src/rooted.txt']);
  // Searching a subfolder still uses the repository's .gitignore above it.
  const sub = await c.call('search', { root: path.join(d, 'src'), query: 'needle', caseSensitive: false, max: 100 });
  assert.deepEqual(hitFiles(sub, path.join(d, 'src')), ['main.js', 'rooted.txt']);
  // ~/.gitconfig core.excludesFile wins over the default file.
  writeTree(env.HOME, { '.gitconfig': '[core]\n\texcludesFile = ~/my-ignore\n', 'my-ignore': 'src/\n' });
  const g2 = await c.call('search', { root: d, query: 'needle', caseSensitive: false, max: 100 });
  assert.deepEqual(hitFiles(g2, d), ['.env', 'global.txt', 'keep.log', 'local.txt', 'logs', 'outside-rule.txt']);
  c.stdin.end(); await c.done;
});

test('search hits: empty query [], one hit per line, col in characters, 300-character text, case, CRLF, binary and size skips, max', async () => {
  const d = tmp('s-hits');
  writeTree(d, {
    'a.txt': 'héllo NEEDLE needle\r\nno\nneedle\n',
    'long.txt': `${'é'.repeat(400)}needle\n`,
    'bin.dat': Buffer.concat([Buffer.from('needle\n'), Buffer.from([0])]),
    'lateNul.dat': Buffer.concat([Buffer.alloc(8000, 0x61), Buffer.from([0]), Buffer.from('needle')]),
  });
  const big = path.join(d, 'big.txt');
  fs.writeFileSync(big, `needle\n${'x'.repeat(2 * 1024 * 1024)}`);
  const c = client();
  assert.deepEqual(await c.call('search', { root: d, query: '', caseSensitive: false, max: 100 }), []);
  const hits = await c.call('search', { root: d, query: 'needle', caseSensitive: false, max: 100 });
  const a = hits.filter((h) => h.path === path.join(d, 'a.txt'));
  assert.deepEqual(a, [
    { path: path.join(d, 'a.txt'), line: 1, col: 7, text: 'héllo NEEDLE needle' },
    { path: path.join(d, 'a.txt'), line: 3, col: 1, text: 'needle' },
  ]);
  const long = hits.find((h) => h.path.endsWith('long.txt'));
  assert.equal(long.col, 401);
  assert.equal(Array.from(long.text).length, 300);
  assert.ok(hits.some((h) => h.path.endsWith('lateNul.dat')), 'a NUL after the first 8000 bytes is text');
  assert.ok(!hits.some((h) => h.path.endsWith('bin.dat') || h.path.endsWith('big.txt')));
  const cs = await c.call('search', { root: d, query: 'NEEDLE', caseSensitive: true, max: 100 });
  assert.deepEqual(cs.map((h) => [path.basename(h.path), h.line, h.col]), [['a.txt', 1, 7]]);
  assert.equal((await c.call('search', { root: d, query: 'needle', caseSensitive: false, max: 1 })).length, 1);
  assert.deepEqual(await c.call('search', { root: d, query: 'needle', caseSensitive: false, max: 0 }), []);
  assert.deepEqual(await c.call('search', { root: path.join(d, 'missing'), query: 'needle', caseSensitive: false, max: 5 }), []);
  c.stdin.end(); await c.done;
});

test('search: max is capped at 10000', async () => {
  const d = tmp('s-cap');
  writeTree(d, { 'many.txt': 'needle\n'.repeat(10050) });
  const c = client();
  assert.equal((await c.call('search', { root: d, query: 'needle', caseSensitive: false, max: 50000 })).length, 10000);
  c.stdin.end(); await c.done;
});

test('search: $/cancel answers with the hits found so far', async () => {
  const d = tmp('s-cancel');
  const files = {};
  for (let i = 0; i < 3000; i++) files[`d${i % 30}/f${i}.txt`] = 'needle\n';
  writeTree(d, files);
  const c = client();
  const full = await c.call('search', { root: d, query: 'needle', caseSensitive: false, max: 10000 });
  assert.equal(full.length, 3000);
  const id = c.nextId();
  const p = new Promise((r) => c.waiting.set(id, r));
  c.send({ jsonrpc: '2.0', id, method: 'search', params: { root: d, query: 'needle', caseSensitive: false, max: 10000 } });
  setTimeout(() => c.send({ jsonrpc: '2.0', method: '$/cancel', params: { id } }), 5);
  const res = await p;
  assert.ok(Array.isArray(res.result), 'answers with a result, not an error');
  assert.ok(res.result.length < 3000, `cancelled early (${res.result.length})`);
  c.stdin.end(); await c.done;
});

// ---------- language servers

test('lsp: framing round trip, header-only blocks skipped, exact errors, stop gives lsp.exit', async () => {
  const c = client();
  const id = await c.call('lsp.start', { command: process.execPath, args: [FAKE_LSP], cwd: os.tmpdir() });
  assert.equal(id, 1);
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { text: 'é ünïcode' } });
  assert.equal(await c.call('lsp.send', { id, message: body }), null);
  const got = await c.waitNote((m) => m.method === 'lsp.message');
  assert.deepEqual(got.params, { id, message: JSON.stringify({ echo: body }) });
  await c.call('lsp.send', { id, message: 'second' });
  assert.equal((await c.waitNote((m) => m.method === 'lsp.message')).params.message, '{"echo":"second"}');
  await rejects(c.call('lsp.send', { id: 99, message: 'x' }), 'language server is not running');
  await rejects(c.call('lsp.start', { command: 'teknik-no-such-server', args: [] }), 'could not start teknik-no-such-server: No such file or directory (os error 2)');
  assert.equal(await c.call('lsp.stop', { id }), null);
  assert.deepEqual((await c.waitNote((m) => m.method === 'lsp.exit')).params, { id });
  await rejects(c.call('lsp.send', { id, message: 'x' }), 'language server is not running');
  assert.equal(await c.call('lsp.stop', { id: 42 }), null);
  // A server that exits by itself reports lsp.exit too.
  const id2 = await c.call('lsp.start', { command: process.execPath, args: [FAKE_LSP] });
  assert.equal(id2, 2);
  await c.call('lsp.send', { id: id2, message: 'bye' });
  assert.deepEqual((await c.waitNote((m) => m.method === 'lsp.exit')).params, { id: id2 });
  c.stdin.end(); await c.done;
});

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

test('a real process: stdin EOF stops the language servers and exits 0', async () => {
  const d = tmp('eof');
  const pidFile = path.join(d, 'lsp.pid');
  const helper = spawn(process.execPath, ['-e', `require(${JSON.stringify(path.join(__dirname, '..', 'packages', 'cli', 'remote', 'stdio.js'))}).runStdio({}).then((c) => { process.exitCode = c; })`], { stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '';
  helper.stdout.on('data', (b) => { out += b; });
  helper.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'lsp.start', params: { command: process.execPath, args: [FAKE_LSP, pidFile] } })}\n`);
  for (let i = 0; i < 100 && !(out.includes('"id":1') && fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8')); i++) await new Promise((r) => setTimeout(r, 50));
  assert.ok(out.startsWith('\x1eTEKNIK RPC 1\n'));
  assert.match(out, /"id":1,"result":1/);
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  assert.ok(alive(pid));
  const code = await new Promise((r) => {
    const t = setTimeout(() => { helper.kill('SIGKILL'); r('still running after 5 s'); }, 5000);
    helper.on('exit', (c) => { clearTimeout(t); r(c); });
    helper.stdin.end();
  });
  assert.equal(code, 0);
  for (let i = 0; i < 40 && alive(pid); i++) await new Promise((r) => setTimeout(r, 50));
  assert.ok(!alive(pid), 'the language server was stopped');
});

test('a line over 64 MB closes the connection with 1', async () => {
  const c = client();
  const chunk = Buffer.alloc(8 * 1024 * 1024, 0x61);
  for (let sent = 0; sent <= MAX_LINE; sent += chunk.length) c.stdin.write(chunk);
  assert.equal(await c.done, 1);
});
