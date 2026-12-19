'use strict';
// Engine lifecycle over the wire: a real Core (own DB teknik_ai_test_life) and a real teknik-engine process
// running from an installed-looking tree (version 0.0.1). A systemctl PATH shim really restarts it, so
// "Update Engine" goes all the way: Core manifest -> stage + verify -> swap -> finalizer restart -> reconnect ->
// healthy reported to Core. Also: status, model server + autostart, redacted logs, doctor with simulated
// failures (llvmpipe only, bwrap blocked, missing config, a foreign program on the model port), bench against a
// mock model server, and the bug report download.
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, execFileSync } = require('child_process');
const { buildTree, writeShim, shimEnv, stopEngine, repo } = require('./engine-lifecycle-helpers');

const envFile = fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8');
process.env.DATABASE_URL = envFile.match(/DATABASE_URL=(.*)/)[1].replace(/\/teknik_ai$/, '/teknik_ai_test_life');
process.env.NODE_ENV = 'test';
const db = require('../core/db');
const auth = require('../core/auth');
const { createServer } = require('../core/server');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const listen = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));
const LATEST = JSON.parse(fs.readFileSync(path.join(repo, 'node', 'package.json'), 'utf8')).version;
let core; let base; let key; let tmp; let backend; let nodeToken; let env; let tree; let backendMode = 'ok';

async function api(method, p, body) {
  const r = await fetch(base + p, { method, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', 'x-teknik-app': '1' }, body: body ? JSON.stringify(body) : undefined });
  const type = r.headers.get('content-type') || '';
  return { status: r.status, type, headers: r.headers, json: type.includes('json') ? await r.json() : null, buf: type.includes('json') ? null : Buffer.from(await r.arrayBuffer()) };
}
async function engineRow() { const r = await api('GET', '/api/engines'); return { row: r.json.data.find((e) => e.name === 'home-pc'), latest: r.json.latest_version }; }
async function until(fn, ms = 30000) { const end = Date.now() + ms; while (Date.now() < end) { const v = await fn(); if (v) return v; await sleep(200); } return fn(); }

test.before(async () => {
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await db.migrate();
  key = await auth.createApiKey('owner', 'test');
  nodeToken = await auth.createNodeToken('home-pc');
  core = createServer(); base = `http://127.0.0.1:${await listen(core)}`;
  // mock model server: llama-swap health + chat completions with llama.cpp timings
  backend = http.createServer((req, res) => {
    if (backendMode === 'foreign') { res.writeHead(500); return res.end('not llama-swap'); }
    if (req.url === '/v1/chat/completions') {
      let body = ''; req.on('data', (c) => { body += c; });
      return req.on('end', () => { const j = JSON.parse(body); res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ model: j.model, choices: [{ message: { role: 'assistant', content: 'Salt.' } }], usage: { completion_tokens: 128 }, timings: { predicted_per_second: j.model === 'main' ? 42.5 : 3.2, prompt_per_second: 900 } })); });
    }
    res.writeHead(200, { 'content-type': 'application/json' }); res.end(req.url === '/running' ? '{"running":[]}' : '{"data":[]}');
  });
  const bport = await listen(backend);
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-life-'));
  const home = path.join(tmp, 'home'); const cfg = path.join(tmp, 'cfg'); const journal = path.join(tmp, 'journal');
  for (const d of [home, cfg, journal, path.join(tmp, 'models')]) fs.mkdirSync(d, { recursive: true });
  tree = buildTree(path.join(home, 'teknik-engine'), '0.0.1');
  const shimDir = path.join(tmp, 'shim');
  writeShim(shimDir, { vulkan: ['llvmpipe (LLVM 17.0.6, 256 bits)'], bwrapError: 'bwrap: setting up uid map: Permission denied' });
  for (const f of ['Qwen3-VL-30B-A3B-Instruct-Q4_K_M.gguf', 'mmproj-F16.gguf', 'gpt-oss-20b-MXFP4.gguf']) fs.writeFileSync(path.join(tmp, 'models', f), 'GGUF');
  fs.writeFileSync(path.join(cfg, 'engine.json'), JSON.stringify({ core: base, token: nodeToken, backend: `http://127.0.0.1:${bport}`, name: 'home-pc', workspace: path.join(tmp, 'ws'), llamaServer: '/opt/llama-server', modelsDir: path.join(tmp, 'models'), hfToken: 'hf_SECRETSECRETSECRET' }));
  fs.writeFileSync(path.join(journal, 'engine.log'), `Dec 19 10:00 teknik-engine: connected with token ${nodeToken}\nDec 19 10:01 teknik-engine: Authorization: Bearer sk-live-123456\nDec 19 10:02 teknik-engine: ready\n`);
  fs.writeFileSync(path.join(journal, 'swap.log'), 'llama-swap: loaded main\n');
  env = { ...process.env, ...shimEnv({ shimDir, tree, tmp }), TEKNIK_HOME: home, TEKNIK_CONFIG_DIR: cfg, TEKNIK_ENGINE_CONFIG: path.join(cfg, 'engine.json'),
    TEKNIK_FAKE_SERVICES: path.join(tmp, 'svc.log'), TEKNIK_FAKE_VRAM_GB: '16', TEKNIK_HEALTH_TIMEOUT_MS: '3000', TEKNIK_FAKE_JOURNAL_DIR: journal,
    TEKNIK_UPDATE_DETACHED: '1', TEKNIK_UPDATE_TIMEOUT_S: '25', TEKNIK_UPDATE_DELAY_MS: '300', TEKNIK_GH_API: `http://127.0.0.1:${bport}/gh` };
  execFileSync(process.execPath, [path.join(tree, 'teknik-engine.js'), 'models', 'rescan'], { env });
  spawnSync('systemctl', ['--user', 'start', 'teknik-engine.service'], { env });
  await until(async () => (await engineRow()).row);
});

test.after(async () => { stopEngine(tmp); core.closeAllConnections?.(); core.close(); backend.close(); await db.pool.end(); await sleep(200); fs.rmSync(tmp, { recursive: true, force: true }); });

test('Core lists the Engine with its version, the newest version and the lifecycle ops', async () => {
  const { row, latest } = await engineRow();
  assert.equal(row.version, '0.0.1'); assert.equal(latest, LATEST); assert.equal(row.latest_version, LATEST);
  assert.equal(row.update_available, true); assert.equal(row.can_update, true);
  for (const op of ['engine.status', 'engine.update', 'engine.update.rollback', 'components.update', 'swap.restart', 'autostart.set', 'logs.get', 'doctor.run', 'doctor.fix', 'bench.run', 'bugreport.create']) assert.ok(row.ops.includes(op), op);
  const s = await api('GET', '/api/engines/home-pc/status');
  assert.equal(s.status, 200); assert.equal(s.json.engine.version, '0.0.1'); assert.equal(s.json.engine.selfUpdatable, true);
  assert.equal(s.json.services.modelServerHealthy, true); assert.equal(s.json.core.connected, true);
  const m = await api('GET', '/install/engine-manifest.json');
  assert.equal(m.json.version, LATEST); assert.ok(m.json.files.some((f) => f.dest === 'engine/update.js' && /^[0-9a-f]{64}$/.test(f.sha256)));
});

test('model server start/stop/restart and autostart need confirm and reach the services', async () => {
  assert.equal((await api('POST', '/api/engines/home-pc/model-server', { action: 'restart' })).status, 400);
  assert.equal((await api('POST', '/api/engines/home-pc/model-server', { action: 'restart', confirm: true })).status, 200);
  assert.equal((await api('POST', '/api/engines/home-pc/model-server', { action: 'stop', confirm: true })).status, 200);
  const svc = fs.readFileSync(path.join(tmp, 'svc.log'), 'utf8');
  assert.match(svc, /restart teknik-llama-swap\.service/); assert.match(svc, /stop teknik-llama-swap\.service/);
  assert.equal((await api('POST', '/api/engines/home-pc/autostart', { on: false, confirm: true })).status, 200);
  assert.equal((await api('GET', '/api/engines/home-pc/autostart')).json.autostart, 'disabled');
  await api('POST', '/api/engines/home-pc/autostart', { on: true, confirm: true });
  assert.equal((await api('GET', '/api/engines/home-pc/autostart')).json.autostart, 'enabled');
});

test('logs come back with tokens removed', async () => {
  const r = await api('GET', '/api/engines/home-pc/logs?unit=engine&lines=50');
  const text = r.json.lines.join('\n');
  assert.match(text, /ready/); assert.ok(!text.includes(nodeToken.slice(4)), 'node token leaked'); assert.ok(!text.includes('sk-live-123456'));
  assert.match((await api('GET', '/api/engines/home-pc/logs?unit=swap')).json.lines[0], /loaded main/);
});

test('doctor: simulated failures get plain fixes; the config autofix repairs the settings', async () => {
  fs.rmSync(path.join(tmp, 'cfg', 'llama-swap.yaml'), { force: true });
  let d = (await api('GET', '/api/engines/home-pc/doctor')).json;
  const c = Object.fromEntries(d.checks.map((x) => [x.id, x]));
  assert.equal(d.status, 'fail');
  assert.equal(c.gpu.status, 'fail'); assert.match(c.gpu.detail, /software device/); assert.match(c.gpu.fix, /Mesa Vulkan driver/);
  assert.equal(c.sandbox.status, 'fail'); assert.match(c.sandbox.detail, /cannot start/);
  assert.equal(c.config.status, 'fail'); assert.equal(c.config.autofix, true);
  assert.equal(c.server.status, 'ok'); assert.equal(c.core.status, 'ok'); assert.equal(c.models.status, 'ok'); assert.equal(c.services.status, 'ok');
  assert.equal((await api('POST', '/api/engines/home-pc/doctor/fix', { id: 'config' })).status, 400, 'needs confirm');
  const fix = await api('POST', '/api/engines/home-pc/doctor/fix', { id: 'config', confirm: true });
  assert.equal(fix.status, 200); assert.match(fix.json.did, /wrote the model server settings/);
  assert.ok(fs.existsSync(path.join(tmp, 'cfg', 'llama-swap.yaml')));
  assert.equal((await api('POST', '/api/engines/home-pc/doctor/fix', { id: 'gpu', confirm: true })).status, 502, 'no automatic fix for the GPU');
  // a foreign program on the model server port
  backendMode = 'foreign';
  d = (await api('GET', '/api/engines/home-pc/doctor')).json; backendMode = 'ok';
  const s = d.checks.find((x) => x.id === 'server');
  assert.equal(s.status, 'fail'); assert.match(s.detail, /not the Teknik model server/); assert.equal(s.autofix, false);
  assert.equal(d.checks.find((x) => x.id === 'config').status, 'ok');
});

test('bench: tokens per second per role with advice, kept for later', async () => {
  const r = await api('POST', '/api/engines/home-pc/bench', { confirm: true });
  assert.equal(r.status, 200);
  const j = await until(async () => { const x = (await api('GET', `/api/engines/home-pc/jobs/${r.json.job.id}`)).json; return x.status !== 'running' ? x : null; });
  assert.equal(j.status, 'done', j.error);
  const by = Object.fromEntries(j.result.results.map((x) => [x.role, x]));
  assert.equal(by.main.tokensPerSecond, 42.5); assert.equal(by.main.advice, 'Fast.'); assert.equal(by.main.promptTokensPerSecond, 900);
  assert.equal(by.fast.tokensPerSecond, 3.2); assert.match(by.fast.advice, /too big for this computer/);
  assert.equal((await api('GET', '/api/engines/home-pc/bench')).json.results.length, 2);
});

test('bug report: a .tar.gz download with no secrets in it', async () => {
  const r = await api('POST', '/api/engines/home-pc/bugreport', {});
  assert.equal(r.status, 200); assert.match(r.type, /gzip/); assert.match(r.headers.get('content-disposition'), /teknik-bugreport-.*\.tar\.gz/);
  const out = path.join(tmp, 'report'); fs.mkdirSync(out); fs.writeFileSync(path.join(out, 'r.tgz'), r.buf);
  execFileSync('tar', ['-xzf', 'r.tgz'], { cwd: out });
  const all = execFileSync('sh', ['-c', 'cat */*'], { cwd: out, encoding: 'utf8' });
  const names = execFileSync('sh', ['-c', 'ls */'], { cwd: out, encoding: 'utf8' }).split('\n');
  for (const f of ['status.json', 'doctor.json', 'engine.json', 'engine.log', 'model-server.log', 'models.json', 'bench.json']) assert.ok(names.includes(f), f);
  assert.ok(!all.includes(nodeToken.slice(4)), 'node token leaked'); assert.ok(!all.includes('SECRETSECRETSECRET'), 'hf token leaked'); assert.ok(!all.includes('sk-live-123456'));
});

test('Update Engine end to end: restarting, reconnect with the new version, healthy reported to Core', async () => {
  const check = (await api('GET', '/api/engines/home-pc/update')).json;
  assert.deepEqual([check.engine.current, check.engine.latest, check.engine.available, check.engine.updatable], ['0.0.1', LATEST, true, true]);
  assert.ok(check.engine.changelog.length > 0);
  assert.equal((await api('POST', '/api/engines/home-pc/update', {})).status, 400);
  const r = await api('POST', '/api/engines/home-pc/update', { confirm: true });
  assert.equal(r.status, 200, JSON.stringify(r.json)); assert.deepEqual([r.json.phase, r.json.from, r.json.to], ['restarting', '0.0.1', LATEST]);
  assert.equal((await engineRow()).row.last_update.phase, 'restarting');
  const done = await until(async () => { const { row } = await engineRow(); return row && !row.offline && row.version === LATEST && row.last_update && row.last_update.phase === 'healthy' ? row : null; }, 40000);
  assert.ok(done, `the new Engine came back healthy: ${fs.readFileSync(path.join(tmp, 'engine.out'), 'utf8').slice(-800)}`);
  assert.equal(done.update_available, false); assert.equal(done.last_update.from, '0.0.1');
  assert.equal(JSON.parse(fs.readFileSync(path.join(tree, 'package.json'), 'utf8')).version, LATEST);
  assert.equal(JSON.parse(fs.readFileSync(`${tree}.prev/package.json`, 'utf8')).version, '0.0.1');
  assert.equal(fs.readFileSync(path.join(tree, 'engine', 'update.js'), 'utf8'), fs.readFileSync(path.join(repo, 'node', 'engine', 'update.js'), 'utf8'));
  assert.match(fs.readFileSync(path.join(tmp, 'systemctl.log'), 'utf8'), /--user restart teknik-engine\.service/);
  const rows = (await db.query("SELECT action FROM audit_log WHERE action = 'engine.update'")).rows;
  assert.equal(rows.length, 1);
  // The finalizer must not undo a healthy update after its timeout window.
  await sleep(1000); assert.equal(JSON.parse(fs.readFileSync(path.join(tree, 'package.json'), 'utf8')).version, LATEST);
});

test('Previous version from the app puts 0.0.1 back; after the restart Core sees it and the rollback', async () => {
  const r = await api('POST', '/api/engines/home-pc/update/rollback', { confirm: true });
  assert.equal(r.status, 200); assert.deepEqual([r.json.phase, r.json.to], ['rolled_back', '0.0.1']);
  spawnSync('systemctl', ['--user', 'restart', 'teknik-engine.service'], { env }); // what the Engine's own restart does under systemd
  const row = await until(async () => { const x = (await engineRow()).row; return x && !x.offline && x.version === '0.0.1' ? x : null; });
  assert.ok(row); assert.equal(row.last_update.phase, 'rolled_back'); assert.equal(row.update_available, true);
});
