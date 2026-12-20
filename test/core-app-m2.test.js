'use strict';
// Teknik Core desktop app, milestone M2: voice and image servers per OS (with reasons where there is no build),
// Kokoro through npm fetched and checked, any Hugging Face link, measured GPU memory per model, GPU numbers on
// Windows/macOS, and reaching this Core from a phone (Tailscale). Offline: every download is a local stand-in.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const zlib = require('zlib');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { ROOT, BIN, HW, dataDir, freePort, waitFor, workspace } = require('./core-app-helpers');

const ex = require('../packages/hf-models/extras');
const hf = require('../packages/hf-models');
const gpumem = require('../packages/hf-models/gpumem');
const { ModelStore } = require('../packages/hf-models/store');
const hardware = require('../packages/core-runtime/engine/hardware');
const remote = require('../node/engine/remote');
const { Engine } = require('../packages/core-runtime/engine/manager');
const { createSettings } = require('../packages/core-runtime/settings');
process.env.TEKNIK_NO_SHARED_FOLDERS = '1';
const GiB = 1024 ** 3;
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const tmp = (p) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); process.on('exit', () => fs.rmSync(d, { recursive: true, force: true })); return d; };

// Asset names from the real release listings (2026-12-20): ggml-org/whisper.cpp b5907, leejet/stable-diffusion.cpp master-1269.
const WHISPER = ['whisper-b5907-xcframework.zip', 'whisper-bin-ubuntu-arm64.tar.gz', 'whisper-bin-ubuntu-x64.tar.gz', 'whisper-bin-win-cpu-arm64.zip', 'whisper-bin-win-cuda-11.8.0-x64.zip',
  'whisper-bin-win-cuda-12.4.0-x64.zip', 'whisper-bin-win-cuda-13.5-arm64.zip', 'whisper-bin-win-opencl-adreno-arm64.zip', 'whisper-bin-Win32.zip', 'whisper-bin-x64.zip', 'whisper-blas-bin-Win32.zip', 'whisper-blas-bin-x64.zip'];
const SD = ['cudart-sd-bin-win-cu12-x64.zip', 'sd-master-91cca69-bin-Darwin-macOS-26.7.3-arm64.zip', 'sd-master-91cca69-bin-Linux-Ubuntu-24.04-x86_64-rocm-10.1.0.zip', 'sd-master-91cca69-bin-Linux-Ubuntu-24.04-x86_64-vulkan.zip',
  'sd-master-91cca69-bin-Linux-Ubuntu-24.04-x86_64.zip', 'sd-master-91cca69-bin-win-cpu-x64.zip', 'sd-master-91cca69-bin-win-cuda12-x64.zip', 'sd-master-91cca69-bin-win-rocm-10.1.0-x64.zip', 'sd-master-91cca69-bin-win-vulkan-x64.zip'];
const one = (re, names) => { if (!re) return null; const m = names.filter((n) => re.test(n)); assert.ok(m.length <= 1, `one asset for ${re}: ${m}`); return m[0] || null; };

test('voice and image servers: exactly one release asset per OS and CPU, a reason where there is none', () => {
  const w = (p, a) => one(ex.whisperAssetRe(p, a), WHISPER);
  assert.equal(w('linux', 'x64'), 'whisper-bin-ubuntu-x64.tar.gz');
  assert.equal(w('linux', 'arm64'), 'whisper-bin-ubuntu-arm64.tar.gz');
  assert.equal(w('win32', 'x64'), 'whisper-bin-x64.zip');
  assert.equal(w('win32', 'arm64'), 'whisper-bin-win-cpu-arm64.zip');
  assert.equal(w('darwin', 'arm64'), null);
  const s = (p, a, b) => one(ex.sdAssetRe(p, a, b), SD);
  assert.match(s('linux', 'x64', 'vulkan'), /x86_64-vulkan\.zip$/);
  assert.match(s('linux', 'x64', 'cuda'), /x86_64-vulkan\.zip$/, 'NVIDIA uses the Vulkan build (no 560 MB CUDA runtime)');
  assert.match(s('linux', 'x64', 'rocm'), /rocm-10\.1\.0\.zip$/);
  assert.match(s('linux', 'x64', 'cpu'), /x86_64\.zip$/);
  assert.match(s('win32', 'x64', 'vulkan'), /win-vulkan-x64/);
  assert.match(s('win32', 'x64', 'cuda'), /win-vulkan-x64/);
  assert.match(s('win32', 'x64', 'cpu'), /win-cpu-x64/);
  assert.match(s('darwin', 'arm64', 'metal'), /Darwin-macOS-26\.7\.3-arm64/);
  for (const [p, a] of [['linux', 'arm64'], ['win32', 'arm64'], ['darwin', 'x64']]) assert.equal(s(p, a, 'vulkan'), null, `${p} ${a}`);

  const mac = ex.availability('darwin', 'arm64', 'metal');
  assert.equal(mac.whisper.ok, false); assert.match(mac.whisper.reason, /brew install whisper-cpp/);
  assert.equal(mac.images.ok, true); assert.equal(mac.tts.ok, true);
  assert.equal(mac.voice.ok, true); assert.match(mac.voice.reason, /^Spoken replies only/);
  const brew = ex.availability('darwin', 'arm64', 'metal', { systemWhisper: '/opt/homebrew/bin/whisper-server' });
  assert.deepEqual([brew.whisper.ok, brew.whisper.source, brew.voice.reason], [true, 'system', null]);
  const intelMac = ex.availability('darwin', 'x64', 'cpu');
  assert.match(intelMac.images.reason, /Apple Silicon Macs only/);
  assert.match(ex.availability('linux', 'arm64', 'cpu').images.reason, /no Linux build for ARM/);
  const all = ex.availability('linux', 'x64', 'vulkan');
  assert.ok(all.whisper.ok && all.images.ok && all.tts.ok && !all.voice.reason);
  const none = ex.availability('freebsd', 'x64', 'cpu');
  assert.equal(none.voice.ok, false); assert.equal(none.images.ok, false);
});

test('llama-swap entries point each server at its own libraries per OS', () => {
  const d = tmp('tk-m2-sw-'); const f = path.join(d, 'whisper', 'ggml-large-v3-turbo-q5_0.bin'); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, 'x');
  const p = { whisper: '/opt/w/bin/whisper-server', node: '/usr/bin/node', tts: '/t/teknik-tts.js', models: d };
  assert.match(ex.swapEntries({ voice: true }, { ...p, platform: 'linux' }, {}).yaml, /LD_LIBRARY_PATH=\/opt\/w\/bin/);
  assert.match(ex.swapEntries({ voice: true }, { ...p, platform: 'darwin' }, {}).yaml, /DYLD_LIBRARY_PATH=\/opt\/w\/bin/);
  const win = ex.swapEntries({ voice: true }, { ...p, platform: 'win32' }, {});
  assert.doesNotMatch(win.yaml, /LIBRARY_PATH|env:/); assert.deepEqual(win.cpu, ['whisper', 'tts']);
});

// ---------- installing voice and images in the desktop app ----------
// A local stand-in for GitHub releases, Hugging Face and the npm registry.
async function standIn() {
  const files = new Map(); // name -> Buffer
  const srv = http.createServer((req, res) => { const b = files.get(decodeURIComponent(req.url.slice(1))); if (!b) { res.writeHead(404); return res.end(); } res.writeHead(200, { 'content-length': b.length }); res.end(b); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  srv.unref(); // a failing test must not hang on it
  const base = `http://127.0.0.1:${srv.address().port}`;
  const work = tmp('tk-m2-pkg-');
  const pack = (name, tree, kind = 'tgz') => {
    const dir = path.join(work, name.replace(/\W/g, '_')); fs.rmSync(dir, { recursive: true, force: true });
    for (const [rel, body] of Object.entries(tree)) { const p = path.join(dir, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, body, { mode: 0o755 }); }
    const out = path.join(work, name);
    if (kind === 'zip') execFileSync('python3', ['-c', 'import shutil,sys; shutil.make_archive(sys.argv[1][:-4], "zip", sys.argv[2])', out, dir]);
    else execFileSync('tar', ['-czf', out, '-C', dir, '.']);
    const b = fs.readFileSync(out); files.set(name, b); return b;
  };
  return { srv, base, files, pack };
}

function makeEngine(data, hw, rel, extra = {}) {
  const st = createSettings(data);
  return new Engine({ dataDir: data, hw, settings: () => st.get(), saveSettings: (p) => st.patch(p), swapPort: 1, releases: rel, noSystemNpm: true, systemWhisper: null, ...extra });
}

test('Voice on an ARM Linux computer: whisper + Kokoro install, Images are skipped with the reason, npm is fetched and checked', async () => {
  const s = await standIn();
  const whisperTgz = s.pack('whisper-bin-ubuntu-arm64.tar.gz', { 'build/bin/whisper-server': '#!/bin/sh\necho fake whisper\n' });
  // npm stand-in: "installs" kokoro-js into node_modules of the folder it runs in.
  const npmTgz = s.pack('npm-test.tgz', { 'package/bin/npm-cli.js': "const fs=require('fs');fs.mkdirSync('node_modules/kokoro-js',{recursive:true});fs.writeFileSync('node_modules/kokoro-js/package.json','{}');fs.writeFileSync('npm-args.json',JSON.stringify(process.argv.slice(2)));\n" });
  const model = crypto.randomBytes(4096); s.files.set('ggml-large-v3-turbo-q5_0.bin', model);
  const asked = [];
  const rel = {
    NPM: { version: 'test', url: `${s.base}/npm-test.tgz`, integrity: `sha512-${crypto.createHash('sha512').update(npmTgz).digest('base64')}` },
    ghAsset: async (repo, re) => {
      asked.push(repo);
      if (repo !== 'ggml-org/whisper.cpp') throw new Error(`asked for ${repo}`);
      assert.ok(re.test('whisper-bin-ubuntu-arm64.tar.gz'));
      return { tag: 'b5907', name: 'whisper-bin-ubuntu-arm64.tar.gz', url: `${s.base}/whisper-bin-ubuntu-arm64.tar.gz`, sha256: sha(whisperTgz), size: whisperTgz.length };
    },
    hfFile: async (repo, file) => ({ url: `${s.base}/${file}`, size: model.length, sha256: sha(model) }),
  };
  const data = await dataDir();
  const e = makeEngine(data, { ...HW, arch: 'arm64' }, rel);
  const before = e.extrasState();
  assert.equal(before.available.images.ok, false); assert.match(before.available.images.reason, /no Linux build for ARM/);
  const st = await e.installExtras({ voice: true, images: true, imageModel: 'zimage' });
  assert.deepEqual(asked, ['ggml-org/whisper.cpp'], 'no image server was looked for');
  assert.deepEqual(st.bins, { whisper: true, sd: false, tts: true });
  assert.deepEqual(st.skipped.map((x) => x.part), ['Images']);
  assert.ok(fs.existsSync(path.join(data, 'models', 'whisper', 'ggml-large-v3-turbo-q5_0.bin')), 'whisper model downloaded and checked');
  assert.ok(!fs.existsSync(path.join(data, 'models', 'image')), 'no image model files for a computer that cannot run them');
  assert.ok(fs.existsSync(path.join(data, 'engine', 'npm', 'package', 'bin', 'npm-cli.js')), 'npm kept for later');
  assert.ok(JSON.parse(fs.readFileSync(path.join(data, 'engine', 'tts', 'npm-args.json'), 'utf8')).includes('install'));
  assert.ok(fs.existsSync(path.join(data, 'engine', 'tts', 'teknik-tts.js')));
  // The model server config runs both voice servers (whisper with its library folder), no image entry.
  e.store.add({ repo: 'a/b', quant: 'Q4_K_M', files: [{ path: 'm.gguf', size: 1 }] }, { id: 'm' });
  fs.mkdirSync(path.join(data, 'models', 'm'), { recursive: true }); fs.writeFileSync(path.join(data, 'models', 'm', 'm.gguf'), 'x');
  const bin = path.join(data, 'bin'); fs.mkdirSync(bin); fs.writeFileSync(path.join(bin, 'llama-server'), ''); e.o.binDir = bin;
  const cfg = e.swapConfig();
  assert.match(cfg, /^ {2}"whisper":$/m); assert.match(cfg, /^ {2}"tts":$/m); assert.doesNotMatch(cfg, /"image":/);
  assert.match(cfg, /LD_LIBRARY_PATH=[^"]*engine\/whisper\/build\/bin/);
  s.srv.close();
});

test('a bad checksum skips only that part: whisper refused, npm refused, nothing half-installed, no throw', async () => {
  const s = await standIn();
  const whisperTgz = s.pack('whisper-bin-ubuntu-x64.tar.gz', { 'bin/whisper-server': '#!/bin/sh\n' });
  s.pack('npm-test.tgz', { 'package/bin/npm-cli.js': '' });
  const rel = {
    NPM: { version: 'test', url: `${s.base}/npm-test.tgz`, integrity: 'sha512-AAAA' },
    ghAsset: async () => ({ tag: 'b1', name: 'whisper-bin-ubuntu-x64.tar.gz', url: `${s.base}/whisper-bin-ubuntu-x64.tar.gz`, sha256: '0'.repeat(64), size: whisperTgz.length }),
    hfFile: async () => { throw new Error('no model download expected'); },
  };
  const data = await dataDir();
  const e = makeEngine(data, HW, rel);
  const st = await e.installExtras({ voice: true, images: false });
  assert.deepEqual(st.skipped.map((x) => x.part), ['Speech to text', 'Spoken replies']);
  assert.match(st.skipped[0].reason, /checksum mismatch/);
  assert.match(st.skipped[1].reason, /did not match its checksum/);
  assert.deepEqual(st.bins, { whisper: false, sd: false, tts: false });
  assert.ok(!fs.existsSync(path.join(data, 'engine', 'npm')), 'the refused npm is not kept');
  assert.ok(!fs.existsSync(path.join(data, 'models', 'whisper')), 'no voice model without a voice server');
  s.srv.close();
});

test('an image server build without sd-server inside is refused and the old one stays', async () => {
  const s = await standIn();
  const zip = s.pack('sd-x-bin-Linux-Ubuntu-24.04-x86_64-vulkan.zip', { 'README.txt': 'no server here' }, 'zip');
  const rel = { ghAsset: async () => ({ tag: 'master-1', name: 'sd-x-bin-Linux-Ubuntu-24.04-x86_64-vulkan.zip', url: `${s.base}/sd-x-bin-Linux-Ubuntu-24.04-x86_64-vulkan.zip`, sha256: sha(zip), size: zip.length }), hfFile: async () => { throw new Error('none'); } };
  const data = await dataDir();
  const e = makeEngine(data, HW, rel);
  const st = await e.installExtras({ voice: false, images: true });
  assert.deepEqual(st.skipped.map((x) => x.part), ['Images']); assert.match(st.skipped[0].reason, /sd-server is not in/);
  assert.ok(!fs.existsSync(path.join(data, 'engine', 'sd.new')) && !fs.existsSync(path.join(data, 'engine', 'sd')));
  s.srv.close();
});

// ---------- any Hugging Face link ----------
test('Hugging Face links: pages, file links, owner/repo[:quant|:file]; other hosts, branches and paths refused', () => {
  const ok = (x, want) => assert.deepEqual(hf.parseRef(x), want, x);
  const R = 'unsloth/Qwen3-8B-GGUF';
  ok('https://huggingface.co/unsloth/Qwen3-8B-GGUF', { repo: R, file: null, quant: null });
  ok('  https://huggingface.co/unsloth/Qwen3-8B-GGUF/tree/main  ', { repo: R, file: null, quant: null });
  ok('https://huggingface.co/unsloth/Qwen3-8B-GGUF/blob/main/Qwen3-8B-Q4_K_M.gguf', { repo: R, file: 'Qwen3-8B-Q4_K_M.gguf', quant: null });
  ok('https://hf.co/unsloth/Qwen3-8B-GGUF/resolve/main/BF16/Qwen3-8B-BF16-00001-of-00002.gguf?download=true', { repo: R, file: 'BF16/Qwen3-8B-BF16-00001-of-00002.gguf', quant: null });
  ok('huggingface.co/unsloth/Qwen3-8B-GGUF', { repo: R, file: null, quant: null });
  ok('hf.co/unsloth/Qwen3-8B-GGUF:q4_k_m', { repo: R, file: null, quant: 'Q4_K_M' });
  ok('unsloth/Qwen3-8B-GGUF:Qwen3-8B-Q6_K.gguf', { repo: R, file: 'Qwen3-8B-Q6_K.gguf', quant: null });
  ok('unsloth/Qwen3-8B-GGUF/Qwen3-8B-Q6_K.gguf', { repo: R, file: 'Qwen3-8B-Q6_K.gguf', quant: null });
  const bad = (x, re) => assert.throws(() => hf.parseRef(x), (e) => e.status === 400 && re.test(e.message), x);
  bad('', /paste/); bad('qwen3', /owner\/repo/); bad('https://evil.example/unsloth/x', /only huggingface\.co/); bad('file:///etc/passwd', /only huggingface\.co/);
  bad('https://huggingface.co/unsloth/x/blob/dev/a.gguf', /main branch/); bad('unsloth/x:../../etc/a.gguf', /not allowed/); bad('unsloth/x/../y/a.gguf', /owner\/repo|not allowed/);
  bad('https://huggingface.co/unsloth/x/discussions', /not a model page/); bad('unsloth/x/mmproj-F16.gguf', /image reader/); bad('unsloth/x:Q4 K', /quantization/);
});

function fakeHub() {
  const FX = path.join(__dirname, 'fixtures', 'hf');
  const HEADER = zlib.gunzipSync(fs.readFileSync(path.join(FX, 'qwen3-0.6b-header.gguf.gz')));
  const res = (status, body, headers = {}) => ({ status, ok: status >= 200 && status < 300, headers: { get: (k) => headers[k.toLowerCase()] ?? null },
    json: async () => JSON.parse(body), arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) });
  return async (url, opts = {}) => {
    const u = new URL(url);
    if (/\/api\/models\/ggml-org\/Qwen3-0\.6B-GGUF\/tree\/main$/.test(u.pathname)) return res(200, fs.readFileSync(path.join(FX, 'tree-ggml-org_Qwen3-0.6B-GGUF.json'), 'utf8'));
    if (/\/tree\/main$/.test(u.pathname)) return res(404, '[]');
    if (/\/resolve\/main\//.test(u.pathname)) {
      const m = String((opts.headers || {}).range || '').match(/bytes=(\d+)-(\d+)?/);
      const a = m ? Number(m[1]) : 0; const b = m && m[2] ? Number(m[2]) + 1 : HEADER.length;
      return res(206, HEADER.subarray(a, Math.min(b, HEADER.length)));
    }
    return res(404, '{}');
  };
}

test('a pasted link is checked against the repo: the linked file or quant is picked, with fit from the GGUF header', async () => {
  hf.clearCache();
  const fetchImpl = fakeHub(); const hw = { vramBytes: 16 * GiB, ramBytes: 64 * GiB };
  const a = await hf.resolveLink('https://huggingface.co/ggml-org/Qwen3-0.6B-GGUF/blob/main/Qwen3-0.6B-Q4_0.gguf', hw, { fetchImpl });
  assert.equal(a.pick.quant, 'Q4_0'); assert.equal(a.info.arch, 'qwen3'); assert.equal(a.pick.plan.fits, 'gpu');
  assert.equal((await hf.resolveLink('ggml-org/Qwen3-0.6B-GGUF:Q8_0', hw, { fetchImpl })).pick.quant, 'Q8_0');
  assert.equal((await hf.resolveLink('ggml-org/Qwen3-0.6B-GGUF', hw, { fetchImpl })).pick.recommended, true);
  await assert.rejects(hf.resolveLink('ggml-org/Qwen3-0.6B-GGUF:Q2_K', hw, { fetchImpl }), (e) => e.status === 404 && /has no Q2_K file \(it has /.test(e.message));
  await assert.rejects(hf.resolveLink('ggml-org/Qwen3-0.6B-GGUF/nope.gguf', hw, { fetchImpl }), (e) => e.status === 404);
});

// ---------- measured GPU memory ----------
test('per-process GPU memory: NVIDIA, AMD/Intel fdinfo (once per client), Windows counters, macOS memory; never throws', async () => {
  const fdinfo = {
    3: 'pos:\t0\ndrm-driver:\tamdgpu\ndrm-client-id:\t42\ndrm-memory-vram:\t5242880 KiB\ndrm-memory-gtt:\t2048 KiB\n',
    4: 'drm-driver:\tamdgpu\ndrm-client-id:\t42\ndrm-memory-vram:\t5242880 KiB\n', // same client, other fd: counted once
    5: 'drm-driver:\tamdgpu\ndrm-client-id:\t43\ndrm-resident-vram:\t1 GiB\ndrm-memory-vram:\t9 GiB\n', // resident preferred
    6: 'flags: 02\n',
  };
  const procs = { 100: [1, 'llama-swap -config x'], 200: [100, '/m/llama-server --port 5 -m /models/a/A.gguf'], 300: [100, '/m/llama-server -m "/models/b/B.gguf"'], 400: [1, '/m/llama-server -m /models/a/A.gguf'] };
  const linux = {
    platform: 'linux',
    readdir: (p) => (p === '/proc' ? [...Object.keys(procs), 'self'] : p === '/proc/200/fdinfo' ? Object.keys(fdinfo) : []),
    readFile: (p) => {
      let m = p.match(/^\/proc\/(\d+)\/stat$/); if (m) return `${m[1]} (x y) S ${procs[m[1]][0]} 1 1`;
      m = p.match(/^\/proc\/(\d+)\/cmdline$/); if (m) return procs[m[1]][1].split(' ').join('\0');
      m = p.match(/^\/proc\/200\/fdinfo\/(\d+)$/); return m ? fdinfo[m[1]] : null;
    },
    run: async () => null,
  };
  const got = await gpumem.measureModels({ models: [{ id: 'a', file: '/models/a/A.gguf' }, { id: 'b', file: '/models/b/B.gguf' }], rootPid: 100, hw: { gpu: { vendor: 'amd' } }, sys: linux });
  assert.deepEqual(got.a, { bytes: 5 * GiB + 1 * GiB, method: 'drm-fdinfo', pid: 200 }, 'pid 400 (not under llama-swap) is ignored');
  assert.equal(got.b, undefined, 'no fdinfo: not measured rather than 0');

  const nv = { platform: 'linux', readdir: linux.readdir, readFile: linux.readFile, run: async (cmd) => (cmd === 'nvidia-smi' ? '200, 9216\n300, [N/A]\n' : null) };
  assert.deepEqual((await gpumem.measureModels({ models: [{ id: 'a', file: '/models/a/A.gguf' }], rootPid: 100, hw: { backend: 'cuda', gpu: { vendor: 'nvidia' } }, sys: nv })).a, { bytes: 9216 * 1024 ** 2, method: 'nvidia-smi', pid: 200 });

  const winList = JSON.stringify([{ ProcessId: 10, ParentProcessId: 1, CommandLine: 'llama-swap.exe' }, { ProcessId: 11, ParentProcessId: 10, CommandLine: '"C:\\T\\llama-server.exe" -m "C:\\Models\\a\\A.gguf"' }]);
  const typeperf = '\r\n"(PDH-CSV 4.0)","\\\\PC\\GPU Process Memory(pid_11_luid_0x0_0x1_phys_0)\\Dedicated Usage","\\\\PC\\GPU Process Memory(pid_11_luid_0x0_0x2_phys_0)\\Dedicated Usage"\r\n"12/20/2026 10:00:00.000","7516192768.000000","0.000000"\r\n';
  const win = { platform: 'win32', readdir: () => [], readFile: () => null, run: async (cmd, args) => (cmd === 'powershell' ? winList : cmd === 'typeperf' && /pid_11_/.test(args[0]) ? typeperf : null) };
  assert.deepEqual((await gpumem.measureModels({ models: [{ id: 'a', file: 'C:/Models/a/A.gguf' }], rootPid: 10, hw: { gpu: { vendor: 'amd' } }, sys: win })).a, { bytes: 7516192768, method: 'windows-gpu-counters', pid: 11 });

  const mac = { platform: 'darwin', readdir: () => [], readFile: () => null, run: async (cmd, args) => (cmd === 'ps' && args[0] === '-axo' ? '  50 1 llama-swap\n  51 50 /x/llama-server -m /Users/me/A.gguf\n' : cmd === 'ps' ? ' 4194304\n' : null) };
  assert.deepEqual((await gpumem.measureModels({ models: [{ id: 'a', file: '/Users/me/A.gguf' }], rootPid: 50, hw: { gpu: { vendor: 'apple' } }, sys: mac })).a, { bytes: 4 * GiB, method: 'unified-memory', pid: 51 });

  for (const broken of [{ platform: 'win32', readdir: () => [], readFile: () => null, run: async () => 'garbage {' }, { platform: 'linux', readdir: () => { throw new Error('boom'); }, readFile: () => null, run: async () => null }]) {
    assert.deepEqual(await gpumem.measureModels({ models: [{ id: 'a', file: '/a.gguf' }], rootPid: 1, hw: {}, sys: broken }), {});
  }
});

test('GPU numbers on Windows and macOS (any maker); unknown ones are listed, never shown as 0', async () => {
  const typeperf = '"(PDH-CSV 4.0)","\\\\PC\\GPU Adapter Memory(luid_0x1_phys_0)\\Dedicated Usage","\\\\PC\\GPU Adapter Memory(luid_0x2_phys_0)\\Dedicated Usage","\\\\PC\\GPU Engine(pid_4_luid_0x1_phys_0_eng_0_engtype_3D)\\Utilization Percentage","\\\\PC\\GPU Engine(pid_9_luid_0x1_phys_0_eng_0_engtype_3D)\\Utilization Percentage"\r\n"12/20/2026","123.0","8589934592.0","30.5","40.1"\r\n';
  const w = await gpumem.liveStats({ platform: 'win32', run: async () => typeperf }, { gpu: { vramTotal: 16 * GiB } });
  assert.deepEqual(w, { vramUsed: 8 * GiB, vramTotal: 16 * GiB, gpuBusy: 71, gpuTempC: null, source: 'windows-gpu-counters' });
  const ioreg = '+-o AGXAcceleratorG14X  <class AGXAccelerator>\n    {\n      "PerformanceStatistics" = {"In use system memory"=6442450944,"Device Utilization %"=37,"Alloc system memory"=9000}\n    }\n';
  const m = await gpumem.liveStats({ platform: 'darwin', run: async () => ioreg }, { gpu: { vramTotal: 22 * GiB } });
  assert.deepEqual([m.vramUsed, m.gpuBusy, m.gpuTempC, m.source], [6 * GiB, 37, null, 'ioreg']);
  const none = await gpumem.liveStats({ platform: 'win32', run: async () => null }, {});
  assert.deepEqual([none.vramUsed, none.gpuBusy], [null, null]);

  const sampler = hardware.createLiveSampler({ backend: 'vulkan', gpu: { vramTotal: 16 * GiB } }, { platform: 'win32', sys: { platform: 'win32', run: async () => typeperf }, every: 60000 });
  assert.equal(sampler.wanted, true);
  await sampler.refresh();
  const live = hardware.merged({ vramUsed: null, vramTotal: 16 * GiB, gpuTempC: null, gpuBusy: null, ramUsed: 1, ramTotal: 2 }, sampler.get());
  assert.deepEqual([live.vramUsed, live.gpuBusy, live.unknown], [8 * GiB, 71, ['gpuTempC']]);
  assert.equal(hardware.createLiveSampler({ backend: 'vulkan' }, { platform: 'linux' }).wanted, false, 'Linux keeps the sysfs probe');
  assert.equal(hardware.createLiveSampler({ backend: 'cuda' }, { platform: 'win32' }).wanted, false, 'NVIDIA keeps nvidia-smi');
});

test('measured GPU memory replaces the estimate: exact for its settings, a correction for others, and auto tuning uses it', () => {
  const d = tmp('tk-m2-store-'); const hw = { vramBytes: 16 * GiB, ramBytes: 64 * GiB };
  const s = new ModelStore(d, { hw });
  const info = { arch: 'qwen3', blockCount: 36, headCountKv: 8, keyLength: 128, valueLength: 128, expertCount: 0, ctxTrain: 40960 };
  s.add({ repo: 'a/Dense-GGUF', quant: 'Q4_K_M', files: [{ path: 'd.gguf', size: 5 * GiB }], info }, { id: 'dense' });
  const before = s.contextOf(s.get('dense'), hw);
  assert.equal(before.estimate.source, 'estimate');
  const meas = 11 * GiB; // much more than the estimate (a big compute buffer on this driver, say)
  const r = s.setMeasured('dense', { bytes: meas, method: 'drm-fdinfo' }, hw);
  assert.equal(r.bytes, meas); assert.equal(r.ctx, before.ctx);
  assert.equal(s.setMeasured('dense', { bytes: meas - GiB, method: 'drm-fdinfo' }, hw), null, 'a smaller reading for the same settings changes nothing');
  const now = s.contextOf(s.get('dense'), hw);
  assert.equal(now.estimate.source, 'measured'); assert.equal(Math.round(now.estimate.total), meas);
  assert.match(now.estimate.label, /^Uses 11\.8 GB of 17\.2 GB GPU memory \(measured\)$/);
  assert.ok(Math.abs(now.estimate.estimated - before.estimate.total) < 1);
  const other = s.contextOf(s.get('dense'), hw, { ctx: 4096 });
  assert.equal(other.estimate.source, 'corrected'); assert.match(other.estimate.label, /corrected by a measurement/);
  const extra = s.measuredExtra(s.get('dense'), hw);
  assert.ok(extra > 0 && other.estimate.total > hf.contextEstimate(s.descOf(s.get('dense')), hw, { ctx: 4096, kvCache: other.kvCache }).total, 'other settings are corrected upward too');
  // Auto tuning plans with the measured number: the context it picks can only shrink.
  const autoBefore = s.autoTuning({ ...s.get('dense'), measured: null }, hw); const autoAfter = s.autoTuning(s.get('dense'), hw);
  assert.ok(autoAfter.ctx <= autoBefore.ctx); assert.ok(extra <= before.estimate.total / 2, 'one odd reading is capped');
  // New settings: a reading for them replaces the old one even if smaller.
  s.edit('dense', { tuning: { ctx: 4096 } });
  assert.equal(s.setMeasured('dense', { bytes: 9 * GiB, method: 'x' }, hw).ctx, 4096);
});

test('the engine measures loaded models under its own llama-swap and the Models/Context pages show it', async () => {
  const data = await dataDir({ models: ['qwen3-4b'] });
  const st = createSettings(data);
  const calls = [];
  const fake = { measureModels: async (a) => { calls.push(a); return Object.fromEntries(a.models.map((m) => [m.id, { bytes: 3.5 * GiB, method: 'drm-fdinfo', pid: 1 }])); } };
  const e = new Engine({ dataDir: data, hw: HW, settings: () => st.get(), saveSettings: (p) => st.patch(p), swapPort: await freePort(), binDir: BIN, gpumem: fake, measureEvery: 60000 });
  await e.start();
  try {
    assert.deepEqual(await e.measureLoaded(), {}, 'nothing loaded yet');
    await fetch(`http://127.0.0.1:${e.o.swapPort}/v1/chat/completions`, { method: 'POST', body: JSON.stringify({ model: 'qwen3-4b', messages: [] }) });
    let models = 0; e.on('models', () => { models++; });
    const got = await e.measureLoaded();
    assert.equal(got['qwen3-4b'].bytes, Math.round(3.5 * GiB));
    assert.equal(calls[0].rootPid, e.child.pid, 'only processes under this llama-swap');
    assert.equal(calls[0].models[0].file, e.store.paths(e.store.get('qwen3-4b')).model);
    assert.equal(models, 1);
    assert.deepEqual(await e.measureLoaded(), {}, 'the same reading again is not news');
    assert.equal(models, 1);
    assert.match(e.store.contextOf(e.store.get('qwen3-4b'), HW).estimate.label, /\(measured\)$/);
    assert.ok(e.measureTimer, 'measuring runs while the server runs');
  } finally { await e.stop(); }
  assert.equal(e.measureTimer, null, 'and stops with it');
  // CPU-only computers never measure.
  const cpu = new Engine({ dataDir: data, hw: { ...HW, backend: 'cpu', gpu: null }, settings: () => st.get(), saveSettings: (p) => st.patch(p), swapPort: 1, gpumem: fake });
  assert.deepEqual(await cpu.measureLoaded(), {});
});

// ---------- reaching this Core from a phone ----------
test('Tailscale: not installed, installed but signed out, connected (with and without tailscale serve)', async () => {
  const none = await remote.tailscaleStatus({ exists: () => false, runCmd: async () => { throw new Error('not run'); }, env: { PATH: '/x' } });
  assert.deepEqual([none.installed, none.running], [false, false]);
  const p0 = remote.plan(none, { port: 47320, lan: false });
  assert.equal(p0.ready, false);
  // Tailscale is one option among several, never the only way.
  assert.deepEqual(p0.options.map((o) => o.id), ['vpn', 'tunnel', 'proxy', 'server']);
  assert.match(p0.options[0].detail, /WireGuard/); assert.match(p0.options[1].detail, /Cloudflare Tunnel/);
  // The user's own address wins and is used as is.
  const own = remote.plan(none, { port: 47320, lan: false, publicUrl: 'https://core.example.com/' });
  assert.deepEqual([own.url, own.publicUrl, own.https, own.ready], ['https://core.example.com', 'https://core.example.com', true, true]);
  assert.equal(remote.plan(none, { port: 47320, publicUrl: 'javascript:alert(1)' }).url, null);

  const where = []; const exists = (f) => { where.push(f); return f === '/Applications/Tailscale.app/Contents/MacOS/Tailscale'; };
  const stopped = await remote.tailscaleStatus({ platform: 'darwin', env: { PATH: '' }, exists, runCmd: async () => JSON.stringify({ BackendState: 'NeedsLogin', Self: {} }) });
  assert.deepEqual([stopped.installed, stopped.running, stopped.state], [true, false, 'NeedsLogin']);
  assert.match(remote.plan(stopped, { port: 47320, lan: true }).steps[0], /sign in/);

  const status = { BackendState: 'Running', CurrentTailnet: { Name: 'me@example.com' }, Self: { DNSName: 'desk.tail1234.ts.net.', HostName: 'desk', TailscaleIPs: ['fd7a:115c::1', '100.101.102.103'] } };
  let serve = {};
  const run = async (bin, args) => (args[0] === 'status' ? JSON.stringify(status) : JSON.stringify(serve));
  const up = await remote.tailscaleStatus({ platform: 'linux', env: { PATH: '/usr/bin' }, exists: (f) => f === '/usr/bin/tailscale', runCmd: run });
  assert.deepEqual([up.running, up.dnsName, up.ip, up.tailnet], [true, 'desk.tail1234.ts.net', '100.101.102.103', 'me@example.com']);
  const lanOff = remote.plan(up, { port: 47320, lan: false });
  assert.equal(lanOff.url, null); assert.equal(lanOff.serveCommand, 'tailscale serve --bg 47320');
  assert.ok(lanOff.steps.some((x) => /tailscale serve --bg 47320/.test(x)) && lanOff.steps.some((x) => /Allow devices on my network/.test(x)));
  assert.equal(remote.plan(up, { port: 47320, lan: true }).url, 'http://desk.tail1234.ts.net:47320');
  serve = { Web: { 'desk.tail1234.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:47320' } } } } };
  const served = remote.plan(await remote.tailscaleStatus({ platform: 'linux', env: { PATH: '/usr/bin' }, exists: (f) => f === '/usr/bin/tailscale', runCmd: run }), { port: 47320, lan: false });
  assert.deepEqual([served.url, served.https, served.ready], ['https://desk.tail1234.ts.net', true, true]);
  assert.ok(!served.steps.some((x) => /tailscale serve/.test(x)), 'no serve step once it is served');
  const broken = await remote.tailscaleStatus({ exists: () => true, runCmd: async () => 'not json', env: { PATH: '/usr/bin' }, platform: 'linux' });
  assert.deepEqual([broken.installed, broken.running], [true, false]);
});

test('desktop app: GET /remote for local and attach mode, and the shared op exists for the terminal', async () => {
  const { App } = require('../packages/core-runtime/main.js');
  const { createControl } = require('../packages/core-runtime/control.js');
  const ts = { installed: true, running: true, dnsName: 'desk.ts.net', ip: '100.1.2.3', serving: [] };
  const data = await dataDir({ settings: { mode: 'local' } });
  const app = new App({ data, resources: ROOT, hw: HW, binDir: BIN, workspace: workspace(), tailscale: async () => ts });
  const ctl = createControl(app); const port = await ctl.listen(0);
  try {
    const get = async (p) => (await fetch(`http://127.0.0.1:${port}${p}`, { headers: { 'x-teknik-control': ctl.token } })).json();
    let r = await get('/remote');
    assert.equal(r.mode, 'local'); assert.equal(r.url, null); assert.match(r.serveCommand, /^tailscale serve --bg \d+$/); assert.equal(r.server, undefined);
    assert.ok(r.options.some((o) => o.id === 'server') && r.options.some((o) => o.id === 'tunnel'));
    await fetch(`http://127.0.0.1:${port}/settings`, { method: 'POST', headers: { 'x-teknik-control': ctl.token, 'content-type': 'application/json' }, body: JSON.stringify({ core: { publicUrl: 'https://desk.example.net' } }) });
    r = await get('/remote');
    assert.equal(r.url, 'https://desk.example.net');
    await fetch(`http://127.0.0.1:${port}/settings`, { method: 'POST', headers: { 'x-teknik-control': ctl.token, 'content-type': 'application/json' }, body: JSON.stringify({ core: { publicUrl: '' } }) });
    app.settings.patch({ core: { ...app.settings.get().core, lan: true } });
    r = await get('/remote');
    assert.equal(r.url, `http://desk.ts.net:${app.settings.get().core.port}`);
    app.settings.patch({ mode: 'attach', attach: { core: 'https://ai.example.org', token: 'tn_x', name: 'pc' } });
    r = await get('/remote');
    assert.deepEqual([r.mode, r.url], ['attach', 'https://ai.example.org']);
    const ex2 = await get('/extras'); assert.ok(ex2.available && ex2.available.voice, 'extras say what this computer can run');
  } finally { ctl.server.close(); app.gpuSampler.stop(); }
  const admin = require('../node/engine/admin');
  const names = admin.listOps().map((o) => o.name);
  for (const n of ['remote.status', 'models.link']) assert.ok(names.includes(n), n);
  await assert.rejects(admin.run('models.link', { ref: 'https://evil.example/a/b' }), /only huggingface\.co/);
});

void waitFor;
