'use strict';
// Teknik's one Hugging Face model layer: search GGUF repos, list their files, group by quantization,
// read the GGUF header over HTTP Range requests, and work out how a model runs on this machine
// (fits on the GPU / GPU + RAM / CPU / too big) with the llama.cpp tuning to match.
// Used by the Engine installer (computer/hf-pick.js) and Teknik Core for your computer (core-app).
// Dependency-free CommonJS, Node 18+ (global fetch). Never filters results: the person chooses.
const curated = require('./curated');

const HF = (process.env.HF_ENDPOINT || 'https://huggingface.co').replace(/\/$/, '');
const HF_HOST = new URL(HF).host;
const GB = 1e9;
const CACHE_MS = 5 * 60 * 1000;
const cache = new Map(); // url -> {at, value}

// ---------- HTTP ----------
// The token goes ONLY to the Hugging Face host, never to the CDN a download redirects to.
async function hfGet(url, { token, range, fetchImpl = fetch, maxRedirects = 6 } = {}) {
  let cur = url;
  for (let i = 0; i <= maxRedirects; i++) {
    const u = new URL(cur);
    const headers = { 'user-agent': 'Teknik/0.4 (+https://teknik.sh)' };
    if (token && u.host === HF_HOST) headers.authorization = `Bearer ${token}`;
    if (range) headers.range = range;
    const r = await fetchImpl(cur, { headers, redirect: 'manual' });
    if (r.status >= 300 && r.status < 400 && r.headers.get('location')) { cur = new URL(r.headers.get('location'), cur).toString(); continue; }
    if (r.status === 401 || r.status === 403) {
      const err = new Error(token ? 'Hugging Face refused this repo: accept its license on huggingface.co with the account your token belongs to.' : 'This repo is gated or private: add a Hugging Face token to download it.');
      err.status = r.status; err.code = 'needs_token'; throw err;
    }
    return r;
  }
  throw new Error('too many redirects');
}

async function getJson(url, opts = {}) {
  const key = `${url}|${opts.token ? 't' : ''}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;
  const r = await hfGet(url, opts);
  if (!r.ok) { const e = new Error(`Hugging Face answered HTTP ${r.status}`); e.status = r.status; throw e; }
  const value = { json: await r.json(), link: r.headers.get('link') };
  cache.set(key, { at: Date.now(), value });
  return value;
}

// ---------- labels ----------
const UNCENSORED_RE = /abliterat|uncensor|heretic|unfilter|unrestrict|\bdolphin\b|\bnsfw\b|josiefied/i;
const CODER_RE = /coder|codestral|devstral|starcoder|codegemma|codellama|qwen.*code|deepseek-coder|granite-code|\bcode\b/i;
const VISION_RE = /\bvl\b|-vl-|vision|llava|pixtral|gemma-3|gemma3|minicpm-v|internvl|mmproj|moondream/i;

function labels(model) {
  const id = model.id || '';
  const tags = (model.tags || []).map((t) => String(t).toLowerCase());
  const hay = `${id} ${tags.join(' ')}`;
  return {
    adult: tags.includes('not-for-all-audiences') || !!(model.cardData && /not-for-all-audiences/i.test(JSON.stringify(model.cardData.tags || []))),
    uncensored: UNCENSORED_RE.test(hay),
    coder: CODER_RE.test(id),
    vision: model.pipeline_tag === 'image-text-to-text' || tags.includes('image-text-to-text') || VISION_RE.test(id),
    gated: !!model.gated && model.gated !== false,
  };
}
function suggestedRole(model) {
  const l = labels(model);
  if (l.coder) return 'coder';
  return 'main';
}

// ---------- search ----------
function nextFromLink(link) {
  if (!link) return null;
  const m = String(link).match(/<([^>]+)>;\s*rel="next"/);
  return m ? m[1] : null;
}
function shapeResult(m) {
  return {
    id: m.id || m.modelId, downloads: m.downloads || 0, likes: m.likes || 0,
    updated: m.lastModified || m.createdAt || null, tags: m.tags || [], pipeline: m.pipeline_tag || null,
    labels: labels(m), role: suggestedRole(m),
  };
}

// search('qwen3 coder') -> {items:[...], next}. `next` is the URL for the following page (pass it as {next}).
// Results are NEVER filtered (adult or uncensored repos included, only labeled).
async function search(query, { limit = 20, next = null, token, fetchImpl } = {}) {
  const url = next || `${HF}/api/models?${new URLSearchParams({ search: String(query || '').trim(), filter: 'gguf', sort: 'downloads', direction: '-1', limit: String(limit), full: 'true' })}`;
  if (next && new URL(next).host !== HF_HOST) throw new Error('bad page link');
  const { json, link } = await getJson(url, { token, fetchImpl });
  return { items: (json || []).map(shapeResult), next: nextFromLink(link) };
}

// Quick search for uncensored/abliterated variants of popular families, merged by downloads.
const UNCENSORED_QUERIES = ['abliterated', 'uncensored', 'heretic', 'qwen3 abliterated', 'llama abliterated', 'gemma abliterated', 'mistral abliterated', 'hermes', 'dolphin'];
async function searchUncensored({ limit = 30, token, fetchImpl } = {}) {
  const seen = new Map();
  const results = await Promise.all(UNCENSORED_QUERIES.map((q) => search(q, { limit: 20, token, fetchImpl }).catch(() => ({ items: [] }))));
  for (const r of results) for (const it of r.items) if (!seen.has(it.id)) seen.set(it.id, it);
  return { items: [...seen.values()].sort((a, b) => b.downloads - a.downloads).slice(0, limit), next: null, queries: UNCENSORED_QUERIES };
}

// ---------- files + quantizations ----------
const QUANT_RE = /(IQ[1-4]_(?:XXS|XS|S|M|NL)|Q[2-8]_K_(?:XL|S|M|L)|Q[2-8]_K|Q[4-8]_[01]|MXFP4(?:_MOE)?|BF16|F16|F32|TQ[12]_0)/i;
const SPLIT_RE = /-(\d{5})-of-(\d{5})\.gguf$/i;
const QUALITY = { F32: 11, BF16: 10, F16: 10, Q8_0: 9, Q8_K_XL: 9.2, Q6_K: 8, Q6_K_XL: 8.2, Q5_K_XL: 7.7, Q5_K_M: 7.5, Q5_K_S: 7, Q5_0: 7, Q5_1: 7, Q4_K_XL: 6.8, Q4_K_M: 6.5, MXFP4: 6.5, MXFP4_MOE: 6.5, Q4_K_S: 6, IQ4_XS: 6, IQ4_NL: 6, Q4_0: 5.5, Q4_1: 5.6, Q3_K_XL: 4.8, Q3_K_L: 4.5, Q3_K_M: 4, IQ3_M: 4, IQ3_S: 3.7, IQ3_XS: 3.5, Q3_K_S: 3.5, IQ3_XXS: 3.2, Q2_K_XL: 2.8, Q2_K: 2.5, Q2_K_L: 2.6, IQ2_M: 2.2, IQ2_S: 2, IQ2_XS: 1.8, IQ2_XXS: 1.5, IQ1_M: 1, IQ1_S: 0.8, TQ1_0: 0.5, TQ2_0: 0.6 };

const quantOf = (p) => { const m = String(p).match(QUANT_RE); return m ? m[1].toUpperCase() : 'other'; };

async function listFiles(repo, { token, fetchImpl, revision = 'main' } = {}) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error('not a Hugging Face repo id');
  const { json } = await getJson(`${HF}/api/models/${repo}/tree/${encodeURIComponent(revision)}?recursive=true`, { token, fetchImpl });
  return (json || []).filter((f) => f.type === 'file').map((f) => ({ path: f.path, size: (f.lfs && f.lfs.size) || f.size || 0, sha256: f.lfs && f.lfs.oid ? f.lfs.oid : null }));
}

// -> {quants:[{quant, files:[{path,size,sha256}], size, split, first, quality}], mmproj:[{path,size,sha256,quant}]}
function groupQuants(files) {
  const ggufs = files.filter((f) => /\.gguf$/i.test(f.path));
  const mmproj = ggufs.filter((f) => /mmproj/i.test(f.path)).map((f) => ({ ...f, quant: quantOf(f.path) }));
  const groups = new Map();
  for (const f of ggufs) {
    if (/mmproj/i.test(f.path)) continue;
    const split = f.path.match(SPLIT_RE);
    const base = split ? f.path.replace(SPLIT_RE, '') : f.path.replace(/\.gguf$/i, '');
    const key = base;
    if (!groups.has(key)) groups.set(key, { quant: quantOf(f.path), files: [], split: !!split, base });
    groups.get(key).files.push(f);
  }
  const quants = [...groups.values()].map((g) => {
    g.files.sort((a, b) => a.path.localeCompare(b.path));
    return { quant: g.quant, files: g.files, size: g.files.reduce((a, f) => a + f.size, 0), split: g.split, first: g.files[0].path, quality: QUALITY[g.quant] ?? 5 };
  }).sort((a, b) => a.size - b.size);
  // Prefer the F16 projector (best quality, small); then BF16, then anything.
  mmproj.sort((a, b) => ['F16', 'BF16', 'F32', 'Q8_0'].indexOf(a.quant) - ['F16', 'BF16', 'F32', 'Q8_0'].indexOf(b.quant));
  return { quants, mmproj };
}

// ---------- GGUF header (metadata only, via Range requests) ----------
class NeedMore extends Error { constructor(n) { super('need more bytes'); this.need = n; } }
const WANT = ['general.architecture'];

function parseHeader(buf) {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let o = 0;
  const need = (n) => { if (o + n > buf.length) throw new NeedMore(o + n); };
  const u32 = () => { need(4); const v = dv.getUint32(o, true); o += 4; return v; };
  const u64 = () => { need(8); const v = Number(dv.getBigUint64(o, true)); o += 8; return v; };
  const str = () => { const n = u64(); need(n); const s = buf.subarray(o, o + n).toString('utf8'); o += n; return s; };
  const SIZES = { 0: 1, 1: 1, 2: 2, 3: 2, 4: 4, 5: 4, 6: 4, 7: 1, 10: 8, 11: 8, 12: 8 };
  const scalar = (t) => {
    switch (t) {
      case 0: need(1); return dv.getUint8(o++);
      case 1: need(1); return dv.getInt8(o++);
      case 2: { need(2); const v = dv.getUint16(o, true); o += 2; return v; }
      case 3: { need(2); const v = dv.getInt16(o, true); o += 2; return v; }
      case 4: return u32();
      case 5: { need(4); const v = dv.getInt32(o, true); o += 4; return v; }
      case 6: { need(4); const v = dv.getFloat32(o, true); o += 4; return v; }
      case 7: need(1); return !!dv.getUint8(o++);
      case 8: return str();
      case 10: return u64();
      case 11: { need(8); const v = Number(dv.getBigInt64(o, true)); o += 8; return v; }
      case 12: { need(8); const v = dv.getFloat64(o, true); o += 8; return v; }
      default: throw new Error(`unknown GGUF value type ${t}`);
    }
  };
  if (buf.length < 4 || buf.subarray(0, 4).toString('latin1') !== 'GGUF') throw new Error('not a GGUF file');
  o = 4;
  const version = u32(); const tensors = u64(); const kvCount = u64();
  const kv = {};
  for (let i = 0; i < kvCount; i++) {
    const key = str(); const t = u32();
    if (t === 9) {
      const et = u32(); const n = u64();
      if (et === 8) { // array of strings (tokenizer vocab): walk it, keep only small ones
        const keep = n <= 64; const arr = [];
        for (let j = 0; j < n; j++) { const s = str(); if (keep) arr.push(s); }
        kv[key] = keep ? arr : { length: n };
      } else if (SIZES[et] !== undefined) {
        if (n <= 512) { const arr = []; for (let j = 0; j < n; j++) arr.push(scalar(et)); kv[key] = arr; }
        else { o += n * SIZES[et]; kv[key] = { length: n }; }
      } else throw new Error(`unsupported GGUF array type ${et}`);
    } else kv[key] = scalar(t);
  }
  return { version, tensors, kv, headerBytes: o };
}

function infoFromKv(kv) {
  const arch = kv['general.architecture'];
  const a = (k) => kv[`${arch}.${k}`];
  const num = (v) => (Array.isArray(v) ? Math.max(...v) : (typeof v === 'number' ? v : null));
  const embd = num(a('embedding_length'));
  const heads = num(a('attention.head_count'));
  const headsKv = num(a('attention.head_count_kv')) ?? heads;
  const keyLen = num(a('attention.key_length')) ?? (embd && heads ? embd / heads : null);
  const valLen = num(a('attention.value_length')) ?? keyLen;
  return {
    arch, name: kv['general.name'] || null,
    blockCount: num(a('block_count')), ctxTrain: num(a('context_length')),
    embd, headCount: heads, headCountKv: headsKv, keyLength: keyLen, valueLength: valLen,
    expertCount: num(a('expert_count')) || 0, expertUsed: num(a('expert_used_count')) || 0,
    slidingWindow: num(a('attention.sliding_window')) || 0,
  };
}

// Reads the metadata of the first file of a quant. Starts with 8 MB and grows (up to 96 MB) when the
// tokenizer is bigger than that. Returns {arch, blockCount, ctxTrain, ...}.
async function readHeader(repo, filePath, { token, fetchImpl, start = 8 * 1024 * 1024, max = 96 * 1024 * 1024 } = {}) {
  const url = `${HF}/${repo}/resolve/main/${filePath.split('/').map(encodeURIComponent).join('/')}`;
  let size = start;
  for (;;) {
    const r = await hfGet(url, { token, fetchImpl, range: `bytes=0-${size - 1}` });
    if (!(r.status === 206 || r.status === 200)) throw new Error(`could not read the model header (HTTP ${r.status})`);
    const buf = Buffer.from(await r.arrayBuffer());
    try { return { ...infoFromKv(parseHeader(buf).kv) }; } catch (e) {
      if (!(e instanceof NeedMore)) throw e;
      if (size >= max || buf.length < size) throw new Error('model header is larger than expected');
      size = Math.min(max, Math.max(size * 2, e.need + 1024 * 1024));
    }
  }
}

// ---------- how it runs on this machine ----------
// hw: {vramBytes, ramBytes} (or Teknik Core's hardware.detect() result)
function normHw(hw) {
  if (!hw) return { vram: 0, ram: 0 };
  if ('vramBytes' in hw || 'ramBytes' in hw) return { vram: hw.vramBytes || 0, ram: hw.ramBytes || 0 };
  const vram = hw.gpu && hw.backend !== 'cpu' ? hw.gpu.vramTotal || 0 : 0;
  return { vram, ram: hw.ramTotal || 0 };
}
const OVERHEAD = 1.0 * GB;

// Bytes of KV cache per token. With header info this is exact for standard attention; q8_0 cache on GPU.
function kvPerToken(desc, onGpu = true) {
  if (desc.kvPerToken) return desc.kvPerToken;
  const i = desc.info;
  const bytes = onGpu ? 1.0625 : 2;
  if (i && i.blockCount && i.headCountKv && i.keyLength) {
    let per = i.blockCount * i.headCountKv * ((i.keyLength || 0) + (i.valueLength || i.keyLength || 0)) * bytes;
    if (i.slidingWindow) per *= 0.55; // about half the layers use a short window (gpt-oss, gemma)
    return per;
  }
  // Legacy estimate (no header): ~49 KB per token for a 48-layer 30B MoE, scaled by layers.
  return (desc.kvLight ? 0.25 : 1) * 1024 * ((desc.layers || 32) / 48) * 49;
}

// desc: {weights, mmproj, layers, moe, kvLight?, info?, ctx?}
// -> {fits:'gpu'|'partial'|'cpu'|'no', gpuBytes, ramBytes, nCpuMoe, ngl, ctx, label}
function planFor(desc, hw, opts = {}) {
  const { vram, ram } = normHw(hw);
  const ctx = opts.ctx || desc.ctx || 8192;
  const layers = desc.layers || (desc.info && desc.info.blockCount) || 32;
  const moe = desc.moe ?? !!(desc.info && desc.info.expertCount > 1);
  const weights = desc.weights; const mm = desc.mmproj || 0;
  // desc.extra: the measured-minus-estimated GPU memory of this model on this computer (see store measured).
  const need = weights + mm + kvPerToken({ ...desc, layers }, true) * ctx + OVERHEAD + (desc.extra || 0);
  const budget = vram * 0.92; const ramBudget = ram * 0.75;
  if (!vram) {
    if (weights + mm + kvPerToken({ ...desc, layers }, false) * ctx + OVERHEAD <= ramBudget) return { fits: 'cpu', gpuBytes: 0, ramBytes: need, nCpuMoe: 0, ngl: 0, ctx, label: 'Runs on the CPU (slower)' };
    return { fits: 'no', gpuBytes: 0, ramBytes: need, nCpuMoe: 0, ngl: 0, ctx, label: 'Too big for this computer' };
  }
  if (need <= budget) return { fits: 'gpu', gpuBytes: need, ramBytes: 0, nCpuMoe: 0, ngl: 99, ctx, label: 'Fits on your GPU' };
  const spill = need - budget;
  if (moe) {
    const perLayer = (weights * 0.9) / layers; // expert weights are ~90% of an MoE model
    const nCpuMoe = Math.min(layers, Math.ceil(spill / perLayer));
    if (spill <= ramBudget) return { fits: 'partial', gpuBytes: budget, ramBytes: spill, nCpuMoe, ngl: 99, ctx, label: 'Runs on GPU + RAM (fast, MoE)' };
  } else if (spill <= ramBudget) {
    const ngl = Math.max(0, Math.floor(layers * (budget - mm - OVERHEAD) / (weights + kvPerToken({ ...desc, layers }, true) * ctx)));
    return { fits: 'partial', gpuBytes: budget, ramBytes: spill, nCpuMoe: 0, ngl, ctx, label: 'Runs on GPU + RAM (slower)' };
  }
  return { fits: 'no', gpuBytes: budget, ramBytes: spill, nCpuMoe: 0, ngl: 0, ctx, label: 'Too big for this computer' };
}

// Largest context (from the usual steps, capped by training length) that keeps the best fit.
function bestCtx(desc, hw, steps = [32768, 16384, 8192, 4096]) {
  const cap = (desc.info && desc.info.ctxTrain) || desc.ctx || 32768;
  const options = steps.filter((c) => c <= cap);
  if (!options.length) options.push(Math.min(cap, 4096));
  // Never past the context the fit rule (fit.js) judged best: on a Mac or any computer without a big GPU the old
  // middle step could make a model "Tight" that fits easily with a smaller context.
  let most = Infinity; try { most = require('./fit').fitFor(desc, hw).ctx || Infinity; } catch { most = Infinity; }
  const capped = options.filter((c) => c <= most);
  if (capped.length) options.splice(0, options.length, ...capped);
  for (const c of options) { const p = planFor(desc, hw, { ctx: c }); if (p.fits === 'gpu') return p; }
  const mid = options.find((c) => c <= 16384) || options[options.length - 1];
  return planFor(desc, hw, { ctx: mid });
}

// Plans every quant of a repo for this machine and marks the recommended one.
// info: header info (or null). mmprojBytes: projector size when the model reads images.
function planQuants(groups, info, hw, { mmprojBytes = 0 } = {}) {
  const fitRule = require('./fit');
  const rows = groups.quants.map((q) => {
    const desc = { weights: q.size, mmproj: mmprojBytes, info, layers: info && info.blockCount, moe: !!(info && info.expertCount > 1) };
    // plan: where the layers go (GPU, GPU + RAM, CPU) for the server arguments. fit: the one fit rule (fit.js, with
    // the gap kept free for the OS), which the badge, the "too big" check and the recommendation follow. The
    // context never goes past the largest one the fit rule judged best (bestCtx), so a pick does not grow into a freeze.
    const p = bestCtx(desc, hw);
    let f = null; try { f = fitRule.fitFor(desc, hw); } catch { f = null; }
    return { ...q, plan: p, fit: f ? { fit: f.fit, fits: f.fit, label: f.label, ctx: f.ctx, loaded: f.loaded } : null };
  });
  // Recommend by the fit rule: the best quality that fits easily (capped at Q8_0); else, when only tight ones run,
  // a MoE quant that stays mostly on the GPU, else the smallest tight one with at least Q4 quality; else the smallest.
  const usable = (r) => r.quant !== 'F32';
  const fitOf = (r) => (r.fit ? r.fit.fits : r.plan.fits === 'no' ? 'no' : r.plan.fits === 'gpu' ? 'easy' : 'tight');
  const easy = rows.filter((r) => usable(r) && fitOf(r) === 'easy' && r.quality <= 9).sort((a, b) => b.quality - a.quality)[0];
  const tight = rows.filter((r) => usable(r) && fitOf(r) === 'tight');
  const moeOk = tight.filter((r) => r.plan.fits === 'partial' && r.plan.nCpuMoe > 0 && r.plan.gpuBytes >= 0.5 * (r.plan.gpuBytes + r.plan.ramBytes) && r.quality >= 5.5).sort((a, b) => b.quality - a.quality)[0];
  const any = tight.filter((r) => r.quality >= 5.5).sort((a, b) => a.size - b.size)[0];
  const smallest = rows.filter((r) => fitOf(r) !== 'no').sort((a, b) => a.size - b.size)[0] || rows.slice().sort((a, b) => a.size - b.size)[0];
  const rec = easy || moeOk || any || smallest || null;
  for (const r of rows) r.recommended = rec === r;
  return rows;
}

// One call for a picker: files, header, plans. -> {repo, labels?, info, quants:[...], mmproj, vision}
async function describeRepo(repo, hw, { token, fetchImpl, model } = {}) {
  const files = await listFiles(repo, { token, fetchImpl });
  const groups = groupQuants(files);
  if (!groups.quants.length) throw new Error('this repo has no GGUF model files');
  const probe = groups.quants.find((q) => q.quant === 'Q4_K_M') || groups.quants[Math.floor(groups.quants.length / 2)];
  let info = null; let headerError = null;
  try { info = await readHeader(repo, probe.first, { token, fetchImpl }); } catch (e) { headerError = e.message; if (e.code === 'needs_token') throw e; }
  const mm = groups.mmproj[0] || null;
  const quants = planQuants(groups, info, hw, { mmprojBytes: mm ? mm.size : 0 });
  return { repo, info, headerError, quants, mmproj: mm, vision: !!mm, labels: model ? labels(model) : null };
}

// ---------- any Hugging Face link ----------
// What people paste: a huggingface.co / hf.co link (repo page, /blob/, /resolve/ or /tree/ link to a file),
// `owner/repo`, `owner/repo:file.gguf`, `owner/repo:Q4_K_M` (also with an hf.co/ prefix, as Ollama writes it),
// or `owner/repo/path/to/file.gguf`. -> {repo, file|null, quant|null}. Throws (status 400) for anything else.
const REPO_PART = /^[A-Za-z0-9][\w.-]{0,95}$/;
function parseRef(input) {
  const bad = (msg) => Object.assign(new Error(msg), { status: 400, code: 'bad_link' });
  let s = String(input || '').trim();
  if (!s) throw bad('paste a Hugging Face link or owner/repo');
  if (s.length > 500) throw bad('that link is too long');
  let viaUrl = false;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) {
    let u; try { u = new URL(s); } catch { throw bad('that is not a valid link'); }
    if (!/^https?:$/.test(u.protocol) || !/^(www\.)?(huggingface\.co|hf\.co)$/i.test(u.hostname)) throw bad('only huggingface.co links are supported');
    s = decodeURIComponent(u.pathname).replace(/^\/+|\/+$/g, ''); viaUrl = true;
  } else s = s.replace(/^(www\.)?(huggingface\.co|hf\.co)\//i, '');
  if (/^(models|api)\//.test(s)) s = s.replace(/^(models|api\/models)\//, '');
  let tail = null;
  const colon = s.indexOf(':');
  if (colon > 0) { tail = s.slice(colon + 1); s = s.slice(0, colon); }
  const parts = s.split('/').filter(Boolean);
  if (parts.length < 2 || !REPO_PART.test(parts[0]) || !REPO_PART.test(parts[1])) throw bad('that does not look like a Hugging Face model (owner/repo)');
  const repo = `${parts[0]}/${parts[1]}`;
  let file = null; let quant = null;
  let rest = parts.slice(2);
  if (rest.length && ['blob', 'resolve', 'tree', 'raw'].includes(rest[0])) {
    if (rest.length < 2) throw bad('that link has no branch');
    if (rest[1] !== 'main') throw bad('only files on the main branch can be downloaded');
    rest = rest.slice(2);
  } else if (rest.length && viaUrl && !/\.gguf$/i.test(rest[rest.length - 1])) throw bad('that link is not a model page or a GGUF file');
  if (rest.length) file = rest.join('/');
  if (tail) { if (/\.gguf$/i.test(tail)) file = tail; else if (/^[\w.-]+$/.test(tail)) quant = tail.toUpperCase(); else throw bad('after the colon give a quantization (Q4_K_M) or a .gguf file'); }
  if (file !== null) {
    if (file.split('/').some((x) => x === '..' || x === '.' || !x)) throw bad('that file path is not allowed');
    if (!/\.gguf$/i.test(file)) { if (rest.length && !tail) file = null; else throw bad('pick a .gguf file'); }
  }
  if (file && /mmproj/i.test(file)) throw bad('that is the image reader (mmproj) file; link the model file or the repo');
  return { repo, file, quant };
}

// A pasted link checked against the repo: the quantizations with fit for this computer (from the GGUF header)
// and the one the link points at. -> {ref, ...describeRepo, pick:{quant, size, plan, files}}
async function resolveLink(input, hw, { token, fetchImpl } = {}) {
  const ref = parseRef(input);
  const d = await describeRepo(ref.repo, hw, { token, fetchImpl });
  let pick = null;
  if (ref.file) {
    pick = d.quants.find((q) => q.files.some((f) => f.path === ref.file));
    if (!pick) throw Object.assign(new Error(`${ref.file} is not in ${ref.repo}`), { status: 404, code: 'not_found' });
  } else if (ref.quant) {
    pick = d.quants.find((q) => q.quant === ref.quant);
    if (!pick) throw Object.assign(new Error(`${ref.repo} has no ${ref.quant} file (it has ${d.quants.map((q) => q.quant).join(', ')})`), { status: 404, code: 'not_found' });
  } else pick = d.quants.find((q) => q.recommended) || d.quants[0];
  return { ref, ...d, pick };
}

// A choice ready to download and run: {role, repo, quant, files:[{path,size,sha256}], mmproj, model (first file), tuning}
function choiceFrom(repo, row, mmproj, role, info) {
  return {
    role, repo, quant: row.quant, files: row.files, mmproj: mmproj || null, model: row.first,
    size: row.size + (mmproj ? mmproj.size : 0),
    tuning: { auto: true, ngl: row.plan.ngl, nCpuMoe: row.plan.nCpuMoe, ctx: row.plan.ctx, kvQ8: row.plan.ngl > 0, fit: row.plan.fits, fitLabel: row.plan.label },
    fit: row.plan.fits, fitLabel: row.plan.label,
    info: info ? { arch: info.arch, blockCount: info.blockCount, expertCount: info.expertCount } : null,
  };
}

// llama-server arguments for a choice (paths: {model, mmproj}).
function serverArgs(choice, paths) {
  const t = choice.tuning || {};
  const a = ['-m', paths.model];
  if (paths.mmproj) a.push('--mmproj', paths.mmproj);
  a.push('-ngl', String(t.ngl ?? 99));
  if (t.nCpuMoe > 0) a.push('--n-cpu-moe', String(t.nCpuMoe));
  a.push('-c', String(t.ctx || 8192));
  // KV cache: an explicit choice (Context page) wins; else the automatic q8_0 (not for gpt-oss, where it is slower).
  if (t.kvCache && t.kvCache !== 'f16') a.push('-ctk', t.kvCache, '-ctv', t.kvCache);
  else if (!t.kvCache && t.kvQ8 && !(choice.info && /gpt-oss/i.test(choice.info.arch || ''))) a.push('-ctk', 'q8_0', '-ctv', 'q8_0');
  if (t.flashAttn === 'on' || t.flashAttn === 'off') a.push('-fa', t.flashAttn);
  a.push('--jinja');
  return a;
}

// Bytes per KV cache element for each llama.cpp cache type.
const KV_TYPES = { f16: 2, q8_0: 1.0625, q4_0: 0.5625 };
// GPU memory for a model at a context and KV cache type, with the same numbers as planFor.
// desc: as for planFor. -> {weights, mmproj, kv, overhead, total, vram, fits:'gpu'|'partial'|'over', label}
function contextEstimate(desc, hw, { ctx = 8192, kvCache = 'q8_0', nCpuMoe = 0, ngl = 99 } = {}) {
  const { vram } = normHw(hw);
  const perElem = kvPerToken(desc, false) / 2; // elements per token
  const kv = perElem * (KV_TYPES[kvCache] || KV_TYPES.q8_0) * ctx;
  const layers = desc.layers || (desc.info && desc.info.blockCount) || 32;
  // Layers kept on the CPU (n-cpu-moe for MoE experts, or ngl below the layer count) take their weights off the GPU.
  const offFrac = Math.min(1, Math.max(0, (nCpuMoe || 0) / layers) * (desc.moe ? 0.9 : 1) + Math.max(0, layers - Math.min(ngl ?? 99, layers)) / layers);
  const weights = (desc.weights || 0) * (1 - offFrac);
  const total = Math.max(0, weights + (desc.mmproj || 0) + kv + OVERHEAD + (desc.extra || 0));
  const budget = vram * 0.92;
  const fits = !vram ? 'over' : total <= budget ? 'gpu' : (offFrac > 0 || desc.moe) && kv + OVERHEAD < budget ? 'partial' : 'over';
  const g = (b) => `${(b / GB).toFixed(1)} GB`;
  const label = !vram ? 'No GPU: runs on the CPU' : fits === 'gpu' ? `Fits: ${g(total)} of ${g(vram)} GPU memory` : fits === 'partial' ? `${g(total)} needed, ${g(vram)} GPU memory: more layers must stay in RAM` : `Too big: ${g(total)} needed, ${g(vram)} GPU memory`;
  return { weights, mmproj: desc.mmproj || 0, kv, overhead: OVERHEAD, total, vram, fits, label };
}

function clearCache() { cache.clear(); }

module.exports = {
  HF, GB, search, searchUncensored, UNCENSORED_QUERIES, listFiles, groupQuants, quantOf, QUALITY,
  parseHeader, infoFromKv, readHeader, planFor, bestCtx, planQuants, describeRepo, choiceFrom, serverArgs, parseRef, resolveLink,
  labels, suggestedRole, kvPerToken, hfGet, clearCache, curated, contextEstimate, KV_TYPES,
};
