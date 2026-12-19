'use strict';
// Engine self-update and component updates on a fake install tree: a fake manifest server, a PATH shim for
// systemctl that only records calls, the finalizer running detached with a short timeout, and a fake GitHub API
// for llama.cpp / llama-swap releases. No database, no network.
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const listen = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-upd-'));
const home = path.join(tmp, 'home'); const cfg = path.join(tmp, 'cfg'); const tree = path.join(home, 'teknik-engine');
const shimDir = path.join(tmp, 'shim'); const sysLog = path.join(tmp, 'systemctl.log');
const userHome = path.join(tmp, 'userhome'); const unitDir = path.join(userHome, '.config', 'systemd', 'user');
for (const d of [home, cfg, shimDir, path.join(tree, 'engine'), unitDir]) fs.mkdirSync(d, { recursive: true });
fs.writeFileSync(path.join(shimDir, 'systemctl'), `#!/bin/sh\necho "$@" >> "${sysLog}"\nexit 0\n`, { mode: 0o755 });
fs.writeFileSync(sysLog, '');

Object.assign(process.env, {
  TEKNIK_HOME: home, TEKNIK_CONFIG_DIR: cfg, TEKNIK_ENGINE_CONFIG: path.join(cfg, 'engine.json'), TEKNIK_ENGINE_DIR: tree,
  TEKNIK_UPDATE_DETACHED: '1', TEKNIK_FAKE_ARCH: 'x64', TEKNIK_UPDATE_TIMEOUT_S: '3', TEKNIK_UPDATE_DELAY_MS: '100', TEKNIK_FAKE_SERVICES: path.join(tmp, 'svc.log'),
  PATH: `${shimDir}:${process.env.PATH}`, HOME: userHome,
});
const update = require('../node/engine/update');
const { redact } = require('../node/engine/lifecycle');

// The installed (old) Engine.
function installOld(version = '1.0.0') {
  fs.rmSync(tree, { recursive: true, force: true }); fs.mkdirSync(path.join(tree, 'engine'), { recursive: true });
  fs.writeFileSync(path.join(tree, 'package.json'), JSON.stringify({ name: 'teknik-engine', version, dependencies: { ws: '^8.16.0' } }));
  fs.writeFileSync(path.join(tree, 'teknik-engine.js'), '// old engine\n');
  fs.writeFileSync(path.join(tree, 'engine', 'common.js'), '// old common\n');
}

// Fake Core: /install/engine-manifest.json + /install/files/<name>
let manifest = null; let files = {};
function publish(version, { tamper = false, dest = null } = {}) {
  files = {
    'teknik-engine.js': Buffer.from(`// engine ${version}\n`),
    'package.json': Buffer.from(JSON.stringify({ name: 'teknik-engine', version, dependencies: { ws: '^8.16.0' } })),
    'engine-common.js': Buffer.from(`// common ${version}\n`),
  };
  const dests = { 'teknik-engine.js': 'teknik-engine.js', 'package.json': 'package.json', 'engine-common.js': 'engine/common.js' };
  manifest = { version, changelog: `release ${version}`, files: Object.entries(files).map(([name, b]) => ({ name, dest: dest && name === 'engine-common.js' ? dest : dests[name], size: b.length, sha256: tamper && name === 'teknik-engine.js' ? sha(Buffer.from('other')) : sha(b) })) };
}
let gh = {};
const coreSrv = http.createServer((req, res) => {
  if (req.url === '/install/engine-manifest.json') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify(manifest)); }
  const m = req.url.match(/^\/install\/files\/(.+)$/);
  if (m && files[decodeURIComponent(m[1])]) { res.writeHead(200); return res.end(files[decodeURIComponent(m[1])]); }
  if (gh[req.url]) { const v = gh[req.url]; res.writeHead(200, { 'content-type': Buffer.isBuffer(v) ? 'application/octet-stream' : 'application/json' }); return res.end(Buffer.isBuffer(v) ? v : JSON.stringify(v)); }
  res.writeHead(404); res.end('{}');
});
let base;
test.before(async () => { base = `http://127.0.0.1:${await listen(coreSrv)}`; process.env.TEKNIK_GH_API = `${base}/gh`; });
test.after(() => { coreSrv.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

const version = (d = tree) => JSON.parse(fs.readFileSync(path.join(d, 'package.json'), 'utf8')).version;
async function waitFor(fn, ms = 8000) { const until = Date.now() + ms; while (Date.now() < until) { const v = fn(); if (v) return v; await sleep(100); } return fn(); }

test('cmpVersion orders versions; the app-bundled Engine is not self-updatable', () => {
  assert.equal(update.cmpVersion('0.4.10', '0.4.9'), 1); assert.equal(update.cmpVersion('0.4.2', '0.4.2'), 0); assert.equal(update.cmpVersion('dev', '0.1.0'), -1);
  installOld();
  const saved = process.env.TEKNIK_ENGINE_DIR; delete process.env.TEKNIK_ENGINE_DIR;
  try { assert.equal(update.selfUpdatable(path.join(__dirname, '..', 'node')), false); assert.equal(update.selfUpdatable(tree), true); } finally { process.env.TEKNIK_ENGINE_DIR = saved; }
});

test('already up to date: nothing changes', async () => {
  installOld('1.0.0'); publish('1.0.0');
  const r = await update.updateEngine({ source: base });
  assert.equal(r.phase, 'up_to_date'); assert.equal(fs.existsSync(`${tree}.prev`), false);
});

test('a checksum mismatch or an unexpected file path changes nothing', async () => {
  installOld('1.0.0'); publish('2.0.0', { tamper: true });
  await assert.rejects(update.updateEngine({ source: base }), /checksum mismatch/);
  assert.equal(version(), '1.0.0'); assert.equal(fs.existsSync(`${tree}.staging`), false); assert.equal(fs.existsSync(`${tree}.prev`), false);
  publish('2.0.0', { dest: '../../.bashrc' });
  await assert.rejects(update.updateEngine({ source: base }), /unexpected file/);
  assert.equal(version(), '1.0.0');
});

test('update: stage, verify, swap, restart; the new Engine reconnects and it stays', async () => {
  installOld('1.0.0'); publish('2.0.0'); fs.writeFileSync(sysLog, '');
  const r = await update.updateEngine({ source: base });
  assert.deepEqual([r.phase, r.from, r.to, r.changelog], ['restarting', '1.0.0', '2.0.0', 'release 2.0.0']);
  assert.equal(version(), '2.0.0'); assert.equal(version(`${tree}.prev`), '1.0.0');
  assert.equal(fs.readFileSync(path.join(tree, 'engine', 'common.js'), 'utf8'), '// common 2.0.0\n');
  assert.equal(update.readState().phase, 'swapped');
  assert.ok(fs.existsSync(path.join(home, 'update-helper', 'finalize.js')), 'the finalizer runs from outside the install folder');
  // The finalizer restarts the service ...
  await waitFor(() => /restart teknik-core\.service/.test(fs.readFileSync(sysLog, 'utf8')));
  assert.match(fs.readFileSync(sysLog, 'utf8'), /--user restart teknik-core\.service/);
  // ... and the new Engine marks itself healthy once it is connected to Core.
  assert.equal(update.markConnected('2.0.0').phase, 'healthy');
  await sleep(3800); // past the finalizer's timeout: it must not roll back a healthy update
  assert.equal(version(), '2.0.0'); assert.equal(update.readState().phase, 'healthy');
  assert.equal(fs.readFileSync(sysLog, 'utf8').match(/restart/g).length, 1);
});

test('rollback by hand puts the previous version back', () => {
  const r = update.rollbackEngine({ restart: false });
  assert.deepEqual([r.phase, r.from, r.to], ['rolled_back', '2.0.0', '1.0.0']);
  assert.equal(version(), '1.0.0'); assert.equal(version(`${tree}.failed`), '2.0.0');
  assert.equal(update.readState().manual, true);
  assert.throws(() => update.rollbackEngine({ restart: false }), /no previous Teknik Core version/);
});

test('a broken update that never reconnects is rolled back automatically', async () => {
  installOld('1.0.0'); publish('3.0.0'); fs.writeFileSync(sysLog, '');
  const r = await update.updateEngine({ source: base });
  assert.equal(r.phase, 'restarting'); assert.equal(version(), '3.0.0');
  const st = await waitFor(() => { const s = update.readState(); return s && s.phase === 'rolled_back' ? s : null; }, 9000);
  assert.ok(st, 'rolled back'); assert.match(st.error, /did not reconnect to Teknik Core within 3 s/);
  assert.equal(version(), '1.0.0'); assert.equal(version(`${tree}.failed`), '3.0.0'); assert.equal(fs.existsSync(`${tree}.prev`), false);
  await waitFor(() => (fs.readFileSync(sysLog, 'utf8').match(/restart/g) || []).length >= 2);
  assert.equal(fs.readFileSync(sysLog, 'utf8').match(/restart/g).length, 2, 'restarted once for the update and once for the rollback');
  // The old Engine reports the rollback when it reconnects (markConnected leaves it alone).
  assert.equal(update.markConnected('1.0.0').phase, 'rolled_back');
});

test('a second update while one is being finished is refused', async () => {
  installOld('1.0.0'); publish('4.0.0');
  update.writeState({ phase: 'swapped', kind: 'engine', from: '1.0.0', to: '4.0.0', at: new Date().toISOString() });
  await assert.rejects(update.updateEngine({ source: base }), (e) => e.code === 'busy');
  update.writeState({ phase: 'healthy' });
});

// ---------- components ----------
function tgz(name, entries) {
  const d = fs.mkdtempSync(path.join(tmp, 'pkg-'));
  for (const [rel, body] of Object.entries(entries)) { fs.mkdirSync(path.dirname(path.join(d, rel)), { recursive: true }); fs.writeFileSync(path.join(d, rel), body, { mode: 0o755 }); }
  const out = path.join(tmp, name); execFileSync('tar', ['-czf', out, '-C', d, ...Object.keys(entries).map((k) => k.split('/')[0]).filter((v, i, a) => a.indexOf(v) === i)]);
  return fs.readFileSync(out);
}
function installComponents() {
  const lc = path.join(home, 'llama.cpp', 'build', 'bin'); fs.rmSync(path.join(home, 'llama.cpp'), { recursive: true, force: true });
  fs.mkdirSync(lc, { recursive: true }); fs.writeFileSync(path.join(lc, 'llama-server'), '#!/bin/sh\necho old\n', { mode: 0o755 });
  fs.writeFileSync(path.join(home, 'llama.cpp', '.tag'), 'b100');
  fs.mkdirSync(path.join(home, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(home, 'bin', 'llama-swap'), '#!/bin/sh\necho swap-old\n', { mode: 0o755 }); fs.writeFileSync(path.join(home, 'bin', 'llama-swap.version'), 'v100');
  fs.writeFileSync(path.join(cfg, 'engine.json'), JSON.stringify({ llamaServer: path.join(lc, 'llama-server'), llamaBackend: 'vulkan' }));
  const asset = (n, url) => ({ name: n, browser_download_url: `${base}/gh/dl/${url}`, size: 10 });
  gh = {
    '/gh/ggml-org/llama.cpp/releases?per_page=15': [
      { tag_name: 'b200', assets: [asset('llama-b200-bin-ubuntu-x64.tar.gz', 'cpu.tgz'), asset('llama-b200-bin-ubuntu-vulkan-x64.tar.gz', 'vk.tgz'), asset('llama-b200-bin-ubuntu-vulkan-arm64.tar.gz', 'vkarm.tgz')] },
      { tag_name: 'b100', assets: [asset('llama-b100-bin-ubuntu-vulkan-x64.tar.gz', 'old.tgz')] },
    ],
    '/gh/mostlygeek/llama-swap/releases/latest': { tag_name: 'v200', assets: [asset('llama-swap_200_linux_amd64.tar.gz', 'swap.tgz'), asset('llama-swap_200_linux_arm64.tar.gz', 'swaparm.tgz')] },
    '/gh/dl/vk.tgz': tgz('vk.tgz', { 'build/bin/llama-server': '#!/bin/sh\necho new\n' }),
    '/gh/dl/cpu.tgz': tgz('cpu.tgz', { 'build/bin/llama-server': '#!/bin/sh\necho cpu\n' }),
    '/gh/dl/swap.tgz': tgz('swap.tgz', { 'llama-swap': '#!/bin/sh\necho swap-new\n' }),
    '/gh/dl/empty.tgz': tgz('empty.tgz', { 'README.md': 'nothing here' }),
  };
}

test('components: check, pick the asset for the backend and CPU, update with keep-previous', async () => {
  installComponents();
  const rows = await update.checkComponents();
  const by = Object.fromEntries(rows.map((r) => [r.name, r]));
  assert.deepEqual([by['llama.cpp'].current, by['llama.cpp'].latest, by['llama.cpp'].available], ['b100', 'b200', true]);
  assert.deepEqual([by['llama-swap'].current, by['llama-swap'].latest, by['llama-swap'].available], ['v100', 'v200', true]);
  assert.equal(by['whisper.cpp'].installed, false);
  assert.match((await update.COMPONENTS['llama.cpp'].latest()).name, /vulkan-x64/);
  process.env.TEKNIK_FAKE_ARCH = 'arm64';
  try { assert.match((await update.COMPONENTS['llama.cpp'].latest()).name, /vulkan-arm64/); assert.match((await update.COMPONENTS['llama-swap'].latest()).name, /linux_arm64/); } finally { process.env.TEKNIK_FAKE_ARCH = 'x64'; }

  let applied = 0;
  const r = await update.updateComponent('llama.cpp', { apply: async () => { applied += 1; return { ok: true }; } });
  assert.deepEqual([r.updated, r.from, r.to], [true, 'b100', 'b200']); assert.equal(applied, 1);
  assert.equal(fs.readFileSync(path.join(home, 'llama.cpp', '.tag'), 'utf8'), 'b200');
  assert.equal(fs.readFileSync(path.join(home, 'llama.cpp.prev', '.tag'), 'utf8'), 'b100');
  const server = JSON.parse(fs.readFileSync(path.join(cfg, 'engine.json'), 'utf8')).llamaServer;
  assert.match(execFileSync(server, { encoding: 'utf8' }), /new/);
  assert.equal((await update.updateComponent('llama.cpp', { apply: async () => ({ ok: true }) })).updated, false, 'same tag: nothing to do');

  const back = update.rollbackComponent('llama.cpp');
  assert.equal(back.rolledBack, true); assert.equal(fs.readFileSync(path.join(home, 'llama.cpp', '.tag'), 'utf8'), 'b100');
});

test('components: a model server that does not come back healthy puts the previous version back', async () => {
  installComponents();
  const calls = [];
  const r = await update.updateComponent('llama-swap', { apply: async () => { calls.push('apply'); return calls.length === 1 ? { ok: false, error: 'llama-swap did not answer' } : { ok: true }; } });
  assert.equal(r.rolledBack, true); assert.match(r.error, /did not answer/); assert.equal(calls.length, 2, 'applied again with the old binary');
  assert.match(execFileSync(path.join(home, 'bin', 'llama-swap'), { encoding: 'utf8' }), /swap-old/);
  assert.equal(fs.readFileSync(path.join(home, 'bin', 'llama-swap.version'), 'utf8'), 'v100');
  // a release without the binary is refused before anything is touched
  gh['/gh/ggml-org/llama.cpp/releases?per_page=15'][0].assets[1].browser_download_url = `${base}/gh/dl/empty.tgz`;
  await assert.rejects(update.updateComponent('llama.cpp', { apply: async () => ({ ok: true }) }), /llama-server was not in/);
  assert.equal(fs.readFileSync(path.join(home, 'llama.cpp', '.tag'), 'utf8'), 'b100');
  // switching backend picks the CPU build
  fs.writeFileSync(path.join(cfg, 'engine.json'), JSON.stringify({ ...JSON.parse(fs.readFileSync(path.join(cfg, 'engine.json'), 'utf8')), llamaBackend: 'cpu' }));
  const cpu = await update.updateComponent('llama.cpp', { force: true, apply: async () => ({ ok: true }) });
  assert.equal(cpu.updated, true);
  assert.match(execFileSync(JSON.parse(fs.readFileSync(path.join(cfg, 'engine.json'), 'utf8')).llamaServer, { encoding: 'utf8' }), /cpu/);
});

test('redact removes Engine tokens, Hugging Face tokens, Bearer values and secret fields', () => {
  const s = redact('token tn_abcdefgh12345678 key=supersecret Authorization: Bearer abc.def hf_ABCDEFGHIJKLMNOP {"hfToken":"hf_x","password":"p4ss"} tke_ZZZZZZZZZZZZ');
  for (const bad of ['abcdefgh12345678', 'supersecret', 'abc.def', 'ABCDEFGHIJKLMNOP', 'p4ss', 'ZZZZZZZZZZZZ']) assert.ok(!s.includes(bad), `${bad} leaked: ${s}`);
  assert.match(s, /tn_\[redacted\]/); assert.match(s, /Bearer \[redacted\]/);
});

// Computers installed before the rename run as teknik-engine.service: an update switches them to teknik-core.service.
test('update from the old unit name switches the service to teknik-core.service', async () => {
  process.env.TEKNIK_TEST_UNIT_RENAME = '1';
  try {
    fs.writeFileSync(path.join(unitDir, 'teknik-engine.service'), '[Unit]\nDescription=Teknik Engine (old)\n\n[Service]\nExecStart=/usr/bin/node /x/teknik-engine.js run\n');
    installOld('1.0.0'); publish('4.0.0'); fs.writeFileSync(sysLog, '');
    const r = await update.updateEngine({ source: base });
    assert.equal(r.phase, 'restarting');
    const unit = fs.readFileSync(path.join(unitDir, 'teknik-core.service'), 'utf8');
    assert.match(unit, /^Description=Teknik Core \(headless/m); assert.match(unit, /ExecStart=\/usr\/bin\/node \/x\/teknik-engine\.js run/);
    await waitFor(() => /restart teknik-core\.service/.test(fs.readFileSync(sysLog, 'utf8')));
    const log = fs.readFileSync(sysLog, 'utf8');
    assert.match(log, /--user disable --now teknik-engine\.service/); assert.match(log, /--user enable teknik-core\.service/);
    assert.equal(update.markConnected('4.0.0').phase, 'healthy');
  } finally { delete process.env.TEKNIK_TEST_UNIT_RENAME; }
});

test('a renamed update that never reconnects goes back to the old unit', async () => {
  process.env.TEKNIK_TEST_UNIT_RENAME = '1';
  try {
    fs.rmSync(path.join(unitDir, 'teknik-core.service'), { force: true });
    fs.writeFileSync(path.join(unitDir, 'teknik-engine.service'), '[Unit]\nDescription=Teknik Engine (old)\n\n[Service]\nExecStart=/usr/bin/node /x/teknik-engine.js run\n');
    installOld('1.0.0'); publish('5.0.0'); fs.writeFileSync(sysLog, '');
    await update.updateEngine({ source: base });
    const st = await waitFor(() => { const x = update.readState(); return x && x.phase === 'rolled_back' ? x : null; }, 9000);
    assert.ok(st, 'rolled back');
    await waitFor(() => /restart teknik-engine\.service/.test(fs.readFileSync(sysLog, 'utf8')));
    const log = fs.readFileSync(sysLog, 'utf8');
    assert.match(log, /--user disable --now teknik-core\.service/); assert.match(log, /--user enable teknik-engine\.service/);
    assert.equal(version(), '1.0.0');
  } finally { delete process.env.TEKNIK_TEST_UNIT_RENAME; fs.rmSync(path.join(unitDir, 'teknik-engine.service'), { force: true }); fs.rmSync(path.join(unitDir, 'teknik-core.service'), { force: true }); }
});
