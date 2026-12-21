'use strict';
// Does a model fit this computer, and which models to start with. One function for every place that offers models:
// the first-run sheet (packages/core-runtime setupPlan), Computers and models (control API /models), the installer
// picker (`teknik-core models setup`) and the scripted installer (--defaults). Owner rule: let the person choose;
// never preselect a model that only fits by spilling into RAM or that is bigger than the computer.
//
// The memory budget (what the AI can use). A gap is always kept free for the operating system and open apps:
//   - Unified memory (Apple Silicon) and CPU only: models share memory with the OS and your apps. Kept free:
//     max(4 GB, 25 percent of memory); an advanced setting may change it, never below max(2 GB, 10 percent).
//     Usable is the rest, or less when apps already use more (0.9 x available now, never below half of it so one busy
//     moment does not hide every model). A model "fits easily" when its weights, image reader and context take at most
//     60 percent of usable (and the runtime's own ~1 GB still fits); "tight" when it fits in usable at all.
//   - A phone (Teknik Core on Android): the same, but max(4 GB, 40 percent) is kept free, because Android ends apps
//     that take too much. A 12 GB phone gets about 7 GB for the AI.
//   - A discrete GPU: models live in GPU memory. About 1 GB of it is kept free; the rest is usable. "Fits easily" when
//     everything is on the GPU; "tight" when it needs a spill into RAM, which only happens when the person picks it and
//     confirms, and only into RAM beyond max(4 GB, 25 percent) kept free for the computer; anything more is too big.
// How the runtime loads models (store.configYaml, extras.swapEntries): the Main, Coder and Quick models and the image
// maker are one llama-swap group with swap: true, so they are loaded ONE AT A TIME (the budget is the largest of
// them); speech to text and spoken replies stay loaded beside them (persistent CPU group), so they add to it.
const curated = require('./curated');

const GB = 1e9;
const OVERHEAD = 1.0 * GB;
const RESERVE_MIN = 4 * GB; const RESERVE_SHARE = 0.25; // kept free for the OS and apps: max(4 GB, 25 percent)
const PHONE_RESERVE_SHARE = 0.40; // a phone (Android ends apps that take too much): max(4 GB, 40 percent)
const PHONE_MIN_CTX = 8192; // a phone's preselected model fits easily with at least this much context
const RESERVE_FLOOR = 2 * GB; const RESERVE_FLOOR_SHARE = 0.10; // the advanced setting never goes below max(2 GB, 10 percent)
const VRAM_RESERVE = 1 * GB; // discrete GPU: kept free for the desktop
const COMFORT = 0.60; // "fits easily": weights + context at or under this share of usable
const SPILL = 0.50; // discrete GPU, opted in only: at most this share of the RAM left after the reserve
const LABEL = { easy: 'Fits easily', tight: 'Tight, may slow your computer', no: 'Too big for this computer', over: 'Too big with your other picks' };
const PHONE_LABEL = { ...LABEL, tight: 'Tight, may slow your phone', no: 'Too big for this phone' };
// A phone: Teknik Core on Android (hardware.detect sets phone), or a caller that says so.
const isPhone = (hw = {}) => hw.phone === true || hw.platform === 'android';
const RANK = { easy: 0, tight: 1, no: 2 };
// Memory the extras take while loaded (not their download size): Whisper large-v3-turbo q5 and Kokoro run on the CPU
// and stay loaded; the image makers swap with the chat models (their GPU memory from extras.js).
const EXTRA_MEMORY = { voice: 1.0 * GB, speech: 0.5 * GB, zimage: 8 * GB, chroma: 10 * GB };

// hw: Teknik Core's hardware.detect() ({gpu:{vendor,vramTotal}, ramTotal, backend}), the installer's
// common.hardware() ({vramBytes, ramBytes, unified?}) or a mix; availableBytes is optional (measured free memory).
// The gap kept free for the operating system and apps on `total` bytes of shared memory; `wanted` is the advanced
// setting (bytes), clamped to at least max(2 GB, 10 percent) and to at most total minus 1 GB.
function reserveOf(total, wanted, { phone = false } = {}) {
  const def = Math.max(RESERVE_MIN, total * (phone ? PHONE_RESERVE_SHARE : RESERVE_SHARE));
  if (!Number.isFinite(wanted) || wanted <= 0) return Math.min(def, total);
  const floor = Math.max(RESERVE_FLOOR, total * RESERVE_FLOOR_SHARE);
  return Math.min(Math.max(wanted, floor), Math.max(floor, total - GB));
}

function memoryOf(hw = {}) {
  const ram = hw.ramBytes || hw.ramTotal || 0;
  const gpuObj = hw.gpu && typeof hw.gpu === 'object' ? hw.gpu : null;
  const unified = hw.unified === true || (hw.unified !== false && ((gpuObj && gpuObj.vendor === 'apple') || hw.backend === 'metal'));
  const vram = unified ? 0 : hw.vramBytes != null ? hw.vramBytes : gpuObj && hw.backend !== 'cpu' ? gpuObj.vramTotal || 0 : 0;
  const avail = Number.isFinite(hw.availableBytes) && hw.availableBytes > 0 ? hw.availableBytes : null;
  const phone = isPhone(hw);
  const shared = (total, kind) => {
    const reserve = reserveOf(total, hw.reserveBytes, { phone });
    const base = Math.max(0, total - reserve);
    const usable = avail == null ? base : Math.max(base * 0.5, Math.min(base, avail * 0.9));
    return { kind, total, ram, vram: 0, reserve, usable, comfortable: usable * COMFORT, spill: 0, available: avail, ...(phone ? { phone: true } : {}) };
  };
  if (unified || phone) return shared(ram, phone ? 'cpu' : 'unified');
  if (vram > 0) {
    const reserve = Math.min(VRAM_RESERVE, vram * 0.25);
    const usable = Math.max(0, vram - reserve);
    const ramReserve = reserveOf(ram, hw.reserveBytes);
    return { kind: 'gpu', total: vram, ram, vram, reserve, ramReserve, usable, comfortable: usable, spill: Math.max(0, ram - ramReserve) * SPILL, available: avail };
  }
  return shared(ram, 'cpu');
}

// Bytes of context (KV cache) per token: exact from the GGUF header when known, else the estimate planFor uses.
function kvPerToken(desc) {
  const i = desc.info;
  if (i && i.blockCount && i.headCountKv && i.keyLength) {
    let per = i.blockCount * i.headCountKv * ((i.keyLength || 0) + (i.valueLength || i.keyLength || 0)) * 1.0625;
    if (i.slidingWindow) per *= 0.55;
    return per;
  }
  const layers = desc.layers || (i && i.blockCount) || 32;
  return (desc.kvLight ? 0.25 : 1) * 1024 * (layers / 48) * 49;
}

// The memory a model takes while loaded: {loaded: weights + image reader + context, need: plus the runtime}.
function memoryNeed(desc, ctx) {
  const loaded = (desc.weights || 0) + (desc.mmproj || 0) + kvPerToken(desc) * ctx + (desc.extra || 0);
  return { loaded, need: loaded + OVERHEAD };
}

// How a need compares with a budget. budget: memoryOf(hw), or {...memoryOf(hw), usable, comfortable} shrunk by
// other picks. -> 'easy' | 'tight' | 'no'
function judge(loaded, need, m) {
  if (m.kind === 'gpu') {
    if (need <= m.usable) return 'easy';
    if (need - m.usable <= m.spill) return 'tight';
    return 'no';
  }
  if (need <= m.usable && loaded <= m.comfortable) return 'easy';
  if (need <= m.usable) return 'tight';
  return 'no';
}

// desc: {weights, mmproj?, layers?, kvLight?, info?, ctx?, extra?}
// -> {fit, label, ctx, loaded, need, usable, comfortable}: the largest usual context (capped by the model) with the
// best fit. opts.budget overrides the memory budget (what is left after other picks).
function fitFor(desc, hw, opts = {}) {
  const m = opts.budget || memoryOf(hw);
  const cap = (desc.info && desc.info.ctxTrain) || desc.ctx || 32768;
  const steps = opts.ctx ? [opts.ctx] : [Math.min(cap, 32768), 16384, 8192, 4096].filter((c, i, a) => c <= cap && a.indexOf(c) === i);
  let best = null;
  for (const ctx of steps) {
    const { loaded, need } = memoryNeed(desc, ctx);
    const fit = judge(loaded, need, m);
    if (!best || RANK[fit] < RANK[best.fit]) best = { fit, ctx, loaded, need };
    if (fit === 'easy') break;
  }
  return { ...best, label: (m.phone ? PHONE_LABEL : LABEL)[best.fit], usable: m.usable, comfortable: m.comfortable, kind: m.kind };
}

const descOfCurated = (c) => curated.descOf(c);
const fitCurated = (id, hw, opts) => { const c = curated.byId(id); return c ? fitFor(descOfCurated(c), hw, opts) : null; };

// ---------- the budget: several picks in the same memory ----------
// picks: {main, coder, fast: {id?, size?, loaded?} | null, voice: bool, speech: bool, images: 'zimage'|'chroma'|null}
// Chat models and the image maker load one at a time: the budget holds the largest. Voice and spoken replies stay
// loaded: they add. A model picked for two roles counts once. -> {mode, segments, used, usable, left, over}
function budgetOf(picks, hw, { loadedOf = defaultLoaded } = {}) {
  const m = memoryOf(hw);
  const segs = []; const seen = new Map();
  for (const role of ['main', 'coder', 'fast']) {
    const p = picks[role];
    if (!p || p.kind === 'none' || !(p.id || p.repo)) continue;
    const key = p.id || `${p.repo}:${p.quant || ''}`;
    if (seen.has(key)) { seen.get(key).roles.push(role); continue; }
    const s = { key, kind: 'chat', roles: [role], name: p.name || key, bytes: loadedOf(p, hw), swaps: true };
    seen.set(key, s); segs.push(s);
  }
  if (picks.images) segs.push({ key: `image:${picks.images}`, kind: 'images', roles: ['images'], name: picks.images === 'chroma' ? 'Chroma1-HD' : 'Z-Image Turbo', bytes: EXTRA_MEMORY[picks.images] || 0, swaps: true });
  if (picks.voice) segs.push({ key: 'voice', kind: 'voice', roles: ['voice'], name: 'Speech to text', bytes: EXTRA_MEMORY.voice, swaps: false });
  if (picks.speech) segs.push({ key: 'speech', kind: 'speech', roles: ['speech'], name: 'Spoken replies', bytes: EXTRA_MEMORY.speech, swaps: false });
  // On a discrete GPU, voice and spoken replies run on the CPU, in RAM: not in the GPU budget.
  const counted = segs.filter((s) => !(m.kind === 'gpu' && !s.swaps));
  const swapping = counted.filter((s) => s.swaps); const staying = counted.filter((s) => !s.swaps);
  const largest = swapping.reduce((a, s) => (s.bytes > a ? s.bytes : a), 0);
  const used = largest + staying.reduce((a, s) => a + s.bytes, 0) + (counted.length ? OVERHEAD : 0);
  for (const s of segs) s.counted = counted.includes(s) && (!s.swaps || s.bytes === largest);
  const limit = m.kind === 'gpu' ? m.usable + m.spill : m.usable;
  return { mode: 'one-at-a-time', kind: m.kind, segments: segs, used, usable: m.usable, comfortable: m.kind === 'gpu' ? m.usable : m.comfortable + OVERHEAD, total: m.total, left: Math.max(0, m.usable - used), over: used > limit, tight: used > (m.kind === 'gpu' ? m.usable : m.comfortable + OVERHEAD) };
}
function defaultLoaded(p, hw) {
  if (p.loaded) return p.loaded;
  const c = p.id && curated.byId(p.id);
  if (c) return fitFor(descOfCurated(c), hw).loaded;
  return (p.size || 0) * 1.1; // a Hugging Face pick: its files plus a little context
}

// What a role's options look like with the other picks in place: a chat model swaps with the others, so it only
// has to fit beside what stays loaded (voice, spoken replies). -> budget for fitFor
function budgetFor(role, picks, hw) {
  const m = memoryOf(hw);
  if (m.kind === 'gpu') return m;
  const others = budgetOf({ voice: picks.voice, speech: picks.speech }, hw);
  const staying = others.segments.reduce((a, s) => a + s.bytes, 0);
  return { ...m, usable: Math.max(0, m.usable - staying), comfortable: Math.max(0, m.comfortable - staying) };
}

// ---------- defaults ----------
// One Main model that fits easily, shared by Coder and Quick (one download, nothing to swap); the person can give
// Coder or Quick their own model. Extras are never picked. On a computer without a GPU the small, fast ones come first.
// A phone: Qwen3 4B when it fits easily (about 12 GB and up), else 1.7B, else 0.6B.
// -> {main, coder, fast} curated ids or null (nothing fits easily: nothing is preselected).
function safeDefaults(hw) {
  const m = memoryOf(hw);
  // A phone default must fit easily with a usable context (8K), not only at the smallest one.
  const easy = (id) => { const f = fitCurated(id, hw, m.phone ? { ctx: PHONE_MIN_CTX } : undefined); return f && f.fit === 'easy'; };
  const order = m.phone ? ['qwen3-4b', 'qwen3-1.7b', 'qwen3-0.6b'] : m.kind === 'cpu' ? ['qwen3-4b', 'qwen3-0.6b'] : ['qwen3-vl-30b', 'qwen3-vl-8b', 'qwen3-8b', 'qwen3-4b', 'qwen3-0.6b'];
  const main = order.find(easy) || null;
  return { main, coder: main, fast: main, shared: { coder: !!main, fast: !!main } };
}

// macOS: memory apps can get back (free + inactive + speculative + purgeable pages), from `vm_stat`. os.freemem()
// counts only free pages there, which is far too low.
function macAvailable(text) {
  const page = Number((String(text).match(/page size of (\d+) bytes/) || [])[1]) || 16384;
  const num = (k) => Number((String(text).match(new RegExp(`${k}:\\s+(\\d+)`)) || [])[1]) || 0;
  const pages = num('Pages free') + num('Pages inactive') + num('Pages speculative') + num('Pages purgeable');
  return pages ? pages * page : null;
}
// Linux: MemAvailable from /proc/meminfo.
function linuxAvailable(text) { const k = Number((String(text).match(/MemAvailable:\s+(\d+) kB/) || [])[1]); return k ? k * 1024 : null; }
// Best effort on this computer; null when unknown (Windows, or the probe failed).
function availableNow(platform = process.platform) {
  try {
    if (platform === 'linux' || platform === 'android') return linuxAvailable(require('fs').readFileSync('/proc/meminfo', 'utf8'));
    if (platform === 'darwin') return macAvailable(require('child_process').execFileSync('vm_stat', { encoding: 'utf8', timeout: 3000 }));
  } catch { /* unknown */ }
  return null;
}

module.exports = { isPhone, PHONE_LABEL, PHONE_RESERVE_SHARE, reserveOf, memoryOf, fitFor, fitCurated, memoryNeed, budgetOf, budgetFor, safeDefaults, macAvailable, linuxAvailable, availableNow, LABEL, EXTRA_MEMORY, OVERHEAD, RESERVE_MIN, RESERVE_SHARE, RESERVE_FLOOR, RESERVE_FLOOR_SHARE, VRAM_RESERVE, COMFORT, SPILL };
