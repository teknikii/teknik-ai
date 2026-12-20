'use strict';
// One model manager (node/engine/model-manager.js) for both front doors of Teknik Core on a computer: the desktop
// runtime's Engine (packages/core-runtime/engine/manager.js) and the headless teknik-core's admin ops
// (node/engine/admin.js, dashboard-ops.js). No network: downloads are faked or already on disk.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-mm-'));
const home = path.join(tmp, 'home'); const cfgDir = path.join(tmp, 'cfg');
Object.assign(process.env, { TEKNIK_HOME: home, TEKNIK_CONFIG_DIR: cfgDir, TEKNIK_ENGINE_CONFIG: path.join(cfgDir, 'engine.json'), TEKNIK_FAKE_VRAM_GB: '16', TEKNIK_FAKE_SERVICES: path.join(tmp, 'services.log') });
for (const k of ['TEKNIK_MODELS_DIR', 'TEKNIK_CORE', 'HF_TOKEN']) delete process.env[k];

const { ModelManager } = require('../node/engine/model-manager');
const { Engine } = require('../packages/core-runtime/engine/manager');
const admin = require('../node/engine/admin');
const common = require('../node/engine/common');
const { curatedChoice } = require('../packages/hf-models/store');
const hf = require('../packages/hf-models');
const HW = { platform: 'linux', arch: 'x64', backend: 'vulkan', gpu: { vendor: 'amd', name: 'Test GPU', vramTotal: 16 * 1024 ** 3 }, ramTotal: 64 * 1024 ** 3, cpuCores: 8, note: '' };

test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

// Puts a curated model's files where the store looks for them.
function place(st, id) {
  const e = st.add(curatedChoice(hf.curated.byId(id)), { id, name: hf.curated.byId(id).name });
  for (const f of e.files) { const p = st.filePath(e, f.path); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, 'fake gguf'); }
  return e;
}

test('both front doors use the same model manager', () => {
  const data = path.join(tmp, 'desk'); let s = {};
  const e = new Engine({ dataDir: data, hw: HW, settings: () => ({ engine: {}, ...s }), saveSettings: (p) => { s = { ...s, ...p }; }, swapPort: 1, releases: { hfFile: async () => null } });
  assert.ok(e.models instanceof ModelManager);
  assert.ok(admin.modelManager(common.store()) instanceof ModelManager);
  assert.equal(e.modelsDir, path.join(data, 'models'));
  assert.strictEqual(e.downloads, e.models.downloads, 'one list of running downloads');
});

test('desktop: a second download of the same model waits for the first instead of starting another', async () => {
  const data = path.join(tmp, 'desk2'); let s = {}; let calls = 0;
  const download = async (url, dest) => { calls += 1; await new Promise((r) => setTimeout(r, 80)); fs.mkdirSync(path.dirname(dest), { recursive: true }); fs.writeFileSync(dest, 'fake gguf'); return { path: dest }; };
  const e = new Engine({ dataDir: data, hw: HW, settings: () => ({ engine: {}, ...s }), saveSettings: (p) => { s = { ...s, ...p }; }, swapPort: 1, download, releases: { hfFile: async () => null } });
  const progress = []; e.on('progress', (p) => progress.push(p));
  const files = hf.curated.byId('qwen3-0.6b').files.length;
  await Promise.all([e.downloadModel('qwen3-0.6b'), e.downloadModel('qwen3-0.6b')]);
  assert.equal(calls, files, 'each file downloaded once');
  assert.ok(e.isInstalled('qwen3-0.6b'));
  assert.equal(e.roles().main, 'qwen3-0.6b', 'the first model becomes Main');
  assert.ok(progress.some((p) => p.id === 'qwen3-0.6b' && p.finished));
  assert.equal(e.downloads.size, 0);
  await assert.rejects(e.downloadModel('no-such-model'), /unknown model no-such-model/);
});

test('headless: models.add of a curated model already here keeps its entry and tuning', async () => {
  const st = common.store();
  place(st, 'qwen3-4b');
  st.edit('qwen3-4b', { tuning: { ctx: 12345 } });
  const r = await admin.run('models.add', { curated: 'qwen3-4b', role: 'coder', apply: false, confirm: true });
  assert.equal(r.model, 'qwen3-4b');
  let j; for (let i = 0; i < 100; i++) { j = await admin.run('jobs.get', { id: r.job.id }); if (j.status !== 'running') break; await new Promise((x) => setTimeout(x, 20)); }
  assert.equal(j.status, 'done', j.error);
  const e = common.store().get('qwen3-4b');
  assert.equal(e.tuning.ctx, 12345, 'the owner\'s tuning stays');
  assert.equal(common.store().roles().coder, 'qwen3-4b');
  await assert.rejects(admin.run('models.add', { curated: 'nope', confirm: true }), /no curated model nope/);
  await assert.rejects(admin.run('models.add', { confirm: true }), /owner\/repo or a curated id/);
});

test('headless: a new primary models folder keeps the models (and roles) already downloaded', async () => {
  const st = common.store();
  st.assign('qwen3-4b', 'main');
  const oldDir = path.resolve(common.paths().models);
  const next = path.join(tmp, 'bigdisk', 'models');
  await assert.rejects(admin.run('models.folders', { action: 'primary', path: next }), /confirm/);
  const r = await admin.run('models.folders', { action: 'primary', path: next, confirm: true });
  assert.equal(r.modelsDir, path.resolve(next));
  assert.equal(common.readConfig().modelsDir, path.resolve(next), 'saved in engine.json');
  assert.ok(r.folders.some((f) => f.path === oldDir && f.added && !f.primary), 'the old folder stays a known folder');
  const after = common.store();
  assert.equal(after.dir, path.resolve(next));
  assert.equal(after.roles().main, 'qwen3-4b', 'Main still points at the model');
  assert.ok(after.present(after.get('qwen3-4b')), 'its files are still found where they are');
  assert.equal(after.get('qwen3-4b').tuning.ctx, 12345);
  // Folders: a missing one is refused; the primary one cannot be removed; removing the old one forgets its models.
  await assert.rejects(admin.run('models.folders', { action: 'add', path: path.join(tmp, 'missing'), confirm: true }), /does not exist/);
  await assert.rejects(admin.run('models.folders', { action: 'remove', path: next, confirm: true }), /where new models go/);
  const rm = await admin.run('models.folders', { action: 'remove', path: oldDir, confirm: true });
  // (The old folder is teknik-core's default one, which is always looked in; it is no longer an added folder.)
  assert.ok(!rm.folders.some((f) => f.path === oldDir && f.added));
  assert.ok(!(common.readConfig().modelFolders || []).includes(oldDir));
  assert.equal(common.store().roles().main, null, 'a role held by a model from a removed folder is emptied');
  const list = await admin.run('models.folders', {});
  assert.deepEqual(list.adopted, []);
});

test('headless: one extras writer (hf-models swapEntries) for components and the dashboard', () => {
  const local = require('../node/engine/local');
  const p = common.paths();
  // Nothing installed: empty extras.
  let r = local.writeExtras();
  assert.deepEqual([r.gpu, r.cpu, r.imageModel], [[], [], null]);
  // A whisper server and its model in the models folder: the whisper entry, quoted the same way as the desktop's.
  const ws = path.join(p.home, 'whisper', 'whisper-server'); fs.mkdirSync(path.dirname(ws), { recursive: true }); fs.writeFileSync(ws, '#!/bin/sh\n', { mode: 0o755 });
  const wm = path.join(p.models, 'whisper', 'ggml-large-v3-turbo-q5_0.bin'); fs.mkdirSync(path.dirname(wm), { recursive: true }); fs.writeFileSync(wm, 'x');
  r = local.writeExtras();
  assert.deepEqual(r.cpu, ['whisper']);
  const yaml = fs.readFileSync(p.extrasYaml, 'utf8');
  const want = require('../packages/hf-models/extras').swapEntries({ voice: true, images: true, imageModel: 'zimage' }, { whisper: ws, models: p.models, threads: Math.max(1, Math.floor(os.cpus().length / 2)), node: process.execPath }, { 'whisper/ggml-large-v3-turbo-q5_0.bin': wm });
  assert.equal(yaml, `${want.yaml}\n`);
  assert.deepEqual(JSON.parse(fs.readFileSync(p.extrasJson, 'utf8')), { gpu: [], cpu: ['whisper'] });
  // The dashboard's extras.set path writes through the same function: voice off removes it.
  require('../node/engine/dashboard-ops').writeExtrasConfig({ voice: false, images: false });
  assert.equal(fs.readFileSync(p.extrasYaml, 'utf8'), '');
});
