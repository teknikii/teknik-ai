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

const slug = (s) => String(s).toLowerCase().replace(/\.gguf$/i, '').replace(/[^a-z0-9.]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80);
const q = (s) => JSON.stringify(String(s));

class ModelStore {
  // dir: where the models live. opts: {download(url, dest, {sha256,size,onProgress,signal}), hw, token}
  constructor(dir, opts = {}) {
    this.dir = dir;
    this.file = path.join(dir, 'teknik-models.json');
    this.o = opts;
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
    const p = entry.info && entry.info.blockCount ? hf.bestCtx(desc, hw) : hf.planFor(desc, hw, { ctx: entry.ctx || 8192 });
    return { ctx: p.ctx, nCpuMoe: p.nCpuMoe, ngl: p.ngl, kvQ8: p.ngl > 0 && !entry.kvLight, fit: p.fits, fitLabel: p.label };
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

  // Downloads every file of a model (resumable, sha256-verified). opts: {onProgress({done,total}), signal}
  async download(id, opts = {}) {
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
      const p = this.filePath(e, f.path);
      try { freed += fs.statSync(p).size; fs.rmSync(p, { force: true }); fs.rmSync(`${p}.part`, { force: true }); } catch { /* already gone */ }
    }
    if (!e.flat) fs.rmSync(path.join(this.dir, id), { recursive: true, force: true });
    delete m.models[id];
    this.save(m);
    return { deleted: id, freed, unassigned: held };
  }

  // ---------- rescan: adopt GGUF files already on disk ----------
  rescan() {
    const m = this.load();
    const known = new Set(Object.values(m.models).flatMap((e) => [...e.files, ...(e.mmproj ? [e.mmproj] : [])].map((f) => { try { return this.filePath(e, f.path); } catch { return ''; } })));
    const adopted = [];
    const walk = (dir, rel = '') => {
      let ents = []; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
      const out = [];
      for (const d of ents) {
        if (d.isDirectory()) { if (!SKIP_DIRS.has(d.name)) out.push(...walk(path.join(dir, d.name), path.join(rel, d.name))); continue; }
        if (/\.gguf$/i.test(d.name) && !fs.existsSync(path.join(dir, `${d.name}.part`))) out.push({ abs: path.join(dir, d.name), rel: path.join(rel, d.name), size: fs.statSync(path.join(dir, d.name)).size });
      }
      return out;
    };
    const found = walk(this.dir).filter((f) => !known.has(f.abs));
    const groups = hf.groupQuants(found.map((f) => ({ path: f.rel, size: f.size, sha256: null })));
    for (const g of groups.quants) {
      const top = g.first.split(path.sep)[0];
      const inOwnDir = g.first.includes(path.sep) && m.models[top];
      if (inOwnDir) continue;
      const cur = curated.CATALOG.find((c) => c.files.some((f) => !f.mmproj && path.basename(f.file) === path.basename(g.first)));
      const folder = path.dirname(g.first);
      const mm = groups.mmproj.find((x) => path.dirname(x.path) === folder && (!cur || cur.files.some((f) => f.mmproj && path.basename(f.file) === path.basename(x.path))));
      const id = cur ? cur.id : slug(path.basename(g.first).replace(/-\d{5}-of-\d{5}\.gguf$/i, ''));
      if (m.models[id]) continue;
      const entry = {
        id, name: cur ? cur.name : path.basename(g.first).replace(/\.gguf$/i, ''), repo: cur ? cur.files[0].repo : null, quant: g.quant,
        // Sizes: the catalog's for a recommended model (same file), else what is on disk.
        files: g.files.map((f) => ({ path: f.path, size: (cur && cur.files.find((c) => !c.mmproj && path.basename(c.file) === path.basename(f.path)) || {}).size || f.size, sha256: null })),
        mmproj: (cur ? cur.vision : true) && mm ? { path: mm.path, size: (cur && (cur.files.find((c) => c.mmproj) || {}).size) || mm.size, sha256: null } : null,
        model: g.first, size: 0, info: null, layers: cur ? cur.layers : null, moe: cur ? !!cur.moe : false, kvLight: cur ? !!cur.kvLight : false, ctx: cur ? cur.ctx : null,
        source: 'adopted', flat: true, addedAt: new Date().toISOString(), tuning: { auto: true, ctx: 8192, nCpuMoe: 0, ngl: 99, kvQ8: true, vision: true, extraArgs: [] },
      };
      entry.size = entry.files.reduce((x, f) => x + f.size, 0) + (entry.mmproj ? entry.mmproj.size : 0);
      entry.tuning = { ...entry.tuning, ...this.autoTuning(entry) };
      // A model already in its own folder named after it (Teknik Core for your computer) keeps that layout.
      if (folder && folder !== '.' && !folder.includes(path.sep) && folder === id) {
        const strip = (x) => ({ ...x, path: x.path.slice(folder.length + 1) });
        entry.files = entry.files.map(strip); if (entry.mmproj) entry.mmproj = strip(entry.mmproj);
        entry.model = entry.model.slice(folder.length + 1); entry.flat = false;
      }
      m.models[id] = entry; adopted.push(id);
      if (cur) for (const r of cur.roles) if (!m.roles[r]) m.roles[r] = id;
    }
    if (adopted.length) this.save(m);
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

module.exports = { ModelStore, applyConfig, curatedChoice, checkExtraArgs, ALLOWED_FLAGS, ROLE_IDS, normRole };
