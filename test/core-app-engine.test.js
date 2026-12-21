'use strict';
// Teknik Core desktop app: engine pieces that need no GPU (hardware detection on faked systems,
// model fit math, download resume + checksum, release names, llama-swap config).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { ROOT, HW } = require('./core-app-helpers');

const hardware = require(path.join(ROOT, 'packages/core-runtime/engine/hardware.js'));
const catalog = require(path.join(ROOT, 'packages/core-runtime/engine/catalog.js'));
const { download } = require(path.join(ROOT, 'packages/core-runtime/engine/download.js'));
const releases = require(path.join(ROOT, 'packages/core-runtime/engine/releases.js'));
const { Engine } = require(path.join(ROOT, 'packages/core-runtime/engine/manager.js'));

const GiB = 1024 ** 3;
function fakeSys({ platform = 'linux', arch = 'x64', files = {}, dirs = {}, cmds = {}, ram = 64 * GiB } = {}) {
  return { platform, arch, readFile: (p) => (p in files ? String(files[p]) : null), readdir: (p) => dirs[p] || [],
    run: (cmd) => (cmd in cmds ? cmds[cmd] : null), totalmem: () => ram, freemem: () => ram / 2, cpus: () => new Array(16).fill({}) };
}

test('hardware: AMD Radeon on Linux uses Vulkan and reads VRAM, temperature and load from sysfs', () => {
  const d = '/sys/class/drm/card1/device';
  const sys = fakeSys({ dirs: { '/sys/class/drm': ['card1', 'card1-DP-1', 'renderD128'], [`${d}/hwmon`]: ['hwmon3'] },
    files: { [`${d}/vendor`]: '0x1002', [`${d}/mem_info_vram_total`]: 17163091968, [`${d}/mem_info_vram_used`]: 4e9, [`${d}/hwmon/hwmon3/temp1_input`]: 54000, [`${d}/gpu_busy_percent`]: 37, [`${d}/product_name`]: 'Radeon RX 6900 XT' } });
  const hw = hardware.detect(sys);
  assert.equal(hw.backend, 'vulkan'); assert.equal(hw.gpu.vendor, 'amd'); assert.equal(hw.gpu.vramTotal, 17163091968);
  const live = hardware.live(sys, hw);
  assert.equal(live.vramUsed, 4e9); assert.equal(live.gpuTempC, 54); assert.equal(live.gpuBusy, 37);
});

test('hardware: NVIDIA with a driver uses CUDA; without nvidia-smi it falls back to the CPU and says why', () => {
  const nv = hardware.detect(fakeSys({ cmds: { 'nvidia-smi': 'NVIDIA GeForce RTX 4070, 12282, 900, 48, 3\n' } }));
  assert.equal(nv.backend, 'cuda'); assert.equal(nv.gpu.vramTotal, 12282 * 1024 * 1024);
  const d = '/sys/class/drm/card0/device';
  const nouveau = hardware.detect(fakeSys({ dirs: { '/sys/class/drm': ['card0'] }, files: { [`${d}/vendor`]: '0x10de' } }));
  assert.equal(nouveau.backend, 'cpu'); assert.match(nouveau.note, /driver/);
});

test('hardware: Apple Silicon uses Metal with shared memory; Windows Radeon uses Vulkan; nothing found = CPU', () => {
  const mac = hardware.detect(fakeSys({ platform: 'darwin', arch: 'arm64', ram: 32 * GiB }));
  assert.equal(mac.backend, 'metal'); assert.equal(mac.gpu.vramTotal, Math.round(32 * GiB * 0.7));
  const win = hardware.detect(fakeSys({ platform: 'win32', cmds: { powershell: 'Microsoft Basic Display Adapter|0\r\nAMD Radeon RX 6900 XT|17163091968\r\n' } }));
  assert.equal(win.backend, 'vulkan'); assert.equal(win.gpu.name, 'AMD Radeon RX 6900 XT');
  assert.equal(hardware.detect(fakeSys()).backend, 'cpu');
});

test('catalog: the 16 GB Radeon gets the same tuning the hand-written installer uses', () => {
  const vl = catalog.plan(catalog.byId('qwen3-vl-30b'), HW);
  assert.equal(vl.fits, 'partial'); assert.ok(vl.nCpuMoe >= 17 && vl.nCpuMoe <= 21, `n-cpu-moe ${vl.nCpuMoe}`);
  assert.equal(catalog.plan(catalog.byId('gpt-oss-20b'), HW).fits, 'gpu');
  // WP-U5: the 30B only fits this card by spilling into RAM, so it is never the default; the 8B fits easily.
  assert.equal(catalog.recommend(HW), 'qwen3-vl-8b');
  assert.equal(catalog.recommend({ ...HW, gpu: { vramTotal: 24 * GiB } }), 'qwen3-vl-30b', 'fits a 24 GB card easily');
  assert.equal(catalog.recommend({ ...HW, gpu: { vramTotal: 8 * GiB } }), 'qwen3-vl-8b');
  assert.equal(catalog.recommend({ ...HW, backend: 'cpu', gpu: null, ramTotal: 8 * GiB }), 'qwen3-4b');
  assert.equal(catalog.plan(catalog.byId('qwen3-vl-30b'), { ...HW, backend: 'cpu', gpu: null, ramTotal: 8 * GiB }).fits, 'no');
  const args = catalog.serverArgs(catalog.byId('qwen3-vl-30b'), vl, { model: '/m/a.gguf', mmproj: '/m/mm.gguf' });
  assert.deepEqual(args.slice(0, 4), ['-m', '/m/a.gguf', '--mmproj', '/m/mm.gguf']);
  assert.ok(args.includes('--n-cpu-moe') && args.includes('--jinja') && args.includes('q8_0'));
});

test('releases: the right llama.cpp build per platform and GPU', () => {
  assert.equal(releases.llamaAssetName('b1', 'linux', 'x64', 'vulkan'), 'llama-b1-bin-ubuntu-vulkan-x64.tar.gz');
  assert.equal(releases.llamaAssetName('b1', 'linux', 'x64', 'cuda'), 'llama-b1-bin-ubuntu-cuda-12.8-x64.tar.gz');
  assert.equal(releases.llamaAssetName('b1', 'win32', 'x64', 'vulkan'), 'llama-b1-bin-win-vulkan-x64.zip');
  assert.equal(releases.llamaAssetName('b1', 'darwin', 'arm64', 'metal'), 'llama-b1-bin-macos-arm64.tar.gz');
  assert.equal(releases.llamaAssetName('b1', 'linux', 'arm64', 'cpu'), 'llama-b1-bin-ubuntu-arm64.tar.gz');
});

test('downloads resume from a partial file and are checked against sha256', async () => {
  const data = crypto.randomBytes(300000);
  const sha = crypto.createHash('sha256').update(data).digest('hex');
  let ranges = [];
  const srv = http.createServer((req, res) => {
    const m = /bytes=(\d+)-/.exec(req.headers.range || '');
    ranges.push(m ? Number(m[1]) : 0);
    if (m) { res.writeHead(206, { 'content-length': data.length - Number(m[1]) }); return res.end(data.subarray(Number(m[1]))); }
    res.writeHead(200, { 'content-length': data.length }); res.end(data);
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${srv.address().port}/f`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-dl-'));
  const dest = path.join(dir, 'model.gguf');
  fs.writeFileSync(`${dest}.part`, data.subarray(0, 100000));
  const seen = [];
  await download(url, dest, { sha256: sha, size: data.length, onProgress: (p) => seen.push(p) });
  assert.deepEqual(ranges, [100000], 'resumed with a Range request');
  assert.ok(fs.readFileSync(dest).equals(data));
  assert.ok(!fs.existsSync(`${dest}.part`));
  assert.ok(seen.some((p) => p.verifying));
  // A wrong checksum deletes the file and fails clearly.
  ranges = [];
  await assert.rejects(download(url, path.join(dir, 'bad.gguf'), { sha256: 'f'.repeat(64) }), /checksum mismatch/);
  assert.ok(!fs.existsSync(path.join(dir, 'bad.gguf')) && !fs.existsSync(path.join(dir, 'bad.gguf.part')));
  srv.close();
});

test('engine: llama-swap config lists installed models with tuned flags and preloads the default', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-eng-'));
  let s = { defaultModel: 'qwen3-vl-30b', roles: {}, tuning: { 'gpt-oss-20b': { ctx: 8192 } }, engine: {} };
  for (const id of ['qwen3-vl-30b', 'gpt-oss-20b']) {
    fs.mkdirSync(path.join(dir, 'models', id), { recursive: true });
    for (const f of catalog.byId(id).files) fs.writeFileSync(path.join(dir, 'models', id, f.file), 'x');
  }
  const binDir = path.join(dir, 'bin with space'); fs.mkdirSync(binDir); fs.writeFileSync(path.join(binDir, 'llama-server'), ''); fs.writeFileSync(path.join(binDir, 'llama-swap'), '');
  const e = new Engine({ dataDir: dir, hw: HW, settings: () => s, saveSettings: (p) => { s = { ...s, ...p }; }, swapPort: 1, binDir });
  assert.deepEqual(e.installed().sort(), ['gpt-oss-20b', 'qwen3-vl-30b']);
  assert.deepEqual(e.roles(), { main: 'qwen3-vl-30b', coder: 'qwen3-vl-30b', fast: 'gpt-oss-20b' });
  const cfg = e.swapConfig();
  assert.match(cfg, /^ {2}"qwen3-vl-30b":$/m); assert.match(cfg, /^ {2}"gpt-oss-20b":$/m);
  assert.match(cfg, /--mmproj/); assert.match(cfg, /--n-cpu-moe \d+/); assert.match(cfg, /\\"[^"]*bin with space[^"]*llama-server\\"/, 'paths with spaces are quoted');
  assert.match(cfg, /gpt-oss-20b[\s\S]*-c 8192/, 'per-model tuning applies');
  assert.match(cfg, /preload:\n {6}- "qwen3-vl-30b"/);
});
