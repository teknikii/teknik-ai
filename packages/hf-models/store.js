'use strict';
// The installed-models registry of a Teknik Engine: one JSON manifest next to the models.
// Roles (main / coder / fast, shown as Main / Coder / Quick) each point at one model. Operations:
// list, assign/swap roles, edit tuning, add + download (replace = add for a role), delete, rescan
// (adopt GGUF files already on disk), and write the llama-swap config with a rollback if it fails.
// Used by the Engine (node/teknik-engine.js, `teknik-engine models`), the installer and Teknik Core
// for your computer (core-app).
const fs = require('fs');
const path = require('path');
const hf = require('./index');
const curated = require('./curated');

const ROLE_IDS = ['main', 'coder', 'fast'];
const normRole = (r) => { const x = String(r || '').toLowerCase(); return x === 'quick' ? 'fast' : x; };
const SKIP_DIRS = new Set(['whisper', 'image', 'kokoro', '.partial']);
// GGUF architectures that are not chat models (image diffusion, text encoders, speech).
const NON_LLM_ARCH = /^(flux|chroma|sd[0-9x]*|t5|t5encoder|clip|lumina|wan|whisper|qwen_image|z_image|bert|nomic-bert)$/i;

// Reads a local GGUF header (the first MBs) -> {arch, name, blockCount, ...} or null.
function readLocalInfo(file) {
  let fd; try { fd = fs.openSync(file, 'r'); } catch { return null; }
  try {
    for (let n = 4 * 1024 * 1024; n <= 96 * 1024 * 1024; n *= 2) {
      const buf = Buffer.alloc(n); const got = fs.readSync(fd, buf, 0, n, 0);
      try { const h = hf.parseHeader(buf.subarray(0, got)); return { ...hf.infoFromKv(h.kv), name: h.kv['general.name'] || null }; }
      catch (e) { if (e.message !== 'need more bytes' || got < n) return null; }
    }
    return null;
  } finally { fs.closeSync(fd); }
}
// A suggestion only (shown preselected in pickers): coder in the name -> Coder, reads images -> Main,
// small -> Quick, else Main.
function guessRole(file, info, vision, bytes) {
  const n = `${file} ${(info && info.name) || ''}`.toLowerCase();
  if (/coder|code/.test(n)) return 'coder';
  if (vision || /\bvl\b|-vl-|vision/.test(n)) return 'main';
  if (bytes && bytes < 6e9) return 'fast';
  return 'main';
}

// llama-server flags a person may add in "extra args". Values must be plain tokens; nothing that
// changes paths, ports, hosts, keys or loads other files.
const ALLOWED_FLAGS = new Set(['--temp', '--top-p', '--top-k', '--min-p', '--repeat-penalty', '--presence-penalty', '--frequency-penalty',
  '-t', '--threads', '--threads-batch', '-b', '--batch-size', '-ub', '--ubatch-size', '-fa', '--flash-attn', '--no-mmap', '--mlock',
  '--rope-scaling', '--rope-freq-base', '--rope-freq-scale', '-ctk', '--cache-type-k', '-ctv', '--cache-type-v', '-np', '--parallel',
  '--reasoning-budget', '--reasoning-format', '--no-context-shift', '--swa-full', '-ot', '--override-tensor', '--seed', '-n', '--n-predict']);
const VALUE_RE = /^[A-Za-z0-9._:=+\-|,]+$/;

function checkExtraArgs(args) {
  if (!Array.isArray(args)) throw new Error('extra args must be a list');
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const a = String(args[i]);
    if (!a.startsWith('-')) throw new Error(`"${a}" is not a flag`);
    if (!ALLOWED_FLAGS.has(a)) throw new Error(`the flag ${a} is not allowed here`);
    out.push(a);
    const v = args[i + 1];
    if (v !== undefined && !String(v).startsWith('-')) {
      if (!VALUE_RE.test(String(v))) throw new Error(`the value for ${a} has characters that are not allowed`);
      out.push(String(v)); i++;
    }
  }
  return out;
}

// What a measurement depends on: context, cache type, layers kept in RAM, GPU layers, image reader.
const measuredSig = (t) => [t.ctx, t.kvCache, t.nCpuMoe || 0, t.ngl ?? 99, t.vision !== false ? 'v' : '-'].join('|');
const slug = (s) => String(s).toLowerCase().replace(/\.gguf$/i, '').replace(/[^a-z0-9.]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80);
const q = (s) => JSON.stringify(String(s));

class ModelStore {
  // dir: where the models live. opts: {download(url, dest, {sha256,size,onProgress,signal}), hw, token}
  constructor(dir, opts = {}) {
    this.dir = dir;
    this.file = path.join(dir, 'teknik-models.json');
    this.o = opts;
  }

  // Every folder Teknik looks in for models: its own first, then the extra ones (the installer's folder,
  // folders the user added like /mnt/Storage2TB/models). opts.folders: array or () => array.
  folders() {
    const extra = typeof this.o.folders === 'function' ? this.o.folders() : (this.o.folders || []);
    const seen = new Set(); const out = [];
    for (const d of [this.dir, ...extra]) { if (!d) continue; const r = path.resolve(d); if (!seen.has(r)) { seen.add(r); out.push(r); } }
    return out;
  }

  load() {
    let m = { version: 1, models: {}, roles: { main: null, coder: null, fast: null } };
    try { m = { ...m, ...JSON.parse(fs.readFileSync(this.file, 'utf8')) }; } catch { /* new store */ }
    m.roles = { main: null, coder: null, fast: null, ...m.roles };
    return m;
  }
  save(m) {
    fs.mkdirSync(this.dir, { recursive: true });
    const tmp = `${this.file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(m, null, 2));
    fs.renameSync(tmp, this.file); // atomic: a reader sees the old or the new manifest, never half
  }

  filePath(entry, rel) {
    // A file used in place from another known folder (never copied): its absolute path is stored.
    if (entry.locations && entry.locations[rel]) {
      const abs = path.resolve(entry.locations[rel]);
      if (!this.folders().some((d) => abs.startsWith(d + path.sep)) || !/\.gguf$/i.test(abs)) throw new Error('bad model path');
      return abs;
    }
    const base = entry.flat ? this.dir : path.join(this.dir, entry.id);
    const p = path.resolve(base, rel);
    if (!p.startsWith(path.resolve(this.dir) + path.sep)) throw new Error('bad model path');
    return p;
  }
  paths(entry) {
    return { model: this.filePath(entry, entry.model), mmproj: entry.mmproj && entry.tuning.vision !== false ? this.filePath(entry, entry.mmproj.path) : null };
  }
  present(entry) {
    try { return entry.files.every((f) => fs.existsSync(this.filePath(entry, f.path))) && (!entry.mmproj || fs.existsSync(this.filePath(entry, entry.mmproj.path))); } catch { return false; }
  }

  // ---------- read ----------
  list() {
    const m = this.load();
    const roleOf = (id) => ROLE_IDS.filter((r) => m.roles[r] === id);
    return Object.values(m.models).map((e) => ({ ...e, roles: roleOf(e.id), present: this.present(e) }))
      .sort((a, b) => (b.roles.length - a.roles.length) || a.name.localeCompare(b.name));
  }
  get(id) { const e = this.load().models[id]; if (!e) throw Object.assign(new Error(`no model ${id}`), { status: 404 }); return e; }
  roles() { return { ...this.load().roles }; }

  // ---------- roles ----------
  assign(id, role) {
    const r = normRole(role);
    if (!ROLE_IDS.includes(r)) throw new Error('role must be main, coder or quick');
    const m = this.load();
    if (id !== null && !m.models[id]) throw Object.assign(new Error(`no model ${id}`), { status: 404 });
    if (id && !this.present(m.models[id])) throw new Error('that model is not downloaded yet');
    m.roles[r] = id;
    this.save(m); return m.roles;
  }
  swap(roleA, roleB) {
    const a = normRole(roleA); const b = normRole(roleB);
    if (!ROLE_IDS.includes(a) || !ROLE_IDS.includes(b)) throw new Error('roles are main, coder and quick');
    const m = this.load(); [m.roles[a], m.roles[b]] = [m.roles[b], m.roles[a]];
    this.save(m); return m.roles;
  }

  // ---------- edit ----------
  autoTuning(entry, hw = this.o.hw) {
    const desc = entry.info && entry.info.blockCount
      ? { weights: entry.files.reduce((a, f) => a + f.size, 0), mmproj: entry.mmproj ? entry.mmproj.size : 0, info: entry.info, layers: entry.info.blockCount, moe: entry.info.expertCount > 1 }
      : { weights: entry.files.reduce((a, f) => a + f.size, 0), mmproj: entry.mmproj ? entry.mmproj.size : 0, layers: entry.layers || 32, moe: !!entry.moe, kvLight: !!entry.kvLight, ctx: entry.ctx };
    desc.extra = this.measuredExtra(entry, hw); // measured on this computer: plan with the real number
    const p = entry.info && entry.info.blockCount ? hf.bestCtx(desc, hw) : hf.planFor(desc, hw, { ctx: entry.ctx || 8192 });
    return { ctx: p.ctx, nCpuMoe: p.nCpuMoe, ngl: p.ngl, kvQ8: p.ngl > 0 && !entry.kvLight, fit: p.fits, fitLabel: p.label };
  }
  // The context page: ctx, KV cache type, flash attention and the GPU memory it needs. When the model was
  // measured on this computer (see setMeasured), the number is the measured one: exactly for the settings it
  // was measured with, else the estimate corrected by what the measurement showed.
  contextOf(entry, hw = this.o.hw, override = {}) {
    const desc = this.descOf(entry, override.vision !== undefined ? override.vision : entry.tuning.vision);
    const t = { ...entry.tuning, ...override };
    const kvCache = this.kvOf(entry, t);
    const est = hf.contextEstimate(desc, hw, { ctx: t.ctx, kvCache, nCpuMoe: t.nCpuMoe, ngl: t.ngl });
    const m = entry.measured;
    let estimate = { ...est, source: 'estimate' };
    if (m && m.bytes > 0) {
      const extra = this.measuredExtra(entry, hw);
      const exact = m.sig === measuredSig({ ...t, kvCache });
      const fixed = exact ? hf.contextEstimate({ ...desc, extra: m.bytes - est.total + (est.extra || 0) }, hw, { ctx: t.ctx, kvCache, nCpuMoe: t.nCpuMoe, ngl: t.ngl })
        : hf.contextEstimate({ ...desc, extra }, hw, { ctx: t.ctx, kvCache, nCpuMoe: t.nCpuMoe, ngl: t.ngl });
      const g = (b) => `${(b / hf.GB).toFixed(1)} GB`;
      estimate = { ...fixed, source: exact ? 'measured' : 'corrected', estimated: est.total, measured: { bytes: m.bytes, method: m.method, at: m.at, ctx: m.ctx, kvCache: m.kvCache },
        label: exact ? `${fixed.fits === 'over' ? 'Over' : 'Uses'} ${g(m.bytes)} of ${g(fixed.vram)} GPU memory (measured)` : `${fixed.label} (corrected by a measurement)` };
    }
    return { id: entry.id, name: entry.name, ctx: t.ctx, ctxTrain: (entry.info && entry.info.ctxTrain) || entry.ctx || null, kvCache, flashAttn: t.flashAttn || 'auto', nCpuMoe: t.nCpuMoe, ngl: t.ngl, estimate };
  }
  descOf(entry, vision = entry.tuning.vision) {
    return { weights: entry.files.reduce((a, f) => a + f.size, 0), mmproj: entry.mmproj && vision !== false ? entry.mmproj.size : 0, info: entry.info, layers: (entry.info && entry.info.blockCount) || entry.layers || 32, moe: entry.info ? entry.info.expertCount > 1 : !!entry.moe, kvLight: !!entry.kvLight };
  }
  kvOf(entry, t) { return t.kvCache || (t.kvQ8 && !(entry.info && /gpt-oss/i.test(entry.info.arch || '')) ? 'q8_0' : 'f16'); }

  // ---------- measured GPU memory ----------
  // m: {bytes, method} measured after the model server loaded this model with its current tuning. Keeps the
  // largest number seen for the same settings (compute buffers grow on the first answers), replaces it when the
  // settings changed. The Models and Context pages show it instead of the estimate.
  setMeasured(id, meas, hw = this.o.hw) {
    const mdl = this.load(); const e = mdl.models[id];
    if (!e || !meas || !(meas.bytes > 0)) return null;
    const t = e.tuning; const kvCache = this.kvOf(e, t); const sig = measuredSig({ ...t, kvCache });
    const prev = e.measured && e.measured.sig === sig ? e.measured : null;
    if (prev && prev.bytes >= meas.bytes) return null; // nothing new
    const est = hf.contextEstimate(this.descOf(e), hw, { ctx: t.ctx, kvCache, nCpuMoe: t.nCpuMoe, ngl: t.ngl });
    e.measured = { bytes: Math.round(meas.bytes), method: meas.method || null, at: new Date().toISOString(), sig, ctx: t.ctx, kvCache, nCpuMoe: t.nCpuMoe || 0, ngl: t.ngl ?? 99, vision: t.vision !== false, estimated: Math.round(est.total) };
    this.save(mdl);
    return e.measured;
  }
  // Measured minus estimated, for the settings it was measured with: added to later estimates of this model
  // (other context sizes, and the automatic tuning). Limited to half the estimate either way so one odd
  // reading cannot make a model look free or huge.
  measuredExtra(entry, hw = this.o.hw) {
    const m = entry.measured; if (!m || !(m.bytes > 0)) return 0;
    const est = m.estimated || hf.contextEstimate(this.descOf(entry, m.vision), hw, { ctx: m.ctx, kvCache: m.kvCache, nCpuMoe: m.nCpuMoe, ngl: m.ngl }).total;
    const d = m.bytes - est;
    return Math.max(-est / 2, Math.min(est / 2, d));
  }
  edit(id, patch = {}) {
    const m = this.load(); const e = m.models[id];
    if (!e) throw Object.assign(new Error(`no model ${id}`), { status: 404 });
    if (typeof patch.name === 'string' && patch.name.trim()) e.name = patch.name.trim().slice(0, 80);
    const t = patch.tuning || {};
    if (t.auto) e.tuning = { ...e.tuning, ...this.autoTuning(e), auto: true };
    const num = (v, lo, hi) => { const n = Number(v); if (!Number.isInteger(n) || n < lo || n > hi) throw new Error(`number out of range (${lo}-${hi})`); return n; };
    if (t.ctx !== undefined) { e.tuning.ctx = num(t.ctx, 512, 1048576); e.tuning.auto = false; }
    if (t.nCpuMoe !== undefined) { e.tuning.nCpuMoe = num(t.nCpuMoe, 0, 512); e.tuning.auto = false; }
    if (t.ngl !== undefined) { e.tuning.ngl = num(t.ngl, 0, 999); e.tuning.auto = false; }
    if (t.kvQ8 !== undefined) e.tuning.kvQ8 = !!t.kvQ8;
    if (t.kvCache !== undefined) { if (t.kvCache !== null && !hf.KV_TYPES[t.kvCache]) throw new Error('KV cache type is f16, q8_0 or q4_0'); e.tuning.kvCache = t.kvCache || undefined; }
    if (t.flashAttn !== undefined) { if (!['auto', 'on', 'off'].includes(t.flashAttn)) throw new Error('flash attention is auto, on or off'); e.tuning.flashAttn = t.flashAttn; }
    if (t.vision !== undefined) e.tuning.vision = !!t.vision;
    if (t.extraArgs !== undefined) e.tuning.extraArgs = checkExtraArgs(t.extraArgs);
    this.save(m); return e;
  }

  // ---------- add / download / replace ----------
  // choice: from hf.choiceFrom(...) or curatedChoice(). Registers it (not yet downloaded).
  add(choice, { id, name } = {}) {
    const m = this.load();
    const newId = id || slug(`${choice.repo.split('/')[1]}-${choice.quant}`);
    const entry = {
      id: newId, name: name || choice.name || `${choice.repo.split('/')[1].replace(/-GGUF$/i, '')} (${choice.quant})`,
      repo: choice.repo, quant: choice.quant, files: choice.files.map((f) => ({ path: f.path, size: f.size, sha256: f.sha256 || null })),
      mmproj: choice.mmproj ? { path: choice.mmproj.path, size: choice.mmproj.size, sha256: choice.mmproj.sha256 || null } : null,
      model: choice.model || choice.files[0].path, size: choice.size || choice.files.reduce((a, f) => a + f.size, 0) + (choice.mmproj ? choice.mmproj.size : 0),
      info: choice.info || null, layers: choice.layers || null, moe: choice.moe || false, kvLight: choice.kvLight || false, ctx: choice.ctx || null,
      labels: choice.labels || null, source: choice.source || 'hf', addedAt: new Date().toISOString(),
      tuning: { auto: true, ctx: 8192, nCpuMoe: 0, ngl: 99, kvQ8: true, vision: true, extraArgs: [], ...(choice.tuning || {}) },
    };
    if (!choice.tuning) entry.tuning = { ...entry.tuning, ...this.autoTuning(entry) };
    if (m.models[newId] && m.models[newId].repo !== entry.repo) throw new Error(`a different model already uses the id ${newId}`);
    m.models[newId] = { ...(m.models[newId] || {}), ...entry };
    this.save(m); return m.models[newId];
  }

  freeBytes() {
    try { const s = fs.statfsSync(fs.existsSync(this.dir) ? this.dir : path.dirname(this.dir)); return s.bavail * s.bsize; } catch { return null; }
  }

  // ---------- reuse files already on this computer ----------
  // Every GGUF in the known folders: [{abs, rel (to its folder), folder, size, name}]. Cached briefly.
  ggufsOnDisk({ fresh = false } = {}) {
    if (!fresh && this._scan && Date.now() - this._scan.at < 5000) return this._scan.files;
    const files = [];
    const walk = (folder, dir, depth) => {
      if (depth > 4) return;
      let ents = []; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const d of ents) {
        const abs = path.join(dir, d.name);
        if (d.isDirectory()) { if (!d.name.startsWith('.')) walk(folder, abs, depth + 1); continue; }
        if (!/\.gguf$/i.test(d.name) || fs.existsSync(`${abs}.part`)) continue;
        let st; try { st = fs.statSync(abs); } catch { continue; }
        files.push({ abs, rel: path.relative(folder, abs), folder, size: st.size, name: d.name, dev: st.dev });
      }
    };
    for (const f of this.folders()) walk(f, f, 0);
    this._scan = { at: Date.now(), files };
    return files;
  }

  // For a registered model (or a choice before it is added): which of its files are already on disk
  // somewhere Teknik knows, matched by file name and size. -> {all, found:[{path, abs, size}], missingBytes}
  findExisting(entryOrChoice) {
    const e = entryOrChoice;
    const want = [...(e.files || []), ...(e.mmproj ? [e.mmproj] : [])];
    const disk = this.ggufsOnDisk();
    const found = []; let missingBytes = 0;
    for (const f of want) {
      const name = path.basename(f.path);
      // Same name and size; a projector (mmproj-F16.gguf is a common name) must also sit next to the found model.
      let hit = disk.find((d) => d.name === name && (!f.size || d.size === f.size) && (!/mmproj/i.test(name) || !found.length || path.dirname(d.abs) === path.dirname(found[0].abs)));
      if (hit) found.push({ path: f.path, abs: hit.abs, size: hit.size, dev: hit.dev, sha256: f.sha256 || null }); else missingBytes += f.size || 0;
    }
    return { all: found.length === want.length && want.length > 0, found, missingBytes };
  }

  // Use the copies already on this computer: a hard link into Teknik's folder when on the same disk,
  // else the file is used where it is (never copied). sha256 is checked later (verifyReused).
  reuseExisting(id) {
    const m = this.load(); const e = m.models[id];
    if (!e) throw Object.assign(new Error(`no model ${id}`), { status: 404 });
    const r = this.findExisting(e);
    let devHere = null; try { fs.mkdirSync(this.dir, { recursive: true }); devHere = fs.statSync(this.dir).dev; } catch { /* unknown */ }
    const reused = [];
    for (const f of r.found) {
      const dest = (() => { const { locations, ...plain } = e; try { return this.filePath(plain, f.path); } catch { return null; } })();
      if (dest && path.resolve(dest) === path.resolve(f.abs)) { reused.push({ path: f.path, how: 'already here' }); continue; }
      let how = 'in place';
      if (dest && f.dev === devHere) {
        const made = !fs.existsSync(path.dirname(dest));
        try { fs.mkdirSync(path.dirname(dest), { recursive: true }); if (!fs.existsSync(dest)) fs.linkSync(f.abs, dest); how = 'linked'; }
        catch { how = 'in place'; if (made) { try { fs.rmdirSync(path.dirname(dest)); } catch { /* not empty */ } } }
      }
      if (how === 'in place') { e.locations = { ...(e.locations || {}), [f.path]: f.abs }; }
      else if (e.locations) delete e.locations[f.path];
      reused.push({ path: f.path, how, from: f.abs });
    }
    if (reused.length) { e.reused = { at: new Date().toISOString(), verified: false, files: reused.map((x) => x.path) }; this.save(m); }
    return { reused, all: r.all, missingBytes: r.missingBytes };
  }

  // Checks the sha256 of reused files against the ones Hugging Face lists (lfs.oid). Slow on 20 GB, so
  // it runs after the model is already usable. -> {ok, checked, mismatched:[path]}
  async verifyReused(id) {
    const crypto = require('crypto');
    const m = this.load(); const e = m.models[id];
    if (!e || !e.reused) return { ok: true, checked: 0, mismatched: [] };
    const all = [...e.files, ...(e.mmproj ? [e.mmproj] : [])];
    const mismatched = []; let checked = 0;
    for (const rel of e.reused.files) {
      const f = all.find((x) => x.path === rel); if (!f || !f.sha256) continue;
      const h = crypto.createHash('sha256');
      await new Promise((res, rej) => fs.createReadStream(this.filePath(e, rel)).on('data', (c) => h.update(c)).on('end', res).on('error', rej));
      checked++;
      if (h.digest('hex') !== f.sha256) mismatched.push(rel);
    }
    const m2 = this.load(); if (m2.models[id]) { m2.models[id].reused = { ...m2.models[id].reused, verified: !mismatched.length, mismatched }; this.save(m2); }
    return { ok: !mismatched.length, checked, mismatched };
  }

  // Downloads every file of a model (resumable, sha256-verified). opts: {onProgress({done,total}), signal}
  // Files already on this computer (same name and size in a known folder) are reused, never downloaded
  // again (opts.reuse === false turns that off).
  async download(id, opts = {}) {
    if (opts.reuse !== false) {
      const r = this.reuseExisting(id);
      if (r.all && this.present(this.get(id))) { const e = this.get(id); if (opts.onProgress) opts.onProgress({ done: e.size, total: e.size, finished: true, reused: true }); return e; }
    }
    if (!this.o.download) throw new Error('no downloader configured');
    const e = this.get(id);
    const files = [...e.files, ...(e.mmproj ? [e.mmproj] : [])];
    // Resolve every file first (fresh URL, size and sha256 when a resolver is set), then check the disk.
    const plan = [];
    for (const f of files) {
      let url = `${hf.HF}/${e.repo}/resolve/main/${f.path.split('/').map(encodeURIComponent).join('/')}?download=true`;
      let sha256 = f.sha256; let size = f.size;
      if (this.o.resolve) { const meta = await this.o.resolve(e.repo, f.path).catch(() => null); if (meta) { url = meta.url || url; sha256 = meta.sha256 || sha256; size = meta.size || size; } }
      plan.push({ f, url, sha256, size, dest: this.filePath(e, f.path) });
    }
    const total = plan.reduce((a, x) => a + x.size, 0);
    const missing = plan.filter((x) => !fs.existsSync(x.dest)).reduce((a, x) => a + x.size - (fs.existsSync(`${x.dest}.part`) ? fs.statSync(`${x.dest}.part`).size : 0), 0);
    const free = this.freeBytes();
    if (free !== null && missing > free) throw Object.assign(new Error(`not enough disk space: needs ${(missing / 1e9).toFixed(1)} GB, ${(free / 1e9).toFixed(1)} GB free`), { code: 'disk' });
    let base = 0;
    for (const x of plan) {
      if (e.locations && e.locations[x.f.path] && fs.existsSync(x.dest)) { base += x.size; continue; }
      await this.o.download(x.url, x.dest, { sha256: x.sha256, size: x.size, signal: opts.signal, token: typeof this.o.token === 'function' ? this.o.token() : this.o.token,
        onProgress: (p) => opts.onProgress && opts.onProgress({ done: base + (p.done || 0), total, bps: p.bps, file: x.f.path, verifying: p.verifying }) });
      base += x.size;
    }
    if (opts.onProgress) opts.onProgress({ done: total, total, finished: true });
    return this.get(id);
  }

  // Replace: add + download a new model and point the role at it. The old one stays until deleted.
  async replace(role, choice, opts = {}) {
    const e = this.add(choice, opts);
    await this.download(e.id, opts);
    this.assign(e.id, role);
    return e;
  }

  // ---------- delete ----------
  // Refuses when the model holds a role or is loaded, unless force. Frees the disk.
  remove(id, { force = false, loaded = [] } = {}) {
    const m = this.load(); const e = m.models[id];
    if (!e) throw Object.assign(new Error(`no model ${id}`), { status: 404 });
    const held = ROLE_IDS.filter((r) => m.roles[r] === id);
    if (!force && (held.length || loaded.includes(id))) throw Object.assign(new Error(`${e.name} is ${held.length ? `the ${held.map((r) => (r === 'fast' ? 'Quick' : r[0].toUpperCase() + r.slice(1))).join(' and ')} model` : 'loaded'}; pick another model for that role first, or delete with force`), { status: 409, code: 'in_use' });
    for (const r of held) m.roles[r] = null;
    const files = [...e.files, ...(e.mmproj ? [e.mmproj] : [])];
    // A projector shared with another entry (old flat installs) is kept.
    const usedElsewhere = new Set(Object.values(m.models).filter((x) => x.id !== id && x.flat === e.flat).flatMap((x) => [...x.files.map((f) => f.path), ...(x.mmproj ? [x.mmproj.path] : [])]));
    let freed = 0;
    for (const f of files) {
      if (e.flat && usedElsewhere.has(f.path)) continue;
      if (e.locations && e.locations[f.path]) continue; // the user's own copy elsewhere: Teknik only stops using it
      const p = this.filePath(e, f.path);
      try { freed += fs.statSync(p).size; fs.rmSync(p, { force: true }); fs.rmSync(`${p}.part`, { force: true }); } catch { /* already gone */ }
    }
    if (!e.flat) fs.rmSync(path.join(this.dir, id), { recursive: true, force: true });
    delete m.models[id];
    this.save(m);
    return { deleted: id, freed, unassigned: held };
  }

  // ---------- rescan: adopt GGUF files already on disk ----------
  // Looks in every known folder (Teknik's own, the installer's, the ones the user added). Files outside
  // Teknik's folder are used where they are. Unknown models get a family and a role guess from their GGUF
  // header (the guess is only a suggestion; roles are never changed for them). Image, voice and text
  // encoder files (image/, whisper/, kokoro/, or a non-LLM architecture) are left alone.
  rescan() {
    const m = this.load();
    const known = new Set(Object.values(m.models).flatMap((e) => [...e.files, ...(e.mmproj ? [e.mmproj] : [])].map((f) => { try { return this.filePath(e, f.path); } catch { return ''; } })));
    const adopted = [];
    const walk = (dir, rel = '', depth = 0) => {
      let ents = []; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
      const out = [];
      for (const d of ents) {
        if (d.isDirectory()) { if (!SKIP_DIRS.has(d.name) && !d.name.startsWith('.') && depth < 4) out.push(...walk(path.join(dir, d.name), path.join(rel, d.name), depth + 1)); continue; }
        if (/\.gguf$/i.test(d.name) && !fs.existsSync(path.join(dir, `${d.name}.part`))) out.push({ abs: path.join(dir, d.name), rel: path.join(rel, d.name), size: fs.statSync(path.join(dir, d.name)).size });
      }
      return out;
    };
    const own = path.resolve(this.dir);
    for (const folder of this.folders()) {
      const external = folder !== own;
      const found = walk(folder).filter((f) => !known.has(f.abs));
      const groups = hf.groupQuants(found.map((f) => ({ path: f.rel, size: f.size, sha256: null })));
      for (const g of groups.quants) {
        const top = g.first.split(path.sep)[0];
        if (!external && g.first.includes(path.sep) && m.models[top]) continue;
        const cur = curated.CATALOG.find((c) => c.files.some((f) => !f.mmproj && path.basename(f.file) === path.basename(g.first)));
        const info = cur ? null : readLocalInfo(path.join(folder, g.first));
        if (!cur && info && info.arch && NON_LLM_ARCH.test(info.arch)) continue; // a diffusion model or text encoder
        const dirOf = path.dirname(g.first);
        const mm = groups.mmproj.find((x) => path.dirname(x.path) === dirOf && (!cur || cur.files.some((f) => f.mmproj && path.basename(f.file) === path.basename(x.path))));
        let id = cur ? cur.id : slug(path.basename(g.first).replace(/-\d{5}-of-\d{5}\.gguf$/i, ''));
        if (m.models[id]) { if (cur || m.models[id].source !== 'adopted') continue; id = `${id}-${adopted.length + 2}`; if (m.models[id]) continue; }
        const entry = {
          id, name: cur ? cur.name : (info && info.name && !/^models?$/i.test(info.name) ? `${info.name} (${g.quant})` : path.basename(g.first).replace(/\.gguf$/i, '')), repo: cur ? cur.files[0].repo : null, quant: g.quant,
          files: g.files.map((f) => ({ path: f.path, size: (cur && cur.files.find((c) => !c.mmproj && path.basename(c.file) === path.basename(f.path)) || {}).size || f.size, sha256: null })),
          mmproj: (cur ? cur.vision : true) && mm ? { path: mm.path, size: (cur && (cur.files.find((c) => c.mmproj) || {}).size) || mm.size, sha256: null } : null,
          model: g.first, size: 0, info: info && info.blockCount ? info : null, layers: cur ? cur.layers : (info && info.blockCount) || null, moe: cur ? !!cur.moe : !!(info && info.expertCount > 1), kvLight: cur ? !!cur.kvLight : false, ctx: cur ? cur.ctx : null,
          source: 'adopted', flat: true, addedAt: new Date().toISOString(), tuning: { auto: true, ctx: 8192, nCpuMoe: 0, ngl: 99, kvQ8: true, vision: true, extraArgs: [] },
        };
        if (!cur) entry.guess = { family: (info && info.arch) || null, role: guessRole(g.first, info, !!mm, g.files.reduce((x, f) => x + f.size, 0)) };
        entry.size = entry.files.reduce((x, f) => x + f.size, 0) + (entry.mmproj ? entry.mmproj.size : 0);
        if (external) {
          entry.locations = Object.fromEntries([...entry.files, ...(entry.mmproj ? [entry.mmproj] : [])].map((f) => [f.path, path.join(folder, f.path)]));
          entry.folder = folder;
        } else if (dirOf && dirOf !== '.' && !dirOf.includes(path.sep) && dirOf === id) {
          // A model already in its own folder named after it (Teknik Core for your computer) keeps that layout.
          const strip = (x) => ({ ...x, path: x.path.slice(dirOf.length + 1) });
          entry.files = entry.files.map(strip); if (entry.mmproj) entry.mmproj = strip(entry.mmproj);
          entry.model = entry.model.slice(dirOf.length + 1); entry.flat = false;
        }
        entry.tuning = { ...entry.tuning, ...this.autoTuning(entry) };
        m.models[id] = entry; adopted.push(id);
        for (const f of [...entry.files, ...(entry.mmproj ? [entry.mmproj] : [])]) { try { known.add(this.filePath(entry, f.path)); } catch { /* skip */ } }
        // Roles only for models in Teknik's own folder (as before); models found elsewhere are offered, not assigned.
        if (cur && !external) for (const r of cur.roles) if (!m.roles[r]) m.roles[r] = id;
      }
    }
    if (adopted.length) this.save(m);
    this._scan = null;
    return adopted;
  }

  // ---------- llama-swap config ----------
  // Model entries for every role that points at a downloaded model (llama-swap names = role ids).
  // extras: {yaml: '  "image": ...' lines already indented under models:, gpu: [names], cpu: [names]}
  configYaml({ server, extras = null, header = '# Written by Teknik. Change models with `teknik-engine models` or in Teknik, not here.' }) {
    const m = this.load();
    const lines = [header, 'healthCheckTimeout: 600', 'models:'];
    const gpu = [];
    for (const role of ROLE_IDS) {
      const id = m.roles[role]; const e = id && m.models[id];
      if (!e || !this.present(e)) continue;
      const args = hf.serverArgs({ tuning: e.tuning, info: e.info }, this.paths(e)).concat(e.tuning.extraArgs || []);
      lines.push(`  ${q(role)}:`, '    proxy: http://127.0.0.1:${PORT}',
        `    cmd: ${q([q(server), '--host 127.0.0.1 --port ${PORT}', ...args.map((a) => (/^[\w.:/=+,|-]+$/.test(a) ? a : q(a)))].join(' '))}`);
      gpu.push(role);
    }
    if (extras && extras.yaml) lines.push(extras.yaml.replace(/\s+$/, ''));
    const gpuAll = [...gpu, ...((extras && extras.gpu) || [])]; const cpu = (extras && extras.cpu) || [];
    // GPU models swap with each other (one at a time in VRAM); CPU voice models stay loaded beside them.
    // Same routing format the installer validated with `llama-swap -validate`.
    if (gpuAll.length || cpu.length) {
      lines.push('routing:', '  router:', '    use: group', '    settings:', '      groups:');
      if (gpuAll.length) lines.push('        "gpu":', '          swap: true', '          exclusive: false', '          members:', ...gpuAll.map((x) => `            - ${q(x)}`));
      if (cpu.length) lines.push('        "cpu":', '          swap: false', '          exclusive: false', '          persistent: true', '          members:', ...cpu.map((x) => `            - ${q(x)}`));
    }
    return `${lines.join('\n')}\n`;
  }
}

// Write a new llama-swap config and restart; if it does not come back healthy, put the old one back.
// io: {restart(): Promise, healthy(): Promise<bool>, timeoutMs}
async function applyConfig(confFile, yaml, io) {
  const prev = fs.existsSync(confFile) ? fs.readFileSync(confFile, 'utf8') : null;
  fs.mkdirSync(path.dirname(confFile), { recursive: true });
  fs.writeFileSync(`${confFile}.new`, yaml); fs.renameSync(`${confFile}.new`, confFile);
  const waitHealthy = async () => {
    const t0 = Date.now();
    while (Date.now() - t0 < (io.timeoutMs || 30000)) { if (await io.healthy()) return true; await new Promise((r) => setTimeout(r, 500)); }
    return false;
  };
  try { await io.restart(); } catch { /* judged by health below */ }
  if (await waitHealthy()) return { ok: true, rolledBack: false };
  if (prev !== null) {
    fs.writeFileSync(confFile, prev);
    try { await io.restart(); } catch { /* best effort */ }
    await waitHealthy();
  }
  const err = new Error('the engine did not start with the new settings, so the previous ones were restored');
  err.code = 'rolled_back'; throw err;
}

// A curated model as a store choice.
function curatedChoice(c) {
  const main = c.files.filter((f) => !f.mmproj); const mm = c.files.find((f) => f.mmproj);
  return { repo: main[0].repo, quant: hf.quantOf(main[0].file), files: main.map((f) => ({ path: f.file, size: f.size, sha256: null })),
    mmproj: mm ? { path: mm.file, size: mm.size, sha256: null } : null, model: main[0].file, name: c.name, layers: c.layers, moe: !!c.moe, kvLight: !!c.kvLight, ctx: c.ctx, source: 'curated' };
}

module.exports = { measuredSig, ModelStore, applyConfig, curatedChoice, checkExtraArgs, ALLOWED_FLAGS, ROLE_IDS, normRole };
