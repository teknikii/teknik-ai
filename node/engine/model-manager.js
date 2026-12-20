'use strict';
// The one model manager. Teknik Core on a computer has two front doors: the desktop runtime
// (packages/core-runtime, which runs llama-swap as a child process) and the headless `teknik-core` (node/, which
// runs it as a systemd user service). Both manage models the same way through this file: pick a model (curated, a
// Hugging Face repo or link), register it in the model store, download it with progress, give it a role, and keep
// the models folders. Starting and stopping the model server stays with each front door.
//
// It lives in node/engine because that folder is what every Teknik Core install has: the headless installer and its
// updater ship node/engine/*.js (and packages/hf-models as hf-models/), and the desktop Core pack ships the whole
// repo layout, node/ included. packages/core-runtime is not part of a headless install.
//
// opts: {store (hf-models ModelStore), hw (hardware.detect() or common.hardware() shape, or a function giving it),
//        modelsDir, settings: {get(): {modelsDir?, modelFolders?, hfToken?}, patch(p)},
//        downloads? (a Map to share running downloads between managers made per request)}
// Events: 'progress' {id, done, total, bps, verifying?, finished?, error?}, 'models' (the list changed), 'log' line.
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');

// hf-models sits next to the engine folder in an install (teknik-engine/hf-models) and in packages/ in the repo.
function requireHf(name = 'index') {
  const tries = [path.join(__dirname, '..', 'hf-models', name), path.join(__dirname, '..', '..', 'packages', 'hf-models', name)];
  for (const t of tries) { try { return require(t); } catch (e) { if (e.code !== 'MODULE_NOT_FOUND' || !String(e.message).includes(t)) throw e; } }
  throw new Error('hf-models is missing; reinstall Teknik Core');
}

const bad = (message) => Object.assign(new Error(message), { status: 400 });

class ModelManager extends EventEmitter {
  constructor(opts) {
    super();
    this.o = opts;
    this.store = opts.store;
    this.modelsDir = opts.modelsDir || opts.store.dir;
    this.downloads = opts.downloads || new Map(); // id -> {done, total, bps, abort, promise}
  }

  get hw() { return typeof this.o.hw === 'function' ? this.o.hw() : this.o.hw; }

  settings() { return this.o.settings.get() || {}; }
  log(line) { this.emit('log', String(line)); }

  // ---------- what is installed ----------
  entry(id) { try { return this.store.get(id); } catch { return null; } }
  isInstalled(id) { const e = this.entry(id); return !!e && this.store.present(e); }
  installed() { return this.store.list().filter((e) => e.present).map((e) => e.id); }
  list() { return this.store.list(); }

  // Roles the rest of Teknik asks for (main / coder / fast) mapped to installed models; Coder and Quick fall back to Main.
  roles() {
    const r = this.store.roles(); const inst = this.installed();
    const main = inst.includes(r.main) ? r.main : inst[0] || null;
    return { main, coder: inst.includes(r.coder) ? r.coder : main, fast: inst.includes(r.fast) ? r.fast : main };
  }

  // ---------- choosing a model ----------
  // {curated} | {repo, quant?|file?, vision?, role?} | {ref: any Hugging Face link or owner/repo[:file.gguf|:QUANT]}
  // -> {choice, id?, name?} (id and name for a curated model).
  async resolveChoice(a = {}) {
    const hf = requireHf(); const { curatedChoice } = requireHf('store');
    if (a.curated) {
      const c = hf.curated.byId(String(a.curated));
      if (!c) throw bad(`no curated model ${a.curated}`);
      return { choice: curatedChoice(c), id: String(a.curated), name: c.name };
    }
    let { repo, quant, file } = a;
    if (a.ref) { const r = hf.parseRef(a.ref); repo = r.repo; file = file || r.file || undefined; quant = quant || r.quant || undefined; }
    if (!repo) throw bad('give a Hugging Face link, owner/repo or a curated id');
    const d = await hf.describeRepo(String(repo), this.hw, { token: this.settings().hfToken || undefined });
    const row = file ? d.quants.find((q) => q.files.some((f) => f.path === file))
      : quant ? d.quants.find((q) => q.quant.toUpperCase() === String(quant).toUpperCase()) : d.quants.find((q) => q.recommended);
    if (!row) throw bad('that quantization was not found in the repo');
    return { choice: { ...hf.choiceFrom(String(repo), row, a.vision === false ? null : d.mmproj, a.role || null, d.info), labels: null } };
  }

  // Resolves and registers a model (nothing downloads yet). A curated model already in the store keeps its entry
  // (and the tuning the owner gave it). -> store entry
  async register(a = {}) {
    const r = await this.resolveChoice(a);
    if (r.id && this.entry(r.id)) return this.entry(r.id);
    return this.store.add(r.choice, r.id ? { id: r.id, name: r.name } : {});
  }

  // ---------- downloading ----------
  // Downloads a registered model. A second call for a model that is already downloading waits for that download.
  // opts: {autoMain: give it the Main role when no model has it, onProgress(p)}
  downloadEntry(id, name, { autoMain = true, onProgress } = {}) {
    const running = this.downloads.get(id);
    if (running) return running.promise;
    const ac = new AbortController();
    const e = this.store.get(id);
    const st = { done: 0, total: e.size, bps: 0, abort: () => ac.abort() };
    this.downloads.set(id, st);
    st.promise = (async () => {
      try {
        await this.store.download(id, { signal: ac.signal, onProgress: (p) => {
          st.done = p.done; st.bps = p.bps;
          this.emit('progress', { id, done: p.done, total: p.total, bps: p.bps, verifying: p.verifying });
          if (onProgress) onProgress(p);
        } });
        this.log(`downloaded ${name || id}`);
        if (autoMain && !this.store.roles().main) this.store.assign(id, 'main');
        this.emit('progress', { id, done: e.size, total: e.size, finished: true });
        this.emit('models');
      } catch (err) {
        this.log(`download of ${name || id} stopped: ${err.message}`);
        this.emit('progress', { id, error: ac.signal.aborted ? 'cancelled' : err.message });
        if (!ac.signal.aborted) throw err;
      } finally { this.downloads.delete(id); }
    })();
    return st.promise;
  }
  cancelDownload(id) { const d = this.downloads.get(id); if (d) d.abort(); }

  // Register and start the download. -> {id, entry, job (Promise of the download)}
  async add(a = {}, opts = {}) {
    const entry = await this.register(a);
    const job = this.downloadEntry(entry.id, entry.name, opts);
    return { id: entry.id, entry, job };
  }

  // ---------- models folders + models already on this computer ----------
  folders() {
    const primary = path.resolve(this.modelsDir); const added = (this.settings().modelFolders || []).map((d) => path.resolve(d));
    return this.store.folders().map((dir) => {
      let free = null; try { const st = fs.statfsSync(dir); free = st.bavail * st.bsize; } catch { /* unknown */ }
      const models = this.store.list().filter((e) => e.present && (dir === primary ? !e.locations : Object.values(e.locations || {}).some((p) => p.startsWith(dir + path.sep)))).length;
      return { path: dir, primary: dir === primary, added: added.includes(dir), models, free };
    });
  }
  addFolder(dir) {
    const d = path.resolve(String(dir || ''));
    if (!fs.existsSync(d) || !fs.statSync(d).isDirectory()) throw bad('that folder does not exist');
    const list = new Set((this.settings().modelFolders || []).map((x) => path.resolve(x))); list.add(d);
    this.o.settings.patch({ modelFolders: [...list] });
    const adopted = this.store.rescan(); this.emit('models'); return { adopted, folders: this.folders() };
  }
  removeFolder(dir) {
    const d = path.resolve(String(dir || ''));
    if (d === path.resolve(this.modelsDir)) throw bad('that is where new models go; pick another models folder first');
    // Models used from that folder are forgotten (files stay where they are).
    const m = this.store.load(); const held = Object.keys(m.roles).filter((r) => m.roles[r] && m.models[m.roles[r]] && Object.values(m.models[m.roles[r]].locations || {}).some((p) => p.startsWith(d + path.sep)));
    for (const [id, e] of Object.entries(m.models)) if (Object.values(e.locations || {}).some((p) => p.startsWith(d + path.sep))) delete m.models[id];
    for (const r of held) m.roles[r] = null;
    this.store.save(m);
    this.o.settings.patch({ modelFolders: (this.settings().modelFolders || []).filter((x) => path.resolve(x) !== d) });
    this.emit('models'); return { folders: this.folders(), unassigned: held };
  }
  // New downloads go to `dir`. Nothing is copied: models already downloaded stay where they are and keep
  // working (their old folder stays a known folder).
  setModelsDir(dir) {
    const d = path.resolve(String(dir || ''));
    fs.mkdirSync(d, { recursive: true });
    const old = path.resolve(this.modelsDir);
    if (d === old) return { folders: this.folders() };
    const m = this.store.load();
    for (const e of Object.values(m.models)) {
      if (e.locations && Object.keys(e.locations).length >= e.files.length + (e.mmproj ? 1 : 0)) continue;
      const loc = { ...(e.locations || {}) };
      for (const f of [...e.files, ...(e.mmproj ? [e.mmproj] : [])]) if (!loc[f.path]) { try { loc[f.path] = this.store.filePath(e, f.path); } catch { /* skip */ } }
      e.locations = loc;
    }
    const folders = new Set((this.settings().modelFolders || []).map((x) => path.resolve(x))); folders.add(old); folders.delete(d);
    this.o.settings.patch({ modelsDir: d, modelFolders: [...folders] });
    this.modelsDir = d; this.store.dir = d; this.store.file = path.join(d, 'teknik-models.json'); this.store._scan = null;
    const existing = (() => { try { return JSON.parse(fs.readFileSync(this.store.file, 'utf8')); } catch { return null; } })();
    if (existing && existing.models) { for (const [id, e] of Object.entries(m.models)) if (!existing.models[id]) existing.models[id] = e; existing.roles = { ...m.roles, ...Object.fromEntries(Object.entries(existing.roles || {}).filter(([, v]) => v)) }; this.store.save(existing); }
    else this.store.save(m);
    this.store.rescan(); this.emit('models');
    return { folders: this.folders() };
  }
  rescan() { const adopted = this.store.rescan(); if (adopted.length) this.emit('models'); return { adopted }; }
  // A model the store could use without downloading (same files already in a known folder).
  foundOnDisk(entryOrChoice) { const r = this.store.findExisting(entryOrChoice); return r.all ? r.found.map((f) => f.abs) : null; }
}

module.exports = { ModelManager, requireHf };
