'use strict';
// The Engine's model registry (packages/hf-models/store.js) on a temp folder with fake GGUF files.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ModelStore, applyConfig, curatedChoice, checkExtraArgs } = require('../packages/hf-models/store');
const curated = require('../packages/hf-models/curated');

const GiB = 1024 ** 3;
const HW = { vramBytes: 16 * GiB, ramBytes: 64 * GiB };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'tk-store-'));
// Fake downloader: writes a small file and reports progress.
const fakeDownload = async (url, dest, opts) => { fs.mkdirSync(path.dirname(dest), { recursive: true }); fs.writeFileSync(dest, 'GGUF'); if (opts.onProgress) opts.onProgress({ done: opts.size, total: opts.size }); };
const tiny = (id, size = 1e9) => ({ repo: `test/${id}-GGUF`, quant: 'Q4_K_M', files: [{ path: `${id}-Q4_K_M.gguf`, size, sha256: null }], mmproj: null, model: `${id}-Q4_K_M.gguf`, info: { blockCount: 28, headCountKv: 8, keyLength: 128, valueLength: 128, ctxTrain: 40960, expertCount: 0 } });

test('add + download + assign + swap are atomic and survive a reload', async () => {
  const dir = tmp(); const st = new ModelStore(dir, { download: fakeDownload, hw: HW });
  const a = st.add(tiny('alpha')); const b = st.add(tiny('beta'));
  assert.throws(() => st.assign(a.id, 'main'), /not downloaded/);
  await st.download(a.id); await st.download(b.id);
  st.assign(a.id, 'main'); st.assign(b.id, 'quick'); // quick is an alias of fast
  assert.deepEqual(st.roles(), { main: a.id, coder: null, fast: b.id });
  st.swap('main', 'quick');
  const again = new ModelStore(dir, { hw: HW });
  assert.deepEqual(again.roles(), { main: b.id, coder: null, fast: a.id });
  assert.equal(a.tuning.fit, 'gpu'); assert.equal(a.tuning.ctx, 32768, 'auto tuning from the header info');
  assert.ok(!fs.readdirSync(dir).some((f) => f.includes('.tmp-')), 'no temp manifests left');
});

test('edit: numbers checked, extra flags allow-listed, auto recomputes', async () => {
  const dir = tmp(); const st = new ModelStore(dir, { download: fakeDownload, hw: HW });
  const a = st.add(tiny('alpha')); await st.download(a.id);
  const e = st.edit(a.id, { name: 'Alpha', tuning: { ctx: 8192, extraArgs: ['--temp', '0.7', '--top-p', '0.9'] } });
  assert.equal(e.name, 'Alpha'); assert.equal(e.tuning.ctx, 8192); assert.equal(e.tuning.auto, false);
  for (const bad of [['--model', '/etc/passwd'], ['--host', '0.0.0.0'], ['--api-key', 'x'], ['--temp', '$(rm -rf /)'], ['rm']]) assert.throws(() => checkExtraArgs(bad), /not allowed|not a flag/, bad.join(' '));
  assert.throws(() => st.edit(a.id, { tuning: { ctx: 10 } }), /range/);
  assert.equal(st.edit(a.id, { tuning: { auto: true } }).tuning.ctx, 32768);
});

test('delete: refused while it holds a role or is loaded, force works and frees the disk', async () => {
  const dir = tmp(); const st = new ModelStore(dir, { download: fakeDownload, hw: HW });
  const a = st.add(tiny('alpha')); await st.download(a.id); st.assign(a.id, 'main');
  assert.throws(() => st.remove(a.id), (e) => e.code === 'in_use' && /Main model/.test(e.message));
  const b = st.add(tiny('beta')); await st.download(b.id);
  assert.throws(() => st.remove(b.id, { loaded: [b.id] }), /loaded/);
  const r = st.remove(a.id, { force: true });
  assert.deepEqual(r.unassigned, ['main']); assert.ok(r.freed > 0);
  assert.equal(fs.existsSync(path.join(dir, a.id)), false);
  assert.equal(st.roles().main, null);
});

test('rescan adopts the old installer layout (flat files, shared projector) and gives roles', () => {
  const dir = tmp();
  for (const f of ['Qwen3-VL-30B-A3B-Instruct-Q4_K_M.gguf', 'mmproj-F16.gguf', 'gpt-oss-20b-MXFP4.gguf', 'My-Model-Q5_K_M-00001-of-00002.gguf', 'My-Model-Q5_K_M-00002-of-00002.gguf']) fs.writeFileSync(path.join(dir, f), 'GGUF');
  fs.mkdirSync(path.join(dir, 'whisper')); fs.writeFileSync(path.join(dir, 'whisper', 'ggml-large.gguf'), 'x');
  fs.writeFileSync(path.join(dir, 'half.gguf'), 'x'); fs.writeFileSync(path.join(dir, 'half.gguf.part'), 'x');
  const st = new ModelStore(dir, { hw: HW });
  const adopted = st.rescan();
  assert.ok(adopted.includes('qwen3-vl-30b') && adopted.includes('gpt-oss-20b'));
  const split = st.list().find((m) => /my-model/.test(m.id));
  assert.equal(split.files.length, 2); assert.match(split.model, /00001-of-00002/);
  assert.ok(!adopted.some((id) => /ggml-large|half/.test(id)), 'skips whisper/ and half-downloaded files');
  assert.equal(st.get('qwen3-vl-30b').mmproj.path, 'mmproj-F16.gguf');
  assert.deepEqual(st.roles(), { main: 'qwen3-vl-30b', coder: null, fast: 'gpt-oss-20b' });
  assert.deepEqual(st.rescan(), [], 'idempotent');
  // Deleting the flat VL model keeps files other models still use, removes its own.
  st.remove('qwen3-vl-30b', { force: true });
  assert.equal(fs.existsSync(path.join(dir, 'Qwen3-VL-30B-A3B-Instruct-Q4_K_M.gguf')), false);
});

test('llama-swap config: one entry per role with tuning, extras and GPU/CPU groups', async () => {
  const dir = tmp(); const st = new ModelStore(dir, { download: fakeDownload, hw: HW }); st.freeBytes = () => 1e12; // fake files are tiny; the real disk does not matter here
  const c = curatedChoice(curated.byId('qwen3-vl-30b'));
  const e = st.add(c, { id: 'qwen3-vl-30b', name: 'Qwen3 VL 30B' }); await st.download(e.id); st.assign(e.id, 'main');
  assert.equal(e.tuning.fit, 'partial'); assert.ok(e.tuning.nCpuMoe >= 17 && e.tuning.nCpuMoe <= 21, `n-cpu-moe ${e.tuning.nCpuMoe}`);
  st.edit(e.id, { tuning: { extraArgs: ['--temp', '0.6'] } });
  const y = st.configYaml({ server: '/opt/llama-server', extras: { yaml: '  "whisper":\n    cmd: whisper-server', gpu: ['image'], cpu: ['whisper', 'tts'] } });
  assert.match(y, /"main":/); assert.match(y, /--mmproj/); assert.match(y, /--n-cpu-moe \d+/); assert.match(y, /--temp 0\.6/);
  assert.match(y, /use: group/); assert.match(y, /"gpu":[\s\S]*- "main"\n\s+- "image"/); assert.match(y, /"cpu":[\s\S]*- "whisper"\n\s+- "tts"/);
  st.edit(e.id, { tuning: { vision: false } });
  assert.doesNotMatch(st.configYaml({ server: '/s' }), /--mmproj/, 'vision off drops the projector');
});

test('applyConfig restores the previous config when the engine does not come back', async () => {
  const dir = tmp(); const conf = path.join(dir, 'llama-swap.yaml');
  fs.writeFileSync(conf, 'OLD');
  let restarts = 0;
  await assert.rejects(applyConfig(conf, 'NEW', { restart: async () => { restarts++; }, healthy: async () => fs.readFileSync(conf, 'utf8') === 'OLD', timeoutMs: 600 }), (e) => e.code === 'rolled_back');
  assert.equal(fs.readFileSync(conf, 'utf8'), 'OLD'); assert.equal(restarts, 2);
  const ok = await applyConfig(conf, 'GOOD', { restart: async () => {}, healthy: async () => true });
  assert.equal(ok.ok, true); assert.equal(fs.readFileSync(conf, 'utf8'), 'GOOD');
});
