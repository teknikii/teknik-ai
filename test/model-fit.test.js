'use strict';
// The one fit rule (packages/hf-models/fit.js) used by the setup sheet, Computers and models, the CLI installer and
// teknik-core: the gap kept free for the operating system, safe defaults by measured memory, and one memory budget
// for several picks. Profiles: the owner's 16 GB Mac mini, an 8 GB Mac, a 32 GB Mac, a 24 GB GPU with 64 GB of RAM.
const test = require('node:test');
const assert = require('node:assert');
const fit = require('../packages/hf-models/fit');

const GiB = 1024 ** 3;
const mac = (gib) => ({ platform: 'darwin', arch: 'arm64', unified: true, gpu: { vendor: 'apple' }, backend: 'metal', ramBytes: gib * GiB });
const MAC16 = { ...mac(16), ramBytes: 17.18e9 };
const MAC8 = mac(8);
const MAC32 = mac(32);
const GPU24 = { platform: 'linux', gpu: { vendor: 'nvidia', vramTotal: 24 * GiB }, backend: 'cuda', vramBytes: 24 * GiB, ramBytes: 64 * GiB };
const CPU16 = { platform: 'linux', backend: 'cpu', ramBytes: 16 * GiB };
const near = (a, b, d = 0.05e9) => assert.ok(Math.abs(a - b) <= d, `${a} not near ${b}`);

test('the gap kept free for the OS: max(4 GB, 25 percent), never below max(2 GB, 10 percent)', () => {
  near(fit.memoryOf(MAC16).reserve, 4.295e9);
  near(fit.memoryOf(MAC8).reserve, 4e9);
  near(fit.memoryOf(MAC32).reserve, 8.59e9);
  const g = fit.memoryOf(GPU24);
  near(g.reserve, 1e9); near(g.ramReserve, 64 * GiB * 0.25);
  assert.equal(g.kind, 'gpu');
  // The advanced setting: honoured above the floor, clamped to it below.
  near(fit.reserveOf(17.18e9, 3e9), 3e9);
  near(fit.reserveOf(17.18e9, 0.5e9), 2e9);
  near(fit.reserveOf(64 * GiB, 1e9), 64 * GiB * 0.1);
  near(fit.memoryOf({ ...MAC16, reserveBytes: 1e9 }).reserve, 2e9);
});

test('the owner\'s 16 GB Mac mini: unified memory, 30B models are too big, the default is a small shared Main', () => {
  const m = fit.memoryOf(MAC16);
  assert.equal(m.kind, 'unified');
  near(m.usable, 12.88e9); near(m.comfortable, 7.73e9);
  assert.equal(fit.fitCurated('qwen3-vl-30b', MAC16).fit, 'no');
  assert.equal(fit.fitCurated('qwen3-coder-30b', MAC16).fit, 'no');
  assert.equal(fit.fitCurated('gpt-oss-20b', MAC16).fit, 'no');
  const f8 = fit.fitCurated('qwen3-vl-8b', MAC16);
  assert.equal(f8.fit, 'easy'); assert.equal(f8.label, 'Fits easily');
  assert.ok(f8.loaded <= m.comfortable);
  const d = fit.safeDefaults(MAC16);
  assert.deepStrictEqual([d.main, d.coder, d.fast], ['qwen3-vl-8b', 'qwen3-vl-8b', 'qwen3-vl-8b']);
  assert.deepStrictEqual(d.shared, { coder: true, fast: true });
  // Memory already in use shrinks it, never below half of what is left after the reserve.
  const busy = fit.memoryOf({ ...MAC16, availableBytes: 6e9 });
  near(busy.usable, 12.88e9 / 2);
});

test('8 GB and 32 GB Macs, a 24 GB GPU and a computer without a GPU', () => {
  assert.equal(fit.safeDefaults(MAC8).main, 'qwen3-4b');
  assert.equal(fit.fitCurated('qwen3-vl-8b', MAC8).fit, 'no');
  const m32 = fit.safeDefaults(MAC32);
  assert.equal(m32.main, 'qwen3-vl-8b');
  assert.equal(fit.fitCurated('qwen3-vl-30b', MAC32).fit, 'tight');
  assert.equal(fit.fitCurated('qwen3-vl-30b', MAC32).label, 'Tight, may slow your computer');
  assert.equal(fit.safeDefaults(GPU24).main, 'qwen3-vl-30b');
  assert.equal(fit.fitCurated('qwen3-coder-30b', GPU24).fit, 'easy');
  assert.equal(fit.safeDefaults(CPU16).main, 'qwen3-4b');
  // Nothing fits: nothing is preselected.
  assert.equal(fit.safeDefaults({ ...mac(4), ramBytes: 4 * GiB }).main, null);
});

test('one budget for several picks: shared counts once, chat models swap, voice stays, overflow is caught', () => {
  const main = { id: 'qwen3-vl-8b' };
  const shared = fit.budgetOf({ main, coder: main, fast: main }, MAC16);
  assert.equal(shared.segments.length, 1);
  assert.deepStrictEqual(shared.segments[0].roles, ['main', 'coder', 'fast']);
  assert.equal(shared.over, false); assert.equal(shared.mode, 'one-at-a-time');
  // Voice and spoken replies stay loaded beside the chat model.
  const withVoice = fit.budgetOf({ main, voice: true, speech: true }, MAC16);
  near(withVoice.used - shared.used, 1.5e9);
  assert.equal(withVoice.over, false);
  // A second, large model for Coder: too big with the other picks.
  const big = fit.budgetOf({ main, coder: { id: 'qwen3-coder-30b' }, voice: true }, MAC16);
  assert.equal(big.over, true);
  assert.equal(big.segments.length, 3);
  // The same picks fit on the 24 GB GPU (voice runs on the CPU there, outside the GPU budget).
  const gpu = fit.budgetOf({ main: { id: 'qwen3-vl-30b' }, coder: { id: 'qwen3-coder-30b' }, voice: true, images: 'zimage' }, GPU24);
  assert.equal(gpu.over, false);
  assert.equal(gpu.segments.find((s) => s.kind === 'voice').counted, false);
  // Images plus big chat on 8 GB: over.
  const small = fit.budgetOf({ main: { id: 'qwen3-4b' }, images: 'chroma', voice: true }, MAC8);
  assert.equal(small.over, true);
  // What is left for a role: the staying add-ons come off.
  const left = fit.budgetFor('coder', { main, voice: true, speech: true }, MAC16);
  near(fit.memoryOf(MAC16).usable - left.usable, 1.5e9);
});

test('memory available now: vm_stat and /proc/meminfo', () => {
  const vm = 'Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free:  1000.\nPages active: 5000.\nPages inactive:  2000.\nPages speculative:  500.\nPages purgeable:  100.\n';
  assert.equal(fit.macAvailable(vm), 3600 * 16384);
  assert.equal(fit.linuxAvailable('MemTotal: 100 kB\nMemAvailable:   2048 kB\n'), 2048 * 1024);
  assert.equal(fit.macAvailable('nothing'), null);
});

// Quant lists (a pasted Hugging Face link, search, the Computer page) follow the same rule: the badge, the
// recommendation and the context. Qwen3 VL 8B quants on the owner's 16 GB Mac mini and on a 24 GB GPU.
const hf = require('../packages/hf-models');
const VL8 = { blockCount: 36, headCountKv: 8, keyLength: 128, valueLength: 128, ctxTrain: 262144, expertCount: 0 };
const quants = (sizes) => ({ quants: Object.entries(sizes).map(([quant, gb]) => ({ quant, files: [{ path: `m-${quant}.gguf`, size: gb * 1e9 }], size: gb * 1e9, first: `m-${quant}.gguf`, quality: { Q4_K_M: 6, Q5_K_M: 7, Q6_K: 8, Q8_0: 9, F16: 10 }[quant] })), mmproj: [] });
const VL8_QUANTS = quants({ Q4_K_M: 5.0, Q5_K_M: 5.9, Q6_K: 6.7, Q8_0: 8.7, F16: 16.4 });

test('quant rows carry the fit rule verdict; a 16 GB Mac is recommended one that fits easily', () => {
  const rows = hf.planQuants(VL8_QUANTS, VL8, MAC16, { mmprojBytes: 0.6e9 });
  for (const r of rows) {
    assert.ok(r.fit && ['easy', 'tight', 'no'].includes(r.fit.fit), `${r.quant} has a fit verdict`);
    assert.equal(r.fit.fits, r.fit.fit);
    assert.equal(r.fit.label, fit.LABEL[r.fit.fit]);
  }
  const by = Object.fromEntries(rows.map((r) => [r.quant, r]));
  assert.equal(by.F16.fit.fit, 'no', 'F16 (16 GB) is too big beside macOS');
  const rec = rows.find((r) => r.recommended);
  assert.equal(rec.fit.fit, 'easy', `recommended ${rec.quant} fits easily`);
  // The context saved for the pick is never larger than the one the fit rule judged best.
  for (const r of rows) assert.ok(r.plan.ctx <= r.fit.ctx || r.fit.fit === 'no', `${r.quant}: ctx ${r.plan.ctx} <= ${r.fit.ctx}`);
});

test('a 24 GB GPU is recommended the best quality up to Q8_0 that fits easily', () => {
  const rows = hf.planQuants(VL8_QUANTS, VL8, GPU24, { mmprojBytes: 0.6e9 });
  const rec = rows.find((r) => r.recommended);
  assert.equal(rec.quant, 'Q8_0');
  assert.equal(rec.fit.fit, 'easy');
});

test('nothing fits: the smallest is recommended and every row says too big', () => {
  const rows = hf.planQuants(quants({ Q4_K_M: 40, Q8_0: 70 }), VL8, MAC8);
  assert.ok(rows.every((r) => r.fit.fit === 'no'));
  assert.equal(rows.find((r) => r.recommended).quant, 'Q4_K_M');
});

test('bestCtx stays within the context the fit rule allows', () => {
  const desc = { weights: 6.7e9, mmproj: 0.6e9, info: VL8, layers: 36, moe: false };
  const f = fit.fitFor(desc, MAC16);
  assert.ok(hf.bestCtx(desc, MAC16).ctx <= f.ctx);
});

test('teknik-core models list works out each installed model label now, not the one saved at download', () => {
  const admin = require('../node/engine/admin');
  const desc = { weights: 18e9, mmproj: 0, info: { ...VL8, blockCount: 48 }, layers: 48, moe: true };
  const entry = { id: 'qwen3-30b', name: 'Qwen3 30B', size: 18e9, roles: ['main'], tuning: { ctx: 16384, fit: 'gpu', fitLabel: 'Fits on your GPU' } };
  const store = { descOf: () => desc };
  const live = admin.view(entry, store, MAC16);
  assert.equal(live.fits, 'no');
  assert.equal(live.fitLabel, fit.LABEL.no);
  assert.equal(live.fit, 'gpu', 'placement saved for tuning stays as it was');
  assert.equal(admin.view(entry).fitLabel, 'Fits on your GPU', 'without hardware the saved label is shown');
});
