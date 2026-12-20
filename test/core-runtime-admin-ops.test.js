'use strict';
// Teknik Core inside the desktop app (or `teknik-core serve`) links to its Core as a node. The Core's admin pages
// (models, roles, folders, the model server) send engine_admin frames over that link. They must act on the
// app's own Engine (its models folder, its llama-swap child process), never on a headless install
// (~/.local/share/teknik, systemctl --user). A fake Core here sends the frames; HOME is a temp folder and
// systemctl/journalctl on PATH only record that they were called.
const fs = require('fs');
const os = require('os');
const path = require('path');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-admin-home-'));
const FAKEBIN = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-admin-bin-'));
const CALLED = path.join(FAKEBIN, 'called.log');
for (const n of ['systemctl', 'journalctl']) fs.writeFileSync(path.join(FAKEBIN, n), `#!/bin/sh\necho "${n} $*" >> "${CALLED}"\nexit 1\n`, { mode: 0o755 });
process.env.HOME = HOME;
process.env.PATH = `${FAKEBIN}${path.delimiter}${process.env.PATH}`;
for (const k of ['TEKNIK_HOME', 'TEKNIK_CONFIG_DIR', 'TEKNIK_FAKE_SERVICES', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME']) delete process.env[k];
process.on('exit', () => { for (const d of [HOME, FAKEBIN]) fs.rmSync(d, { recursive: true, force: true }); });

const test = require('node:test');
const assert = require('node:assert');
const { WebSocketServer } = require('ws');
const { ROOT, BIN, HW, dataDir, waitFor, workspace } = require('./core-app-helpers');
const { App } = require(path.join(ROOT, 'packages/core-runtime/main.js'));
const { startNode } = require(path.join(ROOT, 'node/teknik-engine.js'));

const noReleases = { llamaCpp: () => { throw new Error('engine is preinstalled in tests'); }, llamaSwap: () => { throw new Error('no'); }, hfFile: () => { throw new Error('no'); } };

// A fake Core: accepts /node/connect, keeps the hello, sends engine_admin frames and waits for the answers.
function fakeCore() {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  const st = { hello: null, sock: null, waiting: new Map(), n: 0 };
  wss.on('connection', (sock) => {
    st.sock = sock;
    sock.on('message', (raw) => {
      const m = JSON.parse(raw);
      if (m.t === 'hello') st.hello = m;
      if (m.t === 'engine_admin_result' && st.waiting.has(m.id)) { st.waiting.get(m.id)(m); st.waiting.delete(m.id); }
    });
  });
  const ready = new Promise((r) => wss.on('listening', r));
  return {
    st, ready, url: () => `http://127.0.0.1:${wss.address().port}`,
    admin: (op, args = {}) => new Promise((resolve) => { const id = `a${++st.n}`; st.waiting.set(id, resolve); st.sock.send(JSON.stringify({ t: 'engine_admin', id, op, args })); }),
    close: () => { for (const c of wss.clients) c.terminate(); wss.close(); },
  };
}
async function ok(core, op, args) { const r = await core.admin(op, args); assert.equal(r.ok, true, `${op}: ${r.error}`); return r.result; }

let app; let core; let data;
test.before(async () => {
  data = await dataDir({ models: ['qwen3-4b', 'qwen3-8b'] });
  app = new App({ data, resources: ROOT, hw: HW, binDir: BIN, releases: noReleases, workspace: workspace() });
  core = fakeCore(); await core.ready;
  app.startNodeLink(core.url(), 'tn_test_token');
  await waitFor(() => core.st.hello);
});
test.after(async () => { if (app.node) app.node.stop(); await app.engine.stop().catch(() => {}); core.close(); });

test('the desktop node advertises only the ops its Engine can serve', () => {
  const caps = core.st.hello.capabilities;
  assert.equal(caps.models_admin, true);
  for (const op of ['models.list', 'models.assign', 'models.add', 'models.delete', 'models.folders', 'swap.start', 'swap.stop', 'engine.apply', 'engine.status', 'logs.get', 'doctor.run', 'image.info'])
    assert.ok(caps.admin_ops.includes(op), `${op} should be advertised`);
  // Updates, autostart, components, speed test and bug reports belong to the desktop app, not the Core's pages.
  for (const op of ['autostart.set', 'engine.update', 'components.update', 'bench.run', 'bugreport.create', 'doctor.fix'])
    assert.ok(!caps.admin_ops.includes(op), `${op} should not be advertised`);
});

test('model ops read and change the Engine models folder and roles', async () => {
  const list = await ok(core, 'models.list');
  assert.deepEqual(list.models.map((m) => m.id).sort(), ['qwen3-4b', 'qwen3-8b']);
  const f = await ok(core, 'models.folders');
  assert.equal(f.modelsDir, path.join(data, 'models'));
  assert.equal(f.modelsDir, app.engine.modelsDir);

  const denied = await core.admin('models.assign', { id: 'qwen3-8b', role: 'main' });
  assert.equal(denied.ok, false); assert.equal(denied.code, 'confirm');
  await ok(core, 'models.assign', { id: 'qwen3-8b', role: 'coder', confirm: true });
  assert.equal(app.engine.store.roles().coder, 'qwen3-8b');
  // The store file that changed is the one in the app's data folder.
  assert.equal(JSON.parse(fs.readFileSync(path.join(data, 'models', 'teknik-models.json'), 'utf8')).roles.coder, 'qwen3-8b');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-admin-models-'));
  try {
    const p = await ok(core, 'models.folders', { action: 'primary', path: dir, confirm: true });
    assert.equal(p.modelsDir, dir);
    assert.equal(app.engine.modelsDir, dir);
    assert.equal(app.settings.get().modelsDir, dir);
    assert.deepEqual((await ok(core, 'models.list')).models.map((m) => m.id).sort(), ['qwen3-4b', 'qwen3-8b'], 'models already downloaded keep working');
    await ok(core, 'models.folders', { action: 'primary', path: path.join(data, 'models'), confirm: true });
    assert.equal(app.engine.modelsDir, path.join(data, 'models'));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('model server ops start and stop the app\'s llama-swap child process', async () => {
  await ok(core, 'swap.start', { confirm: true });
  assert.equal(app.engine.state.status, 'running');
  assert.ok(app.engine.child, 'a child process of the app');
  const s = await ok(core, 'engine.status');
  assert.equal(s.services.modelServer, 'active'); assert.equal(s.services.modelServerHealthy, true);
  await ok(core, 'swap.stop', { confirm: true });
  assert.equal(app.engine.state.status, 'stopped');
  const logs = await ok(core, 'logs.get', { unit: 'swap' });
  assert.ok(logs.lines.some((l) => /fake llama-swap/.test(l)), 'the model server log is the app\'s own');
  const d = await ok(core, 'doctor.run');
  assert.ok(d.checks.some((c) => c.id === 'models' && c.status === 'ok'));
  const unsupported = await core.admin('autostart.set', { on: true, confirm: true });
  assert.equal(unsupported.ok, false); assert.equal(unsupported.code, 'unknown_op');
});

test('nothing touched the headless install or the service manager', () => {
  assert.ok(!fs.existsSync(path.join(HOME, '.local', 'share', 'teknik')), '~/.local/share/teknik was created');
  assert.ok(!fs.existsSync(path.join(HOME, '.config', 'teknik')), '~/.config/teknik was created');
  assert.ok(!fs.existsSync(CALLED), `the service manager was called: ${fs.existsSync(CALLED) ? fs.readFileSync(CALLED, 'utf8') : ''}`);
});

test('without an admin context the node keeps the headless op list', async () => {
  const c2 = fakeCore(); await c2.ready;
  const node = startNode({ core: c2.url(), token: 'tn_test_token', backend: 'http://127.0.0.1:9', name: 'headless', workspace: workspace(), tools: false, sandbox: 'none', mcp: false });
  try {
    await waitFor(() => c2.st.hello);
    const ops = c2.st.hello.capabilities.admin_ops;
    assert.ok(ops.includes('autostart.set') && ops.includes('engine.update') && ops.includes('models.list'));
  } finally { node.stop(); c2.close(); }
});
