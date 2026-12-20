'use strict';
// `teknik-core serve` (node/engine/serve.js) and `teknik core serve`: Teknik Core on this computer on embedded PGlite,
// the same runtime as the desktop Core pack (packages/core-runtime/main.js in local mode), without Docker.
// Never reads the live .env (the runtime points TEKNIK_ENV_FILE into its data folder) and never uses Postgres.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const ENGINE = path.join(ROOT, 'node', 'teknik-engine.js');
const CLI = path.join(ROOT, 'packages', 'cli', 'bin', 'teknik.js');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-serve-'));
const children = new Set();

test.after(() => { for (const c of children) { try { c.kill('SIGKILL'); } catch { /* gone */ } } fs.rmSync(tmp, { recursive: true, force: true }); });

const freePort = () => new Promise((resolve) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });

function env(extra = {}) {
  const e = { ...process.env, TEKNIK_HOME: path.join(tmp, 'home'), TEKNIK_CONFIG_DIR: path.join(tmp, 'cfg'), TEKNIK_ENGINE_CONFIG: path.join(tmp, 'cfg', 'engine.json'),
    TEKNIK_WORKSPACE: path.join(tmp, 'work'), TEKNIK_NO_TUI: '1', ...extra };
  for (const k of ['DATABASE_URL', 'TEKNIK_DB', 'TEKNIK_PGLITE_DIR', 'TEKNIK_ENV_FILE', 'TEKNIK_CORE_DATA', 'TEKNIK_CORE_RESOURCES', 'TEKNIK_CORE', 'TEKNIK_PORT', 'TEKNIK_HOST', 'TEKNIK_PUBLIC_URL']) if (!(k in extra)) delete e[k];
  return e;
}

// Runs a command to the end. -> {code, stdout, stderr}
function run(argv, { extra, input } = {}) {
  return new Promise((resolve) => {
    const c = spawn(process.execPath, argv, { env: env(extra), cwd: tmp, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = '';
    c.stdout.on('data', (d) => { stdout += d; }); c.stderr.on('data', (d) => { stderr += d; });
    c.on('close', (code) => resolve({ code, stdout, stderr }));
    c.stdin.end(input || '');
  });
}

// Starts serve and waits for its ready line. -> {child, ready, out()}
function start(argv, { input, extra } = {}) {
  const child = spawn(process.execPath, [ENGINE, 'serve', ...argv], { env: env(extra), cwd: tmp, stdio: ['pipe', 'pipe', 'pipe'] });
  children.add(child);
  let stdout = ''; let stderr = '';
  child.stderr.on('data', (d) => { stderr += d; });
  if (input !== undefined) child.stdin.write(input);
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`serve did not get ready:\n${stdout}\n${stderr}`)), 60000);
    child.stdout.on('data', (d) => {
      stdout += d;
      for (const line of stdout.split('\n')) {
        let j; try { j = JSON.parse(line); } catch { continue; }
        if (j.event === 'ready') { clearTimeout(t); resolve({ child, ready: j, out: () => stdout, err: () => stderr }); return; }
      }
    });
    child.on('exit', (code) => { clearTimeout(t); reject(new Error(`serve exited (${code}):\n${stdout}\n${stderr}`)); });
  });
}
const exited = (child) => new Promise((resolve) => { if (child.exitCode !== null) resolve(child.exitCode); else child.once('exit', (code, sig) => resolve(code ?? sig)); });

test('serve runs Teknik Core on PGlite on 127.0.0.1, signs in, keeps its data, and stops cleanly', async () => {
  const data = path.join(tmp, 'data1');
  fs.mkdirSync(data, { recursive: true });
  // Ports of this test only (the local AI endpoint off).
  fs.writeFileSync(path.join(data, 'settings.json'), JSON.stringify({ endpoint: { enabled: false, port: await freePort() }, swapPort: await freePort() }));
  const port = await freePort();
  const s = await start(['--data', data, '--port', String(port), '--json', '--password-stdin'], { input: 'correct horse battery\n' });
  try {
    const r = s.ready;
    assert.equal(r.url, `http://127.0.0.1:${port}`, 'this computer only by default');
    assert.equal(r.lanUrl, null);
    assert.equal(r.data, data);
    assert.equal(path.resolve(r.resources), path.resolve(ROOT));
    assert.equal(r.passwordSet, true);
    assert.match(r.signIn, new RegExp(`^http://127\\.0\\.0\\.1:${port}/api/auth/desktop\\?t=`));
    // The Core answers, on the embedded database in the data folder (not Postgres, not the code folder's .env).
    assert.equal((await fetch(`${r.url}/health`)).status, 200);
    assert.ok(fs.existsSync(path.join(data, 'db')), 'PGlite database in the data folder');
    assert.ok(fs.existsSync(path.join(data, 'core.env')), 'generated secrets in the data folder');
    assert.equal(JSON.parse(fs.readFileSync(path.join(data, 'settings.json'), 'utf8')).mode, 'local');
    // The one-time sign-in link works once.
    const a = await fetch(r.signIn, { redirect: 'manual' });
    assert.equal(a.status, 302);
    assert.match(a.headers.get('set-cookie') || '', /=/);
    // The owner password from stdin works for other devices.
    const bad = await fetch(`${r.url}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'wrong password!' }) });
    assert.equal(bad.status, 401);
    const ok = await fetch(`${r.url}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'correct horse battery' }) });
    assert.equal(ok.status, 200, await ok.clone().text());
    // This computer is linked to its own Core as a node (the same as the desktop app in local mode).
    const deadline = Date.now() + 15000;
    while (!/connected/.test(s.err() + s.out()) && Date.now() < deadline) await new Promise((x) => setTimeout(x, 200));
    assert.match(s.err() + s.out(), /connected/);
    // Nothing in what it printed points at a hosted service.
    assert.doesNotMatch(s.out(), /teknik\.sh/);
  } finally {
    s.child.kill('SIGTERM');
    assert.equal(await exited(s.child), 0);
    children.delete(s.child);
  }
  await assert.rejects(fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(2000) }), 'the port is closed after it stops');

  // Started again on the same folder: the same Core (the password is still there), words instead of JSON.
  const port2 = await freePort();
  const again = spawn(process.execPath, [ENGINE, 'serve', '--data', data, '--port', String(port2)], { env: env(), cwd: tmp, stdio: ['ignore', 'pipe', 'pipe'] });
  children.add(again);
  let text = '';
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(text)), 60000);
    again.stdout.on('data', (d) => { text += d; if (/Stop with Ctrl\+C/.test(text)) { clearTimeout(t); resolve(); } });
  });
  try {
    assert.match(text, new RegExp(`Teknik Core is running at http://127\\.0\\.0\\.1:${port2}`));
    assert.match(text, /Sign in from this computer \(the link works once, for one minute\): http:\/\/127\.0\.0\.1:/);
    const ok = await fetch(`http://127.0.0.1:${port2}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'correct horse battery' }) });
    assert.equal(ok.status, 200);
  } finally { again.kill('SIGINT'); assert.equal(await exited(again), 0); children.delete(again); }
});

test('serve without the Core files says where to run it and exits 2; bad options are refused', async () => {
  const empty = path.join(tmp, 'empty'); fs.mkdirSync(empty, { recursive: true });
  let r = await run([ENGINE, 'serve', '--resources', empty, '--data', path.join(tmp, 'never')]);
  assert.equal(r.code, 2, r.stderr);
  assert.match(r.stderr, /does not have Teknik Core in it/);
  assert.ok(!fs.existsSync(path.join(tmp, 'never')), 'nothing is created');
  r = await run([ENGINE, 'serve', '--data', path.join(tmp, 'never')], { extra: { TEKNIK_CORE_RESOURCES: empty } });
  assert.equal(r.code, 2);
  // An install without the server files (teknik-engine/ with engine/ and hf-models/ only).
  const inst = path.join(tmp, 'install', 'teknik-engine');
  fs.mkdirSync(path.join(inst, 'engine'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'node', 'engine', 'serve.js'), path.join(inst, 'engine', 'serve.js'));
  const { findResources } = require(path.join(inst, 'engine', 'serve.js'));
  assert.throws(() => findResources(undefined, {}), (e) => e.code === 'no_runtime' && /--resources/.test(e.message) && /checkout or a Teknik Core pack/.test(e.message));
  r = await run([ENGINE, 'serve', '--port', 'eighty']);
  assert.equal(r.code, 1); assert.match(r.stderr, /--port takes a number/);
  r = await run([ENGINE, 'serve', '--everything']);
  assert.equal(r.code, 1); assert.match(r.stderr, /unknown option --everything/);
});

test('teknik-core help, teknik core serve --help and the parse defaults', async () => {
  let r = await run([ENGINE, 'help']);
  assert.match(r.stdout, /teknik-core serve\s+run Teknik Core/);
  r = await run([ENGINE, 'serve', '--help']);
  assert.equal(r.code, 0); assert.match(r.stdout, /--password-stdin/); assert.match(r.stdout, /--lan/);
  // `teknik core serve` passes through to teknik-core (WP-T7), which runs this file.
  r = await run([CLI, 'core', 'serve', '--help'], { extra: { TEKNIK_CORE_BIN: ENGINE } });
  assert.equal(r.code, 0, r.stderr); assert.match(r.stdout, /teknik-core serve: run Teknik Core on this computer/);
  const { parse, defaultData } = require('../node/engine/serve');
  assert.deepEqual(parse([]), { json: false, lan: undefined, port: undefined, data: undefined, resources: undefined, passwordStdin: false, help: false });
  assert.equal(parse(['--lan']).lan, true);
  assert.equal(defaultData({ TEKNIK_HOME: '/x/teknik' }), path.join('/x/teknik', 'core-here'));
  assert.equal(defaultData({ TEKNIK_CORE_DATA: '/y/core' }), path.resolve('/y/core'));
});
