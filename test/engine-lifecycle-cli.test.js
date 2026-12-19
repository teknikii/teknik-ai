'use strict';
// Local-only teknik-engine commands, run as the real CLI with HOME, TEKNIK_HOME and the config in a temp folder:
// pair by code against a real Core (own DB teknik_ai_test_life), settings (incl. moving the models folder with
// copy + verify + switch, and its rollback), backend checks, components list, status, doctor --fix,
// update --check, and uninstall keeping the models.
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { writeShim } = require('./engine-lifecycle-helpers');

const envFile = fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8');
process.env.DATABASE_URL = envFile.match(/DATABASE_URL=(.*)/)[1].replace(/\/teknik_ai$/, '/teknik_ai_test_life');
process.env.NODE_ENV = 'test';
const db = require('../core/db');
const auth = require('../core/auth');
const { createServer } = require('../core/server');

const listen = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));
const ENGINE = path.join(__dirname, '..', 'node', 'teknik-engine.js');
let core; let base; let key; let tmp; let backend; let env; let healthy = true;
const cfgFile = () => JSON.parse(fs.readFileSync(path.join(tmp, 'cfg', 'engine.json'), 'utf8'));
// Async: the Core and the fake model server live in this process, so a blocking spawnSync would starve them.
function cli(...args) {
  const input = args[0] && typeof args[0] === 'object' ? args.shift().input : null;
  return new Promise((resolve) => {
    const c = spawn(process.execPath, [ENGINE, ...args], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = ''; let err = ''; c.stdout.on('data', (d) => { out += d; }); c.stderr.on('data', (d) => { err += d; });
    c.stdin.end(input || '');
    const t = setTimeout(() => c.kill(), 60000);
    c.on('close', (code) => { clearTimeout(t); let json = null; try { json = JSON.parse(out); } catch { /* text */ } resolve({ code, out, err, json }); });
  });
}

test.before(async () => {
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await db.migrate();
  key = await auth.createApiKey('owner', 'test');
  core = createServer(); base = `http://127.0.0.1:${await listen(core)}`;
  backend = http.createServer((req, res) => { res.writeHead(healthy ? 200 : 500, { 'content-type': 'application/json' }); res.end('{"data":[]}'); });
  const bport = await listen(backend);
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-lifecli-'));
  for (const d of ['home/models/qwen3-0.6b', 'cfg', 'userhome', 'shim']) fs.mkdirSync(path.join(tmp, d), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'home', 'models', 'qwen3-0.6b', 'Qwen3-0.6B-Q4_0.gguf'), Buffer.alloc(300000, 7));
  fs.writeFileSync(path.join(tmp, 'home', 'models', 'gpt-oss-20b-MXFP4.gguf'), 'GGUF');
  fs.mkdirSync(path.join(tmp, 'home', 'llama.cpp')); fs.writeFileSync(path.join(tmp, 'home', 'llama.cpp', '.tag'), 'b100');
  writeShim(path.join(tmp, 'shim'), { vulkan: ['AMD Radeon RX 7900 XTX (RADV NAVI31)'], bwrapError: 'bwrap: setting up uid map: Permission denied' });
  fs.writeFileSync(path.join(tmp, 'cfg', 'engine.json'), JSON.stringify({ backend: `http://127.0.0.1:${bport}`, name: 'cli-pc', workspace: path.join(tmp, 'ws'), llamaServer: '/opt/llama-server' }));
  env = { ...process.env, HOME: path.join(tmp, 'userhome'), PATH: `${path.join(tmp, 'shim')}:${process.env.PATH}`, TK_SHIM_LOG: path.join(tmp, 'systemctl.log'),
    TEKNIK_HOME: path.join(tmp, 'home'), TEKNIK_CONFIG_DIR: path.join(tmp, 'cfg'), TEKNIK_ENGINE_CONFIG: path.join(tmp, 'cfg', 'engine.json'),
    TEKNIK_FAKE_SERVICES: path.join(tmp, 'svc.log'), TEKNIK_FAKE_VRAM_GB: '16', TEKNIK_HEALTH_TIMEOUT_MS: '2000', TEKNIK_GH_API: `http://127.0.0.1:${bport}/gh` };
  fs.writeFileSync(env.TEKNIK_FAKE_SERVICES, '');
  await cli('models', 'rescan');
});
test.after(async () => { core.closeAllConnections?.(); core.close(); backend.close(); await db.pool.end(); fs.rmSync(tmp, { recursive: true, force: true }); });

test('pair by code: the Engine gets its token from the Core and restarts', async () => {
  const pc = await fetch(`${base}/api/nodes/pair-codes`, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', 'x-teknik-app': '1' }, body: '{"name":"cli-pc"}' }).then((r) => r.json());
  assert.ok(pc.code, JSON.stringify(pc));
  const r = await cli('pair', pc.code, '--core', base, '--json');
  assert.equal(r.code, 0, r.err); assert.equal(r.json.name, 'cli-pc'); assert.ok(!r.out.includes('tn_'), 'the token is not printed');
  const c = cfgFile(); assert.match(c.token, /^tn_/); assert.equal(c.core, base);
  assert.match(fs.readFileSync(env.TEKNIK_FAKE_SERVICES, 'utf8'), /restart teknik-core\.service/);
  const again = await cli('pair', pc.code, '--core', base);
  assert.equal(again.code, 1); assert.match(again.err, /code/i, 'a code works once');
});

test('settings: get, set, and unknown names are refused', async () => {
  const g = await cli('settings', '--json'); assert.equal(g.code, 0, g.err); assert.equal(g.json.name, 'cli-pc');
  assert.ok(!JSON.stringify(g.json).includes(cfgFile().token), 'settings get does not show the token');
  assert.equal((await cli('settings', 'set', 'name', 'den-pc', '--json')).json.name, 'den-pc'); assert.equal(cfgFile().name, 'den-pc');
  const bad = await cli('settings', 'set', 'colour', 'blue'); assert.equal(bad.code, 1); assert.match(bad.err, /unknown setting colour/);
});

test('settings set models-dir: copy, verify, switch; a model server that fails there changes nothing', async () => {
  const to = path.join(tmp, 'bigdisk', 'models');
  healthy = false;
  const fail = await cli('settings', 'set', 'models-dir', path.join(tmp, 'bad', 'models'));
  assert.equal(fail.code, 1); assert.match(fail.err, /nothing changed/); assert.equal(cfgFile().modelsDir, undefined);
  healthy = true;
  const r = await cli('settings', 'set', 'models-dir', to, '--json');
  assert.equal(r.code, 0, r.err); assert.equal(r.json.moved, true); assert.ok(r.json.files >= 2); assert.ok(r.json.oldKept);
  assert.equal(cfgFile().modelsDir, to);
  assert.equal(fs.statSync(path.join(to, 'qwen3-0.6b', 'Qwen3-0.6B-Q4_0.gguf')).size, 300000);
  assert.ok(fs.existsSync(path.join(tmp, 'home', 'models', 'gpt-oss-20b-MXFP4.gguf')), 'old folder kept unless --delete-old');
  assert.match(fs.readFileSync(path.join(tmp, 'cfg', 'llama-swap.yaml'), 'utf8'), new RegExp(to.replace(/[/.]/g, '\\$&')));
  const inside = await cli('settings', 'set', 'models-dir', path.join(to, 'sub')); assert.equal(inside.code, 1); assert.match(inside.err, /inside the current one/);
});

test('backend, components list, status and autostart work without a Core link', async () => {
  const b = await cli('backend', 'opencl'); assert.equal(b.code, 1); assert.match(b.err, /vulkan, rocm, cuda or cpu/);
  assert.equal((await cli('backend', '--json')).json.backend, 'vulkan');
  const comps = await cli('components', '--json'); assert.equal(comps.code, 0, comps.err); assert.equal(comps.json.voice, false);
  const s = await cli('status', '--json'); assert.equal(s.code, 0, s.err); assert.equal(s.json.components['llama.cpp'], 'b100'); assert.equal(s.json.services.modelServerHealthy, true);
  assert.match((await cli('status')).out, /Teknik Core/);
  assert.equal((await cli('autostart', 'off', '--json')).json.autostart, 'disabled');
  assert.equal((await cli('autostart', '--json')).json.autostart, 'disabled');
});

test('doctor: exit code 1 with a broken sandbox; --fix rewrites missing model server settings', async () => {
  fs.rmSync(path.join(tmp, 'cfg', 'llama-swap.yaml'));
  const d = await cli('doctor', '--json'); assert.equal(d.code, 1);
  const by = Object.fromEntries(d.json.checks.map((c) => [c.id, c]));
  assert.equal(by.gpu.status, 'ok'); assert.match(by.gpu.detail, /RX 7900 XTX/);
  assert.equal(by.sandbox.status, 'fail'); assert.equal(by.config.status, 'fail');
  assert.match((await cli('doctor')).out, /Fix: /);
  const f = await cli('doctor', '--fix'); assert.match(f.out, /fixed config/);
  assert.ok(fs.existsSync(path.join(tmp, 'cfg', 'llama-swap.yaml')));
});

test('update --check asks the paired Core for the newest Engine', async () => {
  const r = await cli('update', '--check', '--json');
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json.engine.latest, JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'node', 'package.json'), 'utf8')).version);
  assert.equal(r.json.engine.updatable, false, 'running from the repo, not an installed teknik-engine folder');
  const u = await cli('update'); assert.equal(u.code, 1); assert.match(u.err, /desktop app; it updates itself/);
});

test('uninstall --yes keeps the models and removes the rest', async () => {
  const models = cfgFile().modelsDir;
  const ask = await cli('uninstall');
  assert.equal(ask.code, 1); assert.match(ask.err, /pass --yes/);
  const r = await cli('uninstall', '--yes', '--json'); assert.equal(r.code, 0, r.err);
  assert.ok(fs.existsSync(path.join(models, 'qwen3-0.6b', 'Qwen3-0.6B-Q4_0.gguf')), 'models kept');
  assert.equal(fs.existsSync(path.join(tmp, 'home', 'llama.cpp')), false);
  assert.equal(fs.existsSync(path.join(tmp, 'cfg', 'engine.json')), false, 'settings removed without --keep-config');
});
