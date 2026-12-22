'use strict';
// Teknik Core on Android (docs/plans/android-core.md AC2, contracts section 47): the runtime as the app's :core
// service starts it. No shell on stdin, the ready event as a file, the model server programs from the app's native
// library folder (lib*.so, never downloaded), POST /quit for Stop, and the phone's fit rule.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const MAIN = path.join(ROOT, 'packages/core-runtime/main.js');
const GiB = 1024 ** 3;

const started = [];
test.after(() => { for (const c of started) if (c.exitCode === null) c.kill(); });

const waitFor = async (fn, ms = 30000) => {
  const end = Date.now() + ms;
  for (;;) { const v = fn(); if (v) return v; if (Date.now() > end) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 100)); }
};

test('Android start: no stdin, the ready file, programs from --bin, POST /quit removes the file and exits', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-android-core-'));
  const data = path.join(tmp, 'core'); const bin = path.join(tmp, 'lib'); const ready = path.join(tmp, 'core-ready.json');
  fs.mkdirSync(bin);
  // This test runs on Linux, so the names are the Linux ones; the Android names are checked below.
  for (const n of ['llama-server', 'llama-swap']) fs.writeFileSync(path.join(bin, n), '#!/bin/sh\n', { mode: 0o755 });
  fs.writeFileSync(ready, 'stale'); // a file from an earlier run is never taken for this one
  const child = spawn(process.execPath, [MAIN, '--data', data, '--resources', ROOT, '--bin', bin, '--ready-file', ready, '--no-stdin'], {
    cwd: ROOT, env: { ...process.env, TEKNIK_CORE_DATA: data, TEKNIK_ENV_FILE: path.join(tmp, 'missing.env') }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  started.push(child);
  let out = ''; child.stdout.on('data', (c) => { out += c; }); child.stderr.resume();
  const exited = new Promise((r) => child.on('exit', (code) => r(code)));
  const info = await waitFor(() => { try { const j = JSON.parse(fs.readFileSync(ready, 'utf8')); return j.control ? j : null; } catch { return null; } });
  assert.match(info.control, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.ok(info.token.length >= 16);
  assert.equal(info.pid, child.pid);
  assert.equal(info.data, data);
  assert.equal(fs.statSync(ready).mode & 0o077, 0, 'only this app may read the token');
  // stdin is closed from the start (no shell): the runtime keeps running.
  await new Promise((r) => setTimeout(r, 800));
  assert.equal(child.exitCode, null, 'still running with no stdin');
  const said = out.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return {}; } }).find((j) => j.event === 'ready');
  assert.equal(said && said.control, info.control, 'the ready event is still printed');
  assert.ok(!out.includes(info.token), 'stdout (the system log on a phone) never carries the token');
  const h = { 'x-teknik-control': info.token };
  const health = await (await fetch(`${info.control}/health`, { headers: h })).json();
  const runtime = health.checks.find((c) => c.id === 'runtime');
  assert.equal(runtime.ok, true, 'llama-server and llama-swap found in --bin: nothing to download');
  // The runtime's own log goes to stdout too (the system log on a phone), so a set-up that fails says why there.
  const bad = await fetch(`${info.control}/folders/add`, { method: 'POST', headers: { ...h, 'content-type': 'application/json' }, body: JSON.stringify({ path: path.join(tmp, 'no-such-folder') }) });
  assert.ok(bad.status >= 400, `an error answer (${bad.status})`);
  await waitFor(() => /^teknik: error: /m.test(out), 5000);
  assert.ok(!out.includes(info.token), 'still no token on stdout');
  // Chromium asks before a page that is not on 127.0.0.1 (http://tauri.localhost) may call it: allowed, token still needed.
  const pre = await fetch(`${info.control}/state`, { method: 'OPTIONS', headers: { origin: 'http://tauri.localhost', 'access-control-request-method': 'GET', 'access-control-request-headers': 'x-teknik-control', 'access-control-request-private-network': 'true' } });
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get('access-control-allow-private-network'), 'true');
  assert.equal((await fetch(`${info.control}/state`)).status, 401);
  assert.equal((await fetch(`${info.control}/quit`, { method: 'POST' })).status, 401, 'quit needs the token');
  const q = await fetch(`${info.control}/quit`, { method: 'POST', headers: h });
  assert.deepEqual(await q.json(), { quitting: true });
  assert.equal(await exited, 0);
  assert.equal(fs.existsSync(ready), false, 'the ready file goes with the runtime');
});

test('the desktop shell protocol is unchanged: no ready file, POST /quit is not offered without a quit handler', async () => {
  const { createControl } = require('../packages/core-runtime/control');
  const { EventEmitter } = require('events');
  const engine = new EventEmitter(); engine.log = () => {};
  const app = new EventEmitter(); app.engine = engine; app.snapshot = () => ({});
  const ctl = createControl(app);
  const port = await ctl.listen(0);
  try {
    const r = await fetch(`http://127.0.0.1:${port}/quit`, { method: 'POST', headers: { 'x-teknik-control': ctl.token } });
    assert.equal(r.status, 404);
  } finally { ctl.server.close(); }
});

test('Android program names: lib<name>.so in the native library folder; never downloaded', async () => {
  const { Engine, binName } = require('../packages/core-runtime/engine/manager');
  assert.equal(binName('llama-server', 'android'), 'libllama-server.so');
  assert.equal(binName('llama-swap', 'android'), 'libllama-swap.so');
  assert.equal(binName('llama-swap', 'linux'), 'llama-swap');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-android-bin-'));
  const bin = path.join(tmp, 'lib');
  fs.mkdirSync(bin);
  const settings = { engine: {}, roles: {}, modelFolders: [] };
  const make = () => new Engine({ dataDir: path.join(tmp, 'data'), hw: { platform: 'android', arch: 'arm64', backend: 'cpu', ramTotal: 12 * GiB }, settings: () => settings, saveSettings: () => {}, swapPort: 1, binDir: bin });
  const none = make();
  assert.equal(none.engineInstalled(), false);
  // The x86_64 emulator build has Node and Core only: no download is tried, the reason is plain.
  await assert.rejects(() => none.installEngine(), (e) => e.code === 'ENGINE_NOT_BUNDLED' && /not part of this build/.test(e.message));
  for (const n of ['libllama-server.so', 'libllama-swap.so', 'libllama.so', 'libggml.so']) fs.writeFileSync(path.join(bin, n), 'x');
  const e = make();
  assert.equal(e.engineInstalled(), true);
  assert.deepEqual(e.binaries(), { server: path.join(bin, 'libllama-server.so'), swap: path.join(bin, 'libllama-swap.so') });
});

test('hardware: Android is a phone that runs models on the CPU', () => {
  const hw = require('../packages/core-runtime/engine/hardware');
  const sys = { platform: 'android', arch: 'arm64', readFile: () => null, readdir: () => [], run: () => { throw new Error('no programs are probed on a phone'); }, totalmem: () => 12 * GiB, freemem: () => 4 * GiB, cpus: () => new Array(8).fill({}) };
  const d = hw.detect(sys);
  assert.equal(d.phone, true);
  assert.equal(d.backend, 'cpu');
  assert.equal(d.gpu, null);
  assert.equal(d.platform, 'android');
  const linux = hw.detect({ ...sys, platform: 'linux', run: () => null });
  assert.equal(linux.phone, undefined, 'a computer is not a phone');
});

test('fit rule on a phone: max(4 GB, 40 percent) kept free; defaults 4B from 12 GB, 1.7B or 0.6B below, none on 4 GB', () => {
  const fit = require('../packages/hf-models/fit');
  const phone = (gib) => ({ platform: 'android', phone: true, ramBytes: gib * GiB });
  const m12 = fit.memoryOf(phone(12));
  assert.equal(m12.phone, true);
  assert.equal(m12.kind, 'cpu');
  assert.ok(Math.abs(m12.reserve - 12 * GiB * 0.4) < 1, '40 percent of 12 GB');
  assert.ok(m12.usable > 7e9 && m12.usable < 8e9, 'about 7 GB for the AI on a 12 GB phone');
  assert.equal(fit.memoryOf(phone(6)).reserve, 4e9, 'at least 4 GB');
  // The same memory on a computer keeps less free.
  assert.ok(fit.memoryOf({ ramBytes: 12 * GiB }).reserve < m12.reserve);
  assert.equal(fit.safeDefaults(phone(16)).main, 'qwen3-4b');
  assert.equal(fit.safeDefaults(phone(12)).main, 'qwen3-4b');
  assert.equal(fit.safeDefaults(phone(8)).main, 'qwen3-1.7b');
  assert.equal(fit.safeDefaults(phone(6)).main, 'qwen3-0.6b');
  assert.equal(fit.safeDefaults(phone(4)).main, null, 'nothing fits easily: nothing is preselected');
  // Every default fits easily (the safe-defaults rule) and the words say phone.
  for (const g of [6, 8, 12, 16]) { const id = fit.safeDefaults(phone(g)).main; assert.equal(fit.fitCurated(id, phone(g)).fit, 'easy', `${id} on ${g} GB`); }
  assert.equal(fit.fitCurated('qwen3-8b', phone(6)).label, 'Too big for this phone');
  assert.equal(fit.fitCurated('qwen3-8b', { ramBytes: 6 * GiB }).label, 'Too big for this computer');
  // A desktop's defaults are unchanged by the phone rule.
  assert.equal(fit.safeDefaults({ ramBytes: 16 * GiB }).main, 'qwen3-4b');
  // The advanced setting still wins on a phone, within its floor.
  assert.equal(fit.memoryOf({ ...phone(12), reserveBytes: 3e9 }).reserve, 3e9);
});

test('extras on Android: voice and pictures say plainly that there is no Android build yet', () => {
  const ex = require('../packages/hf-models/extras');
  const a = ex.availability('android', 'arm64', 'cpu');
  assert.equal(a.voice ? a.voice.ok : a.whisper.ok, false);
  assert.equal(a.images.ok, false);
  assert.match(JSON.stringify(a), /Android/);
  assert.doesNotMatch(JSON.stringify(a), /android ARM/);
});

test('the runtime log on a phone never carries a sign-in link, a key or a token', () => {
  const { quiet } = require(MAIN);
  assert.equal(quiet('open http://127.0.0.1:47320/api/auth/desktop?t=abc.def-123&x=1'), 'open http://127.0.0.1:47320/api/auth/desktop?t=...&x=1');
  assert.equal(quiet('hf: hf_abcdefghijklmnop failed'), 'hf: hf_... failed');
  assert.equal(quiet('Authorization: Bearer sk-123'), 'Authorization: Bearer ...');
  assert.equal(quiet('GET /x?token=secret'), 'GET /x?token=...');
});

test('a phone that may not list its network interfaces still gets a status and sets up', async () => {
  const os = require('os');
  const real = os.networkInterfaces;
  os.networkInterfaces = () => { throw Object.assign(new Error('uv_interface_addresses returned Unknown system error 13'), { code: 'ERR_SYSTEM_ERROR' }); };
  try {
    const { App } = require(MAIN);
    const { dataDir, workspace, BIN } = require('./core-app-helpers');
    const a = new App({ data: await dataDir({}), resources: ROOT, hw: { platform: 'android', arch: 'arm64', backend: 'cpu', gpu: null, ramTotal: 8 * GiB, cpuCores: 8, phone: true, note: '' }, binDir: BIN, workspace: workspace(),
      releases: { llamaCpp: () => { throw new Error('no'); }, llamaSwap: () => { throw new Error('no'); }, hfFile: () => { throw new Error('no'); } } });
    try {
      const snap = a.snapshot();
      assert.ok(snap.hardware.phone, 'the status answers');
      await a.setupLocal(); // what "On this phone" and the smoke test do: Teknik Core's chats start
      assert.match(await a.openUrl(), /^http:\/\/127\.0\.0\.1:\d+\/api\/auth\/desktop\?t=/);
    } finally { await a.shutdown().catch(() => {}); }
  } finally { os.networkInterfaces = real; }
});
