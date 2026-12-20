'use strict';
// Models already on this computer are found and reused (never downloaded twice), from Teknik's own folder,
// the installer's folder, or folders the user adds; rescan adopts unknown GGUFs with a role guess.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { ModelStore, curatedChoice } = require('../packages/hf-models/store');
const hf = require('../packages/hf-models');
const extras = require('../packages/hf-models/extras');
const setup = require('../packages/hf-models/setup');

const HEADER = zlib.gunzipSync(fs.readFileSync(path.join(__dirname, 'fixtures', 'hf', 'qwen3-0.6b-header.gguf.gz')));
const HW = { vramBytes: 16 * 1073741824, ramBytes: 64 * 1073741824, gpu: 'Test GPU' };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'tk-reuse-'));
const sparse = (f, size) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.closeSync(fs.openSync(f, 'w')); fs.truncateSync(f, size); };

test('download() reuses a copy in another known folder: hard link on the same disk, no download, sha256 checked later', async () => {
  const own = tmp(); const installer = tmp();
  const c = hf.curated.byId('gpt-oss-20b'); const choice = curatedChoice(c);
  const body = crypto.randomBytes(4096);
  const f = path.join(installer, choice.files[0].path); fs.writeFileSync(f, body);
  choice.files[0].size = body.length; choice.files[0].sha256 = crypto.createHash('sha256').update(body).digest('hex'); choice.size = body.length;
  let downloads = 0;
  const st = new ModelStore(own, { hw: HW, folders: [installer], download: async () => { downloads++; } });
  st.add(choice, { id: c.id, name: c.name });
  assert.equal(st.findExisting(st.get(c.id)).all, true, 'found by name and size');
  const progress = [];
  await st.download(c.id, { onProgress: (p) => progress.push(p) });
  assert.equal(downloads, 0, 'nothing downloaded');
  assert.ok(progress.some((p) => p.reused), 'progress says it was reused');
  assert.equal(st.present(st.get(c.id)), true);
  const dest = path.join(own, c.id, choice.files[0].path);
  assert.equal(fs.statSync(dest).ino, fs.statSync(f).ino, 'a hard link, not a copy');
  const v = await st.verifyReused(c.id);
  assert.deepEqual(v, { ok: true, checked: 1, mismatched: [] });
  // Deleting the model in Teknik leaves the user's original alone.
  st.remove(c.id, { force: true });
  assert.ok(fs.existsSync(f));
});

test('a copy on another disk is used where it is (no copy), and a wrong size is not a match', async () => {
  const own = tmp(); const other = tmp();
  const c = hf.curated.byId('gpt-oss-20b'); const choice = curatedChoice(c);
  sparse(path.join(other, 'deep', 'dir', choice.files[0].path), choice.files[0].size);
  const st = new ModelStore(own, { hw: HW, folders: () => [other], download: async () => { throw new Error('should not download'); } });
  st.add(choice, { id: c.id, name: c.name });
  // Pretend it is another disk: make linking fail.
  const link = fs.linkSync; fs.linkSync = () => { throw Object.assign(new Error('EXDEV'), { code: 'EXDEV' }); };
  try { await st.download(c.id); } finally { fs.linkSync = link; }
  const e = st.get(c.id);
  assert.equal(e.locations[choice.files[0].path], path.join(other, 'deep', 'dir', choice.files[0].path));
  assert.equal(st.paths(e).model, path.join(other, 'deep', 'dir', choice.files[0].path));
  assert.ok(!fs.existsSync(path.join(own, c.id)), 'nothing copied into Teknik\'s folder');
  // A different size is another file.
  const st2 = new ModelStore(tmp(), { hw: HW, folders: [other] });
  const wrong = { ...choice, files: [{ ...choice.files[0], size: 123 }] };
  assert.equal(st2.findExisting(wrong).all, false);
});

test('rescan adopts unknown GGUFs from every known folder with a family and role guess; image/voice files are skipped', () => {
  const own = tmp(); const big = tmp();
  fs.writeFileSync(path.join(big, 'Qwen3-0.6B-abliterated-Q8_0.gguf'), Buffer.concat([HEADER, Buffer.alloc(1024)]));
  fs.mkdirSync(path.join(big, 'image')); fs.writeFileSync(path.join(big, 'image', 'Chroma1-HD-Q4_K_M.gguf'), 'x');
  fs.mkdirSync(path.join(big, 'whisper')); fs.writeFileSync(path.join(big, 'whisper', 'ggml-large-v3-turbo-q5_0.bin'), 'x');
  const coder = path.join(own, 'my-coder-Q4_K_M.gguf'); fs.writeFileSync(coder, Buffer.concat([HEADER, Buffer.alloc(64)]));
  const st = new ModelStore(own, { hw: HW, folders: [big] });
  const adopted = st.rescan();
  assert.equal(adopted.length, 2, adopted.join());
  const ext = st.list().find((e) => e.locations);
  assert.equal(ext.guess.family, 'qwen3'); assert.equal(ext.guess.role, 'fast', 'small model: Quick');
  assert.equal(ext.layers, 28, 'layers from the GGUF header');
  assert.equal(st.paths(ext).model, path.join(big, 'Qwen3-0.6B-abliterated-Q8_0.gguf'));
  assert.equal(st.list().find((e) => !e.locations).guess.role, 'coder', 'coder in the name');
  assert.deepEqual(st.roles(), { main: null, coder: null, fast: null }, 'guesses never change roles');
  assert.deepEqual(st.rescan(), [], 'a second rescan finds nothing new');
  // The pickers preselect by the guess.
  const picks = setup.initialPicks({ hw: HW, st, defaults: { main: 'qwen3-vl-30b', fast: 'gpt-oss-20b' } });
  assert.equal(picks.coder.id, st.list().find((e) => !e.locations).id);
  assert.equal(picks.fast.id, ext.id);
  assert.equal(picks.main.kind, 'curated');
  const opts = setup.roleOptions('fast', HW, st);
  assert.equal(opts[0].source, 'found');
});

test('extras: installed voice and Chroma are found in any known folder; only missing files count', () => {
  const a = tmp(); const b = tmp();
  fs.mkdirSync(path.join(a, 'image'), { recursive: true }); fs.writeFileSync(path.join(a, 'image', 'Chroma1-HD-Q4_K_M.gguf'), 'x');
  fs.mkdirSync(path.join(b, 'stuff', 'w'), { recursive: true }); fs.writeFileSync(path.join(b, 'stuff', 'w', 'ggml-large-v3-turbo-q5_0.bin'), 'x');
  const inst = extras.installed([a, b]);
  assert.equal(inst.voice, true); assert.equal(inst.images, true); assert.equal(inst.imageModel, 'chroma'); assert.equal(inst.zimage, false);
  const left = extras.plan({ voice: true, images: true, imageModel: 'chroma' }, [a, b]).filter((f) => !f.have).map((f) => f.dest);
  assert.deepEqual(left.sort(), ['image/ae.safetensors', 'image/t5-v1_1-xxl-encoder-Q5_K_M.gguf']);
});
