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

  // ---------- models ----------
  modelPaths(id) {
    const m = catalog.byId(id); if (!m) return null;
    const dir = path.join(this.modelsDir, id);
    const main = m.files.find((f) => !f.mmproj); const mm = m.files.find((f) => f.mmproj);
    return { dir, model: path.join(dir, main.file), mmproj: mm ? path.join(dir, mm.file) : null };
  }
  isInstalled(id) { const p = this.modelPaths(id); return !!p && fs.existsSync(p.model) && (!p.mmproj || fs.existsSync(p.mmproj)); }
  installed() { return catalog.CATALOG.filter((m) => this.isInstalled(m.id)).map((m) => m.id); }

  async downloadModel(id) {
    const m = catalog.byId(id); if (!m) throw new Error(`unknown model ${id}`);
    if (this.downloads.has(id)) return;
    const ac = new AbortController();
    const files = m.files;
    const totalAll = catalog.totalBytes(m);
    const st = { done: 0, total: totalAll, bps: 0, abort: () => ac.abort() };
    this.downloads.set(id, st);
    let base = 0;
    try {
      for (const f of files) {
        const meta = await this.rel.hfFile(f.repo, f.file).catch(() => ({ url: `https://huggingface.co/${f.repo}/resolve/main/${encodeURIComponent(f.file)}?download=true`, size: f.size, sha256: null }));
        await download(meta.url, path.join(this.modelsDir, id, f.file), { sha256: meta.sha256, size: meta.size, signal: ac.signal,
          onProgress: (p) => { st.done = base + p.done; st.bps = p.bps; this.emit('progress', { id, done: st.done, total: totalAll, bps: p.bps, verifying: p.verifying }); } });
        base += meta.size || f.size;
      }
      this.log(`downloaded ${m.name}`);
      const s = this.o.settings();
      if (!s.defaultModel) this.o.saveSettings({ defaultModel: id });
      this.emit('progress', { id, done: totalAll, total: totalAll, finished: true });
      this.emit('models');
    } catch (e) {
      this.log(`download of ${m.name} stopped: ${e.message}`);
      this.emit('progress', { id, error: ac.signal.aborted ? 'cancelled' : e.message });
      if (!ac.signal.aborted) throw e;
    } finally { this.downloads.delete(id); }
  }
  cancelDownload(id) { const d = this.downloads.get(id); if (d) d.abort(); }

  async deleteModel(id) {
    const p = this.modelPaths(id); if (!p) throw new Error(`unknown model ${id}`);
    const running = this.state.status === 'running';
    if (running) await this.stop();
    fs.rmSync(p.dir, { recursive: true, force: true });
    const s = this.o.settings();
    if (s.defaultModel === id) this.o.saveSettings({ defaultModel: this.installed()[0] || null });
    this.log(`deleted ${id}`); this.emit('models');
    if (running && this.installed().length) await this.start();
  }

  // Roles the rest of Teknik asks for (main / coder / fast) mapped to installed models.
  roles() {
    const s = this.o.settings(); const inst = this.installed();
    const pick = (role) => (s.roles && s.roles[role] && inst.includes(s.roles[role]) ? s.roles[role]
      : inst.find((id) => catalog.byId(id).roles.includes(role)) || null);
    const main = inst.includes(s.defaultModel) ? s.defaultModel : inst[0] || null;
    return { main, coder: pick('coder') || main, fast: pick('fast') || main };
  }

  // ---------- llama-swap config ----------
  swapConfig() {
    const { server } = this.binaries();
    const s = this.o.settings();
    const lines = ['# Written by Teknik Core. Change models and tuning in the app, not here.', 'healthCheckTimeout: 600', 'models:'];
    for (const id of this.installed()) {
      const m = catalog.byId(id); const p = catalog.plan(m, this.o.hw, { ctx: s.tuning?.[id]?.ctx });
      const args = catalog.serverArgs(m, p, this.modelPaths(id), s.tuning?.[id] || {});
      lines.push(`  ${q(id)}:`, `    cmd: ${q([q(server), '--host 127.0.0.1 --port ${PORT}', ...args.map((a) => (/^[\w.:/=-]+$/.test(a) ? a : q(a)))].join(' '))}`);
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
