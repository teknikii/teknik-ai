'use strict';
// The engine: installs llama.cpp + llama-swap, keeps the model store, writes the llama-swap config,
// and starts/stops/restarts it. Emits events: 'state', 'progress', 'log'.
const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn, execFileSync } = require('child_process');
const { EventEmitter } = require('events');
const catalog = require('./catalog');
const releases = require('./releases');
const { download } = require('./download');
// The model registry is the same one the Engine uses (packages/hf-models/store.js): one manifest next to the models.
const hf = require('../../../packages/hf-models');
const { ModelStore, curatedChoice } = require('../../../packages/hf-models/store');
const hfDownload = require('../../../packages/hf-models/download').download;

const LOG_MAX = 2000;
const exe = (n) => (process.platform === 'win32' ? `${n}.exe` : n);

function findFile(dir, name) {
  if (!fs.existsSync(dir)) return null;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isFile() && e.name === name) return p;
    if (e.isDirectory()) { const f = findFile(p, name); if (f) return f; }
  }
  return null;
}
const q = (s) => JSON.stringify(String(s)); // quoted for llama-swap's shell-like cmd splitting

class Engine extends EventEmitter {
  // opts: {dataDir, hw, settings(), saveSettings(patch), swapPort, binDir?(tests), releases?(tests)}
  constructor(opts) {
    super();
    this.o = opts;
    this.dir = path.join(opts.dataDir, 'engine');
    this.modelsDir = path.join(opts.dataDir, 'models');
    this.state = { status: 'stopped', error: null, since: null, running: [] };
    this.logs = [];
    this.child = null;
    this.downloads = new Map(); // id -> {done,total,bps,abort}
    this.rel = opts.releases || releases;
    this.store = new ModelStore(this.modelsDir, { download: opts.download || hfDownload, hw: opts.hw, token: () => opts.settings().hfToken,
      resolve: (repo, file) => (this.rel.hfFile ? this.rel.hfFile(repo, file) : Promise.resolve(null)) });
    this.migrate();
  }

  // Models downloaded before the shared registry (folders named after curated ids) are adopted once,
  // and the old default/roles settings become store roles.
  migrate() {
    try {
      this.store.rescan();
      const s = this.o.settings(); const r = this.store.roles(); const ids = new Set(this.store.list().map((e) => e.id));
      if (!r.main && s.defaultModel && ids.has(s.defaultModel)) this.store.assign(s.defaultModel, 'main');
      for (const role of ['coder', 'fast']) if (!this.store.roles()[role] && s.roles && s.roles[role] && ids.has(s.roles[role])) this.store.assign(s.roles[role], role);
      // A computer with models always has a Main model.
      if (!this.store.roles().main && this.installed().length) this.store.assign(this.installed()[0], 'main');
      for (const [id, t] of Object.entries(s.tuning || {})) if (ids.has(id) && t && Object.keys(t).length) { try { this.store.edit(id, { tuning: t }); } catch { /* ignore old values */ } }
    } catch (e) { this.log(`model registry: ${e.message}`); }
  }

  log(line, src = 'teknik') {
    const entry = { t: new Date().toISOString(), src, line: String(line).replace(/\s+$/, '') };
    this.logs.push(entry); if (this.logs.length > LOG_MAX) this.logs.splice(0, this.logs.length - LOG_MAX);
    this.emit('log', entry);
  }
  setState(patch) { Object.assign(this.state, patch); this.emit('state', { ...this.state }); }

  // ---------- engine binaries ----------
  binaries() {
    if (this.o.binDir) return { server: findFile(this.o.binDir, exe('llama-server')), swap: findFile(this.o.binDir, exe('llama-swap')) };
    return { server: findFile(path.join(this.dir, 'llama.cpp'), exe('llama-server')), swap: findFile(path.join(this.dir, 'llama-swap'), exe('llama-swap')) };
  }
  engineInstalled() { const b = this.binaries(); return !!(b.server && b.swap); }

  async installEngine() {
    const hw = this.o.hw;
    const backend = this.o.settings().engine.backend || hw.backend;
    this.log(`installing the AI engine for ${hw.platform}/${hw.arch} (${backend})`);
    const lc = await this.rel.llamaCpp(hw.platform, hw.arch, backend);
    const ls = await this.rel.llamaSwap(hw.platform, hw.arch);
    const tmp = path.join(this.dir, 'downloads');
    for (const [what, item, into] of [['llama.cpp', lc, 'llama.cpp'], ['llama-swap', ls, 'llama-swap'], ...lc.extra.map((x) => ['CUDA runtime', x, 'llama.cpp'])]) {
      const file = path.join(tmp, item.name);
      await download(item.url, file, { sha256: item.sha256, size: item.size, onProgress: (p) => this.emit('progress', { id: `engine:${what}`, ...p }) });
      const out = path.join(this.dir, into);
      if (what !== 'CUDA runtime') fs.rmSync(out, { recursive: true, force: true });
      fs.mkdirSync(out, { recursive: true });
      // Windows: the system bsdtar (zip + drive letters); a Git tar earlier in PATH would fail.
      const tarBin = process.platform === 'win32' ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
      execFileSync(tarBin, ['-xf', file, '-C', out], { windowsHide: true });
      fs.rmSync(file, { force: true });
      this.log(`installed ${what} ${item.tag || ''}`.trim());
    }
    if (process.platform !== 'win32') for (const b of Object.values(this.binaries())) if (b) fs.chmodSync(b, 0o755);
    this.o.saveSettings({ engine: { ...this.o.settings().engine, llamaTag: lc.tag, swapTag: ls.tag, backend } });
    this.emit('progress', { id: 'engine', done: 1, total: 1, finished: true });
  }

  // ---------- models (shared registry) ----------
  entry(id) { try { return this.store.get(id); } catch { return null; } }
  modelPaths(id) { const e = this.entry(id); if (!e) return null; const p = this.store.paths(e); return { dir: path.join(this.modelsDir, id), model: p.model, mmproj: p.mmproj }; }
  isInstalled(id) { const e = this.entry(id); return !!e && this.store.present(e); }
  installed() { return this.store.list().filter((e) => e.present).map((e) => e.id); }
  storeList() { return this.store.list(); }

  async downloadEntry(id, name) {
    if (this.downloads.has(id)) return;
    const ac = new AbortController();
    const e = this.store.get(id);
    const st = { done: 0, total: e.size, bps: 0, abort: () => ac.abort() };
    this.downloads.set(id, st);
    try {
      await this.store.download(id, { signal: ac.signal, onProgress: (p) => { st.done = p.done; st.bps = p.bps; this.emit('progress', { id, done: p.done, total: p.total, bps: p.bps, verifying: p.verifying }); } });
      this.log(`downloaded ${name}`);
      if (!this.store.roles().main) this.store.assign(id, 'main');
      this.emit('progress', { id, done: e.size, total: e.size, finished: true });
      this.emit('models');
    } catch (err) {
      this.log(`download of ${name} stopped: ${err.message}`);
      this.emit('progress', { id, error: ac.signal.aborted ? 'cancelled' : err.message });
      if (!ac.signal.aborted) throw err;
    } finally { this.downloads.delete(id); }
  }

  // A recommended (curated) model.
  async downloadModel(id) {
    const m = catalog.byId(id);
    if (!m) { if (this.entry(id)) return this.downloadEntry(id, this.entry(id).name); throw new Error(`unknown model ${id}`); }
    if (!this.entry(id)) this.store.add(curatedChoice(m), { id, name: m.name });
    return this.downloadEntry(id, m.name);
  }

  // Any GGUF repo on Hugging Face: {repo, quant|file, role?, vision?}. Returns the new model id; downloads in the background.
  async addFromHf({ repo, quant, file, role, vision }) {
    const d = await hf.describeRepo(String(repo), this.o.hw, { token: this.o.settings().hfToken });
    const row = file ? d.quants.find((q) => q.files.some((f) => f.path === file)) : quant ? d.quants.find((q) => q.quant.toUpperCase() === String(quant).toUpperCase()) : d.quants.find((q) => q.recommended);
    if (!row) throw Object.assign(new Error('that quantization is not in the repo'), { status: 400 });
    const e = this.store.add(hf.choiceFrom(String(repo), row, vision === false ? null : d.mmproj, role || null, d.info));
    this.downloadEntry(e.id, e.name).then(() => { if (role) return this.setRole(e.id, role); }).catch(() => {});
    return e.id;
  }

  cancelDownload(id) { const d = this.downloads.get(id); if (d) d.abort(); }

  async deleteModel(id, { force = true } = {}) {
    if (!this.entry(id)) throw new Error(`unknown model ${id}`);
    const running = this.state.status === 'running';
    if (running) await this.stop();
    try { this.store.remove(id, { force }); } finally {
      if (!this.store.roles().main && this.installed().length) this.store.assign(this.installed()[0], 'main');
      this.log(`deleted ${id}`); this.emit('models');
      if (running && this.installed().length) await this.start();
    }
  }

  async setRole(id, role) { this.store.assign(id, role); this.emit('models'); if (this.state.status === 'running') await this.restart(); return this.store.roles(); }
  async editModel(id, patch) { const e = this.store.edit(id, patch); this.emit('models'); if (this.state.status === 'running') await this.restart(); return e; }

  // Roles the rest of Teknik asks for (main / coder / fast) mapped to installed models.
  roles() {
    const r = this.store.roles(); const inst = this.installed();
    const main = inst.includes(r.main) ? r.main : inst[0] || null;
    return { main, coder: inst.includes(r.coder) ? r.coder : main, fast: inst.includes(r.fast) ? r.fast : main };
  }

  // ---------- llama-swap config ----------
  // One entry per installed model (named by id; the endpoint maps main/coder/quick to ids), tuning from the registry.
  swapConfig() {
    const { server } = this.binaries();
    const lines = ['# Written by Teknik Core. Change models and tuning in the app, not here.', 'healthCheckTimeout: 600', 'models:'];
    for (const id of this.installed()) {
      const e = this.store.get(id);
      const args = hf.serverArgs({ tuning: e.tuning, info: e.info }, this.store.paths(e)).concat(e.tuning.extraArgs || []);
      lines.push(`  ${q(id)}:`, `    cmd: ${q([q(server), '--host 127.0.0.1 --port ${PORT}', ...args.map((a) => (/^[\w.:/=+,|-]+$/.test(a) ? a : q(a)))].join(' '))}`);
    }
    const def = this.roles().main;
    if (def) lines.push('hooks:', '  on_startup:', '    preload:', `      - ${q(def)}`);
    return `${lines.join('\n')}\n`;
  }

  // ---------- run ----------
  async start() {
    if (this.child) return;
    if (!this.engineInstalled()) await this.installEngine();
    if (!this.installed().length) throw new Error('download a model first');
    const cfgFile = path.join(this.dir, 'llama-swap.yaml');
    fs.mkdirSync(this.dir, { recursive: true });
    fs.writeFileSync(cfgFile, this.swapConfig());
    const { swap } = this.binaries();
    this.setState({ status: 'starting', error: null });
    this.log(`starting llama-swap on 127.0.0.1:${this.o.swapPort}`);
    const child = spawn(swap, ['-config', cfgFile, '-listen', `127.0.0.1:${this.o.swapPort}`], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    this.child = child;
    const pipe = (stream, src) => { let buf = ''; stream.on('data', (c) => { buf += c; let i; while ((i = buf.indexOf('\n')) >= 0) { this.log(buf.slice(0, i), src); buf = buf.slice(i + 1); } }); };
    pipe(child.stdout, 'engine'); pipe(child.stderr, 'engine');
    child.on('exit', (code, sig) => {
      if (this.child !== child) return;
      this.child = null;
      const wanted = this.stopping; this.stopping = false;
      this.setState({ status: wanted ? 'stopped' : 'error', error: wanted ? null : `engine stopped unexpectedly (${sig || code})`, running: [] });
      this.log(wanted ? 'engine stopped' : `engine exited (${sig || code})`);
    });
    // Healthy when llama-swap answers.
    const t0 = Date.now();
    while (Date.now() - t0 < 20000) {
      if (!this.child) throw new Error(this.state.error || 'engine failed to start');
      if (await this.ping()) { this.setState({ status: 'running', since: new Date().toISOString() }); return; }
      await new Promise((r) => setTimeout(r, 300));
    }
    await this.stop(); throw new Error('engine did not answer in 20 s');
  }

  stop() {
    const child = this.child;
    if (!child) { this.setState({ status: 'stopped' }); return Promise.resolve(); }
    this.stopping = true;
    return new Promise((resolve) => {
      child.once('exit', resolve);
      try { child.kill('SIGTERM'); } catch { /* gone */ }
      setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } }, 8000).unref();
    });
  }
  async restart() { await this.stop(); await this.start(); }

  ping() {
    return new Promise((resolve) => {
      const r = http.get({ host: '127.0.0.1', port: this.o.swapPort, path: '/v1/models', timeout: 2000 }, (res) => { res.resume(); resolve(res.statusCode === 200); });
      r.on('error', () => resolve(false)); r.on('timeout', () => { r.destroy(); resolve(false); });
    });
  }
  async refreshRunning() {
    if (this.state.status !== 'running') return [];
    try {
      const r = await fetch(`http://127.0.0.1:${this.o.swapPort}/running`, { signal: AbortSignal.timeout(2000) });
      const j = await r.json();
      const running = (j.running || []).map((x) => ({ model: x.model, state: x.state }));
      this.state.running = running; return running;
    } catch { return this.state.running; }
  }
}

module.exports = { Engine, findFile };
