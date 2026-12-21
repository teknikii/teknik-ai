'use strict';
// Model manager over the wire: real Core (own DB teknik_ai_test_hf) + a real teknik-engine process with a temp
// home, fake services (TEKNIK_FAKE_SERVICES), a fake llama-swap health endpoint and a fake Hugging Face.
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const envFile = fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8');
process.env.DATABASE_URL = envFile.match(/DATABASE_URL=(.*)/)[1].replace(/\/teknik_ai$/, '/teknik_ai_test_hf');
process.env.NODE_ENV = 'test';
const db = require('../core/db');
const auth = require('../core/auth');
const { createServer } = require('../core/server');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const listen = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));
let core; let base; let key; let engine; let tmp; let services; let fakeHub; let backend;

async function api(method, p, body, k = key) {
  const r = await fetch(base + p, { method, headers: { authorization: `Bearer ${k}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, json: await r.json().catch(() => null) };
}

test.before(async () => {
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await db.migrate();
  key = await auth.createApiKey('owner', 'test');
  const nodeToken = await auth.createNodeToken('test-pc');
  core = createServer(); base = `http://127.0.0.1:${await listen(core)}`;
  // fake llama-swap (health) and fake Hugging Face (downloads)
  backend = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(req.url === '/running' ? '{"running":[]}' : '{"data":[]}'); });
  const backendPort = await listen(backend);
  fakeHub = http.createServer((req, res) => { if (/\/resolve\/main\//.test(req.url)) { res.writeHead(200, { 'content-length': '4' }); return res.end('GGUF'); } res.writeHead(404); res.end('{}'); });
  const hubPort = await listen(fakeHub);
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-eng-'));
  const cfgDir = path.join(tmp, 'config'); fs.mkdirSync(cfgDir);
  services = path.join(tmp, 'services.log'); fs.writeFileSync(services, '');
  fs.writeFileSync(path.join(cfgDir, 'engine.json'), JSON.stringify({ core: base, token: nodeToken, backend: `http://127.0.0.1:${backendPort}`, name: 'test-pc', workspace: path.join(tmp, 'ws'), llamaServer: '/opt/llama-server', modelsDir: path.join(tmp, 'models') }));
  // two models already on disk (old flat layout) so rescan adopts them
  fs.mkdirSync(path.join(tmp, 'models'));
  for (const f of ['Qwen3-VL-30B-A3B-Instruct-Q4_K_M.gguf', 'mmproj-F16.gguf', 'gpt-oss-20b-MXFP4.gguf']) fs.writeFileSync(path.join(tmp, 'models', f), 'GGUF');
  const env = { ...process.env, TEKNIK_HOME: path.join(tmp, 'home'), TEKNIK_CONFIG_DIR: cfgDir, TEKNIK_ENGINE_CONFIG: path.join(cfgDir, 'engine.json'), TEKNIK_FAKE_SERVICES: services, TEKNIK_FAKE_VRAM_GB: '16', HF_ENDPOINT: `http://127.0.0.1:${hubPort}`, TEKNIK_HEALTH_TIMEOUT_MS: '3000' };
  execFileSync(process.execPath, [path.join(__dirname, '..', 'node', 'teknik-engine.js'), 'models', 'rescan'], { env });
  engine = spawn(process.execPath, [path.join(__dirname, '..', 'node', 'teknik-engine.js'), 'run'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  engine.stderr.on('data', (d) => { if (process.env.DEBUG) process.stderr.write(d); });
  // Core lists the Engine as soon as its connection opens; its capabilities come with the hello right after (the
  // Engine checks its tools first). Wait for the hello, not just the connection.
  for (let i = 0; i < 150; i++) { const r = await api('GET', '/api/engines'); const e = r.json && r.json.data && r.json.data[0]; if (e && e.version) break; await sleep(100); }
});

test.after(async () => { if (engine) engine.kill(); core.closeAllConnections?.(); core.close(); backend.close(); fakeHub.close(); await db.pool.end(); fs.rmSync(tmp, { recursive: true, force: true }); });

test('the Engine advertises the model manager and Core lists it', async () => {
  const r = await api('GET', '/api/engines');
  const e = r.json.data[0];
  assert.equal(e.name, 'test-pc'); assert.equal(e.models_admin, true);
  for (const op of ['models.list', 'models.assign', 'models.delete', 'models.add', 'jobs.get', 'engine.apply']) assert.ok(e.ops.includes(op), op);
  const m = await api('GET', '/api/engines/test-pc/models');
  assert.deepEqual(m.json.roles, { main: 'qwen3-vl-30b', coder: null, fast: 'gpt-oss-20b' });
});

test('changes need confirm:true; assign/swap rewrite the config and restart llama-swap; everything is audited', async () => {
  assert.equal((await api('POST', '/api/engines/test-pc/models/swap', { a: 'main', b: 'quick' })).status, 400);
  const before = fs.readFileSync(services, 'utf8');
  const r = await api('POST', '/api/engines/test-pc/models/swap', { a: 'main', b: 'quick', confirm: true });
  assert.equal(r.status, 200); assert.deepEqual(r.json.roles, { main: 'gpt-oss-20b', coder: null, fast: 'qwen3-vl-30b' });
  assert.match(fs.readFileSync(services, 'utf8').slice(before.length), /restart teknik-llama-swap\.service/);
  const conf = fs.readFileSync(path.join(tmp, 'config', 'llama-swap.yaml'), 'utf8');
  assert.match(conf, /"main":[\s\S]*gpt-oss-20b-MXFP4\.gguf/);
  const rows = (await db.query("SELECT action FROM audit_log WHERE action LIKE 'engine.%'")).rows.map((x) => x.action);
  assert.ok(rows.includes('engine.models.swap'));
});

test('edit validates tuning on the Engine; delete refuses a model that holds a role unless forced', async () => {
  const bad = await api('PATCH', '/api/engines/test-pc/models/gpt-oss-20b', { tuning: { extraArgs: ['--model', '/etc/passwd'] }, confirm: true });
  assert.equal(bad.status, 502); assert.match(bad.json.error.message, /not allowed/);
  const ok = await api('PATCH', '/api/engines/test-pc/models/gpt-oss-20b', { tuning: { ctx: 16384, extraArgs: ['--temp', '0.7'] }, confirm: true });
  assert.equal(ok.status, 200); assert.equal(ok.json.model.tuning.ctx, 16384);
  const del = await api('DELETE', '/api/engines/test-pc/models/qwen3-vl-30b', { confirm: true });
  assert.equal(del.status, 409); assert.match(del.json.error.message, /Quick model/);
  const forced = await api('DELETE', '/api/engines/test-pc/models/qwen3-vl-30b', { confirm: true, force: true });
  assert.equal(forced.status, 200); assert.deepEqual(forced.json.unassigned, ['fast']);
  assert.equal(fs.existsSync(path.join(tmp, 'models', 'Qwen3-VL-30B-A3B-Instruct-Q4_K_M.gguf')), false);
});

test('replace: download a model for a role as a job and poll it', async () => {
  const r = await api('POST', '/api/engines/test-pc/models', { curated: 'qwen3-0.6b', role: 'quick', confirm: true });
  assert.equal(r.status, 200); assert.ok(r.json.job.id);
  let j;
  for (let i = 0; i < 60; i++) { j = (await api('GET', `/api/engines/test-pc/jobs/${r.json.job.id}`)).json; if (j.status !== 'running') break; await sleep(100); }
  assert.equal(j.status, 'done', j.error);
  const m = await api('GET', '/api/engines/test-pc/models');
  assert.equal(m.json.roles.fast, 'qwen3-0.6b');
  assert.ok(fs.existsSync(path.join(tmp, 'models', 'qwen3-0.6b', 'Qwen3-0.6B-Q4_0.gguf')));
});

test('owner only and scoped: a chat-only key and another user are refused', async () => {
  const chatKey = await auth.createApiKey('owner', 'chat-only', ['chat']);
  assert.equal((await api('GET', '/api/engines/test-pc/models', null, chatKey)).status, 403);
  const engKey = await auth.createApiKey('owner', 'engines', ['engines']);
  assert.equal((await api('GET', '/api/engines/test-pc/models', null, engKey)).status, 200);
  const other = await auth.createApiKey('someone', 'k');
  assert.equal((await api('GET', '/api/engines/test-pc/models', null, other)).status, 403);
  assert.equal((await api('GET', '/api/engines/nope/models')).status, 404);
});
