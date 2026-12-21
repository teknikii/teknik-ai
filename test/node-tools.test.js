'use strict';
// teknik-node v0.2: runs the real node process against a fake core WebSocket server and a mock backend.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const { WebSocketServer } = require('ws');
const nodeLib = require('../node/teknik-node.js');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-node-test-'));
const ws = path.join(tmp, 'work');
const outside = path.join(tmp, 'outside');
fs.mkdirSync(ws); fs.mkdirSync(outside);
fs.writeFileSync(path.join(outside, 'secret.txt'), 'top secret');
fs.symlinkSync(outside, path.join(ws, 'escape-dir'));
fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(ws, 'escape-file'));
fs.writeFileSync(path.join(ws, 'hello.txt'), 'hi there');
fs.writeFileSync(path.join(ws, 'blob.bin'), Buffer.from([1, 2, 0, 3, 4]));

let core; let conn; let hello; let proc; let mock; let mockPort; let lastMock = null;
const pending = new Map();
let seq = 0;

function waitFor(fn, ms = 8000) {
  return new Promise((resolve, reject) => {
    const end = Date.now() + ms;
    (function tick() { const v = fn(); if (v) return resolve(v); if (Date.now() > end) return reject(new Error('timeout')); setTimeout(tick, 50); })();
  });
}

function tool(name, args) {
  const id = `t${++seq}`;
  return new Promise((resolve) => { pending.set(id, resolve); conn.send(JSON.stringify({ t: 'tool', id, name, args })); });
}

function proxy(pathName, headers, body) {
  const id = `r${++seq}`;
  const out = { head: null, chunks: [], error: null };
  return new Promise((resolve) => {
    pending.set(id, (m) => {
      if (m.t === 'head') out.head = m;
      else if (m.t === 'chunk') out.chunks.push(Buffer.from(m.data, 'base64'));
      else { if (m.t === 'error') out.error = m.message; pending.delete(id); resolve({ ...out, body: Buffer.concat(out.chunks) }); return; }
      pending.set(id, pending.get(id));
    });
    conn.send(JSON.stringify({ t: 'req', id, method: 'POST', path: pathName, headers, body: body ? Buffer.from(body).toString('base64') : null }));
  });
}

test.before(async () => {
  mock = http.createServer((req, res) => {
    if (req.url === '/v1/models') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{"data":[{"id":"whisper"}]}'); }
    const chunks = []; req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      lastMock = { url: req.url, headers: req.headers, body: Buffer.concat(chunks) };
      res.writeHead(200, { 'content-type': 'audio/wav' });
      res.end(Buffer.from([0, 255, 1, 254]));
    });
  });
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));
  mockPort = mock.address().port;

  core = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  core.on('connection', (c, req) => {
    assert.equal(req.headers.authorization, 'Bearer tn_test');
    conn = c;
    c.on('message', (raw) => {
      const m = JSON.parse(raw);
      if (m.t === 'hello') { hello = m; return; }
      const cb = pending.get(m.id);
      if (!cb) return;
      if (m.t === 'tool_result') { pending.delete(m.id); cb(m); } else cb(m);
    });
  });
  await new Promise((r) => core.on('listening', r));
  proc = spawn(process.execPath, [path.join(__dirname, '..', 'node', 'teknik-node.js')], {
    env: {
      ...process.env, TEKNIK_CORE: `http://127.0.0.1:${core.address().port}`, TEKNIK_NODE_TOKEN: 'tn_test',
      TEKNIK_BACKEND: `http://127.0.0.1:${mockPort}`, TEKNIK_NODE_NAME: 'test-pc', TEKNIK_NODE_CONFIG: '/nonexistent',
      TEKNIK_WORKSPACE: ws, TEKNIK_SANDBOX: 'none',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stdout.on('data', (d) => { if (process.env.DEBUG) process.stdout.write('[node] ' + d); });
  await waitFor(() => hello);
});

test.after(() => {
  if (proc) proc.kill();
  core.close(); mock.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('hello carries version, models and capabilities', () => {
  assert.equal(hello.version, require('../node/package.json').version);
  assert.deepEqual(hello.models, ['whisper']);
  // Phase 18: the AI's own browser comes with tools (installed on first use); computer use is off by default.
  assert.deepEqual(hello.capabilities.tools, ['pc_shell', 'pc_read_file', 'pc_write_file', 'pc_list_dir', ...nodeLib.BROWSER_TOOLS]);
  assert.equal(hello.capabilities.computer_use.on, false);
  assert.equal(hello.capabilities.workspace, fs.realpathSync(ws));
  assert.equal(hello.capabilities.sandbox, 'none');
});

test('list, read and write inside the workspace', async () => {
  const w = await tool('pc_write_file', { path: 'notes/today.md', content: 'buy milk' });
  assert.equal(w.ok, true, w.error);
  assert.match(w.result, /wrote 8 bytes to notes\/today\.md/);
  const r = await tool('pc_read_file', { path: 'notes/today.md' });
  assert.equal(r.result, 'buy milk');
  const l = await tool('pc_list_dir', {});
  assert.match(l.result, /dir {3}notes\//);
  assert.match(l.result, /file {2}hello\.txt {2}8 bytes/);
  assert.match(l.result, /link {2}escape-dir ->/);
  const b = await tool('pc_read_file', { path: 'blob.bin' });
  assert.match(b.result, /looks like a binary file/);
  const big = await tool('pc_write_file', { path: 'big.txt', content: 'x'.repeat(300 * 1024) });
  assert.equal(big.ok, true);
  const rb = await tool('pc_read_file', { path: 'big.txt' });
  assert.match(rb.result, /\[truncated: showed the first 204800 of 307200 bytes\]/);
});

test('paths that escape the workspace are refused', async () => {
  const cases = [
    ['pc_read_file', { path: '../outside/secret.txt' }, /outside the workspace/],
    ['pc_read_file', { path: path.join(outside, 'secret.txt') }, /outside the workspace/],
    ['pc_read_file', { path: '/etc/passwd' }, /outside the workspace/],
    ['pc_read_file', { path: 'escape-file' }, /through a symlink/],
    ['pc_read_file', { path: 'escape-dir/secret.txt' }, /through a symlink/],
    ['pc_write_file', { path: 'escape-dir/new.txt', content: 'x' }, /through a symlink/],
    ['pc_write_file', { path: 'escape-dir/deeper/new.txt', content: 'x' }, /through a symlink/],
    ['pc_write_file', { path: '../evil.txt', content: 'x' }, /outside the workspace/],
    ['pc_list_dir', { path: 'escape-dir' }, /through a symlink/],
    ['pc_list_dir', { path: '..' }, /outside the workspace/],
  ];
  for (const [name, args, re] of cases) {
    const r = await tool(name, args);
    assert.equal(r.ok, false, `${name} ${JSON.stringify(args)} should fail`);
    assert.match(r.error, re, `${name} ${JSON.stringify(args)}`);
  }
  assert.equal(fs.existsSync(path.join(outside, 'new.txt')), false);
  assert.equal(fs.existsSync(path.join(tmp, 'evil.txt')), false);
  assert.equal(fs.existsSync(path.join(outside, 'deeper')), false);
});

test('shell runs in the workspace and reports the exit code', async () => {
  const r = await tool('pc_shell', { command: 'pwd; echo out; echo err >&2; exit 3' });
  assert.equal(r.ok, true, r.error);
  assert.match(r.result, /^exit code: 3/);
  assert.match(r.result, /sandbox: none/);
  assert.ok(r.result.includes(fs.realpathSync(ws)));
  assert.match(r.result, /out/);
  assert.match(r.result, /err/);
});

test('shell timeout kills the whole process group', async () => {
  const marker = path.join(tmp, 'child-survived');
  const t0 = Date.now();
  const r = await tool('pc_shell', { command: `(sleep 3; touch ${marker}) & sleep 30`, timeout_s: 1 });
  assert.ok(Date.now() - t0 < 5000);
  assert.match(r.result, /timed out after 1s/);
  await sleep(3500);
  assert.equal(fs.existsSync(marker), false, 'background child should have been killed with the group');
});

test('shell output is capped at 100 KB', async () => {
  const r = await tool('pc_shell', { command: 'head -c 300000 /dev/zero | tr "\\0" a' });
  assert.match(r.result, /output truncated to 102400 of 300000 bytes/);
  assert.ok(r.result.length < 103000);
});

test('unknown tools are refused', async () => {
  const r = await tool('rm_rf', {});
  assert.equal(r.ok, false);
  assert.match(r.error, /not available/);
});

test('proxy forwards multipart content-type and binary bodies untouched', async () => {
  const boundary = '----teknikboundary';
  const audio = Buffer.from([0, 1, 2, 255, 254, 0, 13, 10]);
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="model"\r\n\r\nwhisper\r\n--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.wav"\r\nContent-Type: audio/wav\r\n\r\n`),
    audio, Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  const res = await proxy('/v1/audio/transcriptions', { 'content-type': `multipart/form-data; boundary=${boundary}`, cookie: 'nope' }, body);
  assert.equal(res.error, null);
  assert.equal(res.head.status, 200);
  assert.equal(res.head.headers['content-type'], 'audio/wav');
  assert.deepEqual([...res.body], [0, 255, 1, 254]);
  assert.equal(lastMock.url, '/v1/audio/transcriptions');
  assert.equal(lastMock.headers['content-type'], `multipart/form-data; boundary=${boundary}`);
  assert.equal(lastMock.headers.cookie, undefined, 'only allow-listed headers are forwarded');
  assert.ok(lastMock.body.equals(body));
  const bad = await proxy('/admin/shutdown', {}, null);
  assert.match(bad.error, /path not allowed/);
});

test('bwrap command keeps the filesystem read-only and the workspace writable', () => {
  const [cmd, args] = nodeLib.bwrapArgs('/usr/bin/bwrap', '/home/u/TeknikWork', 'ls -la');
  assert.equal(cmd, '/usr/bin/bwrap');
  const s = args.join(' ');
  assert.match(s, /--ro-bind \/ \//);
  assert.match(s, /--bind \/home\/u\/TeknikWork \/home\/u\/TeknikWork/);
  assert.match(s, /--tmpfs \/tmp/);
  assert.ok(s.indexOf('--tmpfs /tmp') < s.indexOf('--bind /home'), 'workspace bind comes after the /tmp tmpfs');
  for (const f of ['--dev /dev', '--proc /proc', '--die-with-parent', '--new-session', '--unshare-pid', '--chdir /home/u/TeknikWork']) assert.ok(s.includes(f), f);
  assert.ok(!s.includes('--unshare-net') && !s.includes('--unshare-all'), 'network stays available');
  assert.deepEqual(args.slice(-3), ['bash', '-lc', 'ls -la']);
});

test('resolveInside unit cases', () => {
  const real = fs.realpathSync(ws);
  assert.equal(nodeLib.resolveInside(real, 'hello.txt'), path.join(real, 'hello.txt'));
  assert.equal(nodeLib.resolveInside(real, ''), real);
  assert.equal(nodeLib.resolveInside(real, 'new/dir/file.txt'), path.join(real, 'new/dir/file.txt'));
  assert.throws(() => nodeLib.resolveInside(real, 'a\0b'), /NUL/);
  assert.throws(() => nodeLib.resolveInside(real, real + '-sibling/x'), /outside/);
});
