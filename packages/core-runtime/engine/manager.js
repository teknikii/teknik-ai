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
const { ModelStore } = require('../../../packages/hf-models/store');
const hfDownload = require('../../../packages/hf-models/download').download;
// The one model manager (see node/engine/model-manager.js for why it lives there).
const { ModelManager } = require('../../../node/engine/model-manager');

const LOG_MAX = 2000;
const exe = (n) => (process.platform === 'win32' ? `${n}.exe` : n);
// Android runs programs only from the app's native library folder, where every file is named lib<name>.so
// (desktop/scripts/android-core.mjs puts llama-server and llama-swap there as libllama-server.so, libllama-swap.so).
const binName = (n, platform = process.platform) => (platform === 'android' ? `lib${n}.so` : exe(n));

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

// Unpacks a .tar.gz/.tgz/.zip. Windows: the system bsdtar (zip + drive letters; a Git tar earlier in PATH would
// fail). Elsewhere tar, with bsdtar or unzip for zips when GNU tar cannot read them.
function extract(file, out) {
  if (process.platform === 'win32') return execFileSync(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe'), ['-xf', file, '-C', out], { windowsHide: true });
  if (!/\.zip$/i.test(file)) return execFileSync('tar', ['-xf', file, '-C', out]);
  for (const [cmd, args] of [['tar', ['-xf', file, '-C', out]], ['bsdtar', ['-xf', file, '-C', out]], ['unzip', ['-q', '-o', file, '-d', out]]]) {
    try { return execFileSync(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'] }); } catch { /* next */ }
  }
  throw new Error(`could not unpack ${path.basename(file)} (needs tar, bsdtar or unzip)`);
}

// Lines from llama-server / llama-swap that mean the model did not fit in memory.
const OUT_OF_MEMORY = /out of memory|failed to allocate|cannot allocate|insufficient memory|ErrorOutOfDeviceMemory|cudaMalloc failed|kIOGPUCommandBufferCallbackErrorOutOfMemory|failed to load model|unable to allocate|std::bad_alloc/i;

class Engine extends EventEmitter {
  // opts: {dataDir, hw, settings(), saveSettings(patch), swapPort, binDir?(tests), releases?(tests)}
  constructor(opts) {
    super();
    this.o = opts;
    this.dir = path.join(opts.dataDir, 'engine');
    const modelsDir = opts.settings().modelsDir || path.join(opts.dataDir, 'models');
    this.state = { status: 'stopped', error: null, since: null, running: [] };
    this.logs = [];
    this.child = null;
    this.rel = opts.releases || releases;
    // Models already on this computer (the headless installer's folder, folders added in Settings) are
    // found and reused instead of downloaded again.
    const { knownFolders } = require('../../../packages/hf-models/folders');
    this.store = new ModelStore(modelsDir, { download: opts.download || hfDownload, hw: opts.hw, token: () => opts.settings().hfToken,
      folders: () => knownFolders({ extra: opts.settings().modelFolders || [] }),
      resolve: (repo, file) => (this.rel.hfFile ? this.rel.hfFile(repo, file) : Promise.resolve(null)) });
    // The model manager both front doors use (desktop and headless teknik-core); this class adds running llama-swap.
    this.models = new ModelManager({ store: this.store, hw: opts.hw, modelsDir, settings: { get: () => opts.settings(), patch: (p) => opts.saveSettings(p) } });
    this.models.on('progress', (p) => this.emit('progress', p));
    this.models.on('models', () => this.emit('models'));
    this.models.on('log', (line) => this.log(line));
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
      // A computer with models always has a Main model; on first run the wizard asks instead.
      if (s.mode && !this.store.roles().main && this.installed().length) this.store.assign(this.installed()[0], 'main');
      for (const [id, t] of Object.entries(s.tuning || {})) if (ids.has(id) && t && Object.keys(t).length) { try { this.store.edit(id, { tuning: t }); } catch { /* ignore old values */ } }
    } catch (e) { this.log(`model registry: ${e.message}`); }
  }

  log(line, src = 'teknik') {
    const entry = { t: new Date().toISOString(), src, line: String(line).replace(/\s+$/, '') };
    // A model too big for this computer shows in the model server's output: say so once, plainly (state.problem),
    // so the app can offer "Use a smaller model" instead of repeating raw errors.
    if (src === 'engine' && OUT_OF_MEMORY.test(entry.line) && !(this.state.problem && this.state.problem.kind === 'memory')) {
      this.setState({ problem: { kind: 'memory', at: entry.t, detail: entry.line.slice(0, 300) } });
    }
    this.logs.push(entry); if (this.logs.length > LOG_MAX) this.logs.splice(0, this.logs.length - LOG_MAX);
    this.emit('log', entry);
  }
  // Where new downloads go: the "Models folder" setting, else <data>/models (kept by the model manager).
  get modelsDir() { return this.models.modelsDir; }
  // Running downloads (models and extras), shared with the model manager.
  get downloads() { return this.models.downloads; }

  setState(patch) { Object.assign(this.state, patch); this.emit('state', { ...this.state }); }

  // ---------- engine binaries ----------
  binaries() {
    if (this.o.binDir) {
      // A given folder (Android's native library folder, or a test's): only its own files, never a download.
      const plat = (this.o.hw && this.o.hw.platform) || process.platform;
      const at = (n) => { const f = path.join(this.o.binDir, binName(n, plat)); try { return fs.statSync(f).isFile() ? f : null; } catch { return null; } };
      return { server: at('llama-server') || findFile(this.o.binDir, exe('llama-server')), swap: at('llama-swap') || findFile(this.o.binDir, exe('llama-swap')) };
    }
    return { server: findFile(path.join(this.dir, 'llama.cpp'), exe('llama-server')), swap: findFile(path.join(this.dir, 'llama-swap'), exe('llama-swap')) };
  }
  engineInstalled() { const b = this.binaries(); return !!(b.server && b.swap); }

  async installEngine() {
    const hw = this.o.hw;
    // Programs that come with the app (Android) are never downloaded: a build without them has no model server.
    if (this.o.binDir) throw Object.assign(new Error(`the model server is not part of this build (${hw.platform}/${hw.arch})`), { code: 'ENGINE_NOT_BUNDLED' });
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

  // ---------- models (the one model manager, node/engine/model-manager.js, shared with the headless teknik-core) ----------
  entry(id) { return this.models.entry(id); }
  modelPaths(id) { const e = this.entry(id); if (!e) return null; const p = this.store.paths(e); return { dir: path.join(this.modelsDir, id), model: p.model, mmproj: p.mmproj }; }
  isInstalled(id) { return this.models.isInstalled(id); }
  installed() { return this.models.installed(); }
  storeList() { return this.models.list(); }

  downloadEntry(id, name, opts = {}) { return this.models.downloadEntry(id, name, opts); }

  // A recommended (curated) model.
  async downloadModel(id, opts = {}) {
    if (!catalog.byId(id)) { if (this.entry(id)) return this.downloadEntry(id, this.entry(id).name, opts); throw new Error(`unknown model ${id}`); }
    const e = await this.models.register({ curated: id });
    return this.downloadEntry(e.id, e.name, opts);
  }

  // Any GGUF repo on Hugging Face: {repo, quant|file, role?, vision?}. Returns the new model id; downloads in the background.
  // `ref` may be any Hugging Face link or owner/repo[:file.gguf|:QUANT] (see hf-models parseRef).
  async addFromHf({ repo, quant, file, role, vision, ref, wait = false }) {
    const { id, job: download } = await this.models.add({ repo, quant, file, role, vision, ref }, { autoMain: !role });
    const job = download.then(() => { if (role) return this.setRole(id, role); });
    if (wait) { await job; return id; }
    job.catch(() => {});
    return id;
  }

  cancelDownload(id) { this.models.cancelDownload(id); }

  async deleteModel(id, { force = true } = {}) {
    if (!this.entry(id)) throw new Error(`unknown model ${id}`);
    const running = this.state.status === 'running';
    if (running) await this.stop();
    let r; let startError = null;
    try { r = this.store.remove(id, { force }); } finally {
      if (!this.store.roles().main && this.installed().length) this.store.assign(this.installed()[0], 'main');
      this.log(`deleted ${id}`); this.emit('models');
      // The model is gone either way: a model server that does not start again is its own problem (shown with the
      // engine's state), not a failed Remove.
      if (running && this.installed().length) {
        try { await this.start(); } catch (e) { startError = e.message; this.log(`could not start again after deleting ${id}: ${e.message}`); }
      }
    }
    return startError ? { ...(r || {}), startError } : r;
  }

  async setRole(id, role) { this.store.assign(id, role); if (this.state.problem) this.setState({ problem: null }); this.emit('models'); if (this.state.status === 'running') await this.restart(); return this.store.roles(); }
  async editModel(id, patch) { const e = this.store.edit(id, patch); this.emit('models'); if (this.state.status === 'running') await this.restart(); return e; }

  // Roles the rest of Teknik asks for (main / coder / fast) mapped to installed models.
  roles() { return this.models.roles(); }

  // ---------- models folder + models already on this computer ----------
  folders() { return this.models.folders(); }
  addFolder(dir) { return this.models.addFolder(dir); }
  removeFolder(dir) { return this.models.removeFolder(dir); }
  // New downloads go to `dir`. Nothing is copied: models already downloaded stay where they are and keep working.
  setModelsDir(dir) { return this.models.setModelsDir(dir); }
  rescan() { return this.models.rescan(); }
  foundOnDisk(entryOrChoice) { return this.models.foundOnDisk(entryOrChoice); }

  // ---------- extras: voice (whisper.cpp + Kokoro) and images (stable-diffusion.cpp) ----------
  // Per-OS release builds (packages/hf-models/extras.js); a platform without a build shows the reason and the
  // rest still installs. A whisper-server already on this computer (Homebrew on macOS) is used when there is
  // no release build.
  extraBins() {
    const find = (sub, name) => findFile(path.join(this.dir, sub), exe(name));
    const tts = path.join(this.dir, 'tts', 'teknik-tts.js');
    return { whisper: find('whisper', 'whisper-server') || this.systemWhisper(), sd: find('sd', 'sd-server'), tts: fs.existsSync(tts) && fs.existsSync(path.join(this.dir, 'tts', 'node_modules', 'kokoro-js')) ? tts : null };
  }
  systemWhisper() {
    if (this.o.systemWhisper !== undefined) return this.o.systemWhisper; // tests
    if (this._sysWhisper !== undefined) return this._sysWhisper;
    const dirs = [...String(process.env.PATH || '').split(path.delimiter), ...(process.platform === 'darwin' ? ['/opt/homebrew/bin', '/usr/local/bin'] : [])];
    this._sysWhisper = dirs.filter(Boolean).map((d) => path.join(d, exe('whisper-server'))).find((f) => { try { return fs.statSync(f).isFile(); } catch { return false; } }) || null;
    return this._sysWhisper;
  }
  extrasBackend() { return this.o.settings().engine.backend || this.o.hw.backend; }
  extrasAvailability() {
    const ex = require('../../../packages/hf-models/extras');
    const own = findFile(path.join(this.dir, 'whisper'), exe('whisper-server'));
    return ex.availability(this.o.hw.platform, this.o.hw.arch, this.extrasBackend(), { systemWhisper: own ? null : this.systemWhisper() });
  }
  extrasState() {
    const ex = require('../../../packages/hf-models/extras');
    const b = this.extraBins(); const s = this.o.settings().extras || {};
    const inst = ex.installed(this.store.folders(), { whisper: b.whisper, tts: b.tts });
    // voice: speech to text (whisper.cpp); speech: spoken replies (Kokoro). Older settings had one switch for both.
    return { voice: !!s.voice, speech: s.speech === undefined ? !!s.voice : !!s.speech, images: !!s.images, imageModel: s.imageModel || inst.imageModel || 'zimage', installed: inst, bins: { whisper: !!b.whisper, sd: !!b.sd, tts: !!b.tts },
      available: this.extrasAvailability(), skipped: this.extrasSkipped || [],
      sizes: { voice: ex.VOICE.size, listen: ex.VOICE.size - ex.VOICE.extraBytes, speech: ex.VOICE.extraBytes, zimage: ex.IMAGE_MODELS.zimage.size, chroma: ex.IMAGE_MODELS.chroma.size },
      missing: ex.missingBytes({ voice: true, images: false }, this.store.folders()), downloading: [...this.downloads.keys()].filter((k) => k.startsWith('extra:')) };
  }
  // choice: {voice, speech, images, imageModel}: voice is speech to text, speech is spoken replies (Kokoro); without
  // `speech` (the installer picker, older pages) voice means both. Downloads only what is chosen and missing (files
  // already on disk are used where they are).
  // A part this computer cannot run (no build for it) or that fails to install is skipped with its reason in
  // `skipped`; the other parts still install.
  async installExtras(choice) {
    const ex = require('../../../packages/hf-models/extras');
    const want = { voice: !!choice.voice, speech: choice.speech === undefined ? !!choice.voice : !!choice.speech, images: !!choice.images, imageModel: choice.imageModel === 'chroma' ? 'chroma' : 'zimage' };
    this.o.saveSettings({ extras: want });
    const hw = this.o.hw; const tmp = path.join(this.dir, 'downloads');
    const av = this.extrasAvailability(); const skipped = []; this.extrasSkipped = skipped;
    const skip = (part, reason) => { skipped.push({ part, reason }); this.log(`${part}: ${reason}`); };
    const getBin = async (what, sub, repo, re, binName) => {
      const a = await this.rel.ghAsset(repo, re);
      const file = path.join(tmp, a.name);
      await download(a.url, file, { sha256: a.sha256, size: a.size, onProgress: (p) => this.emit('progress', { id: `extra:${what}`, ...p }) });
      const out = path.join(this.dir, sub); const staging = `${out}.new`;
      fs.rmSync(staging, { recursive: true, force: true }); fs.mkdirSync(staging, { recursive: true });
      try {
        extract(file, staging);
        const bin = findFile(staging, exe(binName));
        if (!bin) throw new Error(`${binName} is not in ${a.name}`);
        if (process.platform !== 'win32') fs.chmodSync(bin, 0o755);
        fs.rmSync(out, { recursive: true, force: true }); fs.renameSync(staging, out);
      } catch (e) { fs.rmSync(staging, { recursive: true, force: true }); throw e; } finally { fs.rmSync(file, { force: true }); }
      this.log(`installed ${what} ${a.tag || ''}`.trim());
    };
    const b = this.extraBins();
    if (want.voice && !b.whisper) {
      if (!av.whisper.ok) skip('Speech to text', av.whisper.reason);
      else await getBin('voice server', 'whisper', 'ggml-org/whisper.cpp', ex.whisperAssetRe(hw.platform, hw.arch), 'whisper-server').catch((e) => skip('Speech to text', e.message));
    }
    if (want.images && !b.sd) {
      if (!av.images.ok) skip('Images', av.images.reason);
      else await getBin('image server', 'sd', 'leejet/stable-diffusion.cpp', ex.sdAssetRe(hw.platform, hw.arch, this.extrasBackend()), 'sd-server').catch((e) => skip('Images', e.message));
    }
    if (want.speech && !b.tts) {
      if (!av.tts.ok) skip('Spoken replies', av.tts.reason);
      else await this.installTts().catch((e) => skip('Spoken replies', `Kokoro was not installed: ${e.message}`));
    }
    // Model files only for parts that can run here.
    const bins = this.extraBins();
    const files = { voice: want.voice && !!(bins.whisper), images: want.images && !!bins.sd, imageModel: want.imageModel };
    for (const f of ex.plan(files, this.store.folders()).filter((x) => !x.have)) {
      const id = `extra:${path.basename(f.dest)}`; const dest = path.join(this.modelsDir, f.dest);
      const meta = await this.rel.hfFile(f.repo, f.path).catch(() => null);
      const st = { done: 0, total: f.size, bps: 0, abort: () => {} }; this.downloads.set(id, st);
      try { await download(meta ? meta.url : `https://huggingface.co/${f.repo}/resolve/main/${f.path}?download=true`, dest, { sha256: meta && meta.sha256, size: meta ? meta.size : undefined, token: this.o.settings().hfToken, onProgress: (p) => { st.done = p.done; this.emit('progress', { id, ...p }); } }); }
      finally { this.downloads.delete(id); }
      this.log(`downloaded ${f.dest}`);
    }
    this.emit('models');
    if (this.state.status === 'running') await this.restart();
    return this.extrasState();
  }
  // Kokoro (text to speech) runs in this app's own Node with kokoro-js on ONNX Runtime, which has builds for
  // Windows, macOS and Linux on x64 and ARM. It is installed with npm: the npm next to Node when there is one
  // (development), else npm itself is downloaded once from the npm registry and checked against a pinned sha512.
  async installTts() {
    const src = [path.join(__dirname, '..', '..', '..', 'computer'), path.join(__dirname, '..', '..', 'computer')].find((d) => fs.existsSync(path.join(d, 'teknik-tts.js')));
    if (!src) throw new Error('teknik-tts.js is missing in this build');
    const npmCli = await this.ensureNpm();
    const out = path.join(this.dir, 'tts'); fs.mkdirSync(out, { recursive: true });
    fs.copyFileSync(path.join(src, 'teknik-tts.js'), path.join(out, 'teknik-tts.js'));
    fs.copyFileSync(path.join(src, 'tts-package.json'), path.join(out, 'package.json'));
    this.log('installing Kokoro for spoken replies (npm)');
    execFileSync(process.execPath, [npmCli, 'install', '--omit=dev', '--no-audit', '--no-fund', '--loglevel=error'], { cwd: out, windowsHide: true, timeout: 900000, stdio: ['ignore', 'pipe', 'pipe'] });
    if (!fs.existsSync(path.join(out, 'node_modules', 'kokoro-js'))) throw new Error('npm finished but kokoro-js is missing');
    this.log('installed Kokoro');
  }
  async ensureNpm() {
    const bin = path.dirname(process.execPath);
    const local = [path.join(bin, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'), path.join(bin, 'node_modules', 'npm', 'bin', 'npm-cli.js'), path.join(this.dir, 'npm', 'package', 'bin', 'npm-cli.js')];
    if (!this.o.noSystemNpm) { const f = local.slice(0, 2).find((x) => fs.existsSync(x)); if (f) return f; }
    if (fs.existsSync(local[2])) return local[2];
    const n = this.rel.NPM || releases.NPM;
    const file = path.join(this.dir, 'downloads', `npm-${n.version}.tgz`);
    await download(n.url, file, { onProgress: (p) => this.emit('progress', { id: 'extra:npm', ...p }) });
    const got = `sha512-${require('crypto').createHash('sha512').update(fs.readFileSync(file)).digest('base64')}`;
    if (got !== n.integrity) { fs.rmSync(file, { force: true }); throw new Error(`npm ${n.version} did not match its checksum; deleted, try again`); }
    const out = path.join(this.dir, 'npm'); fs.rmSync(out, { recursive: true, force: true }); fs.mkdirSync(out, { recursive: true });
    try { extract(file, out); } finally { fs.rmSync(file, { force: true }); }
    if (!fs.existsSync(local[2])) throw new Error('npm-cli.js is not in the npm package');
    this.log(`downloaded npm ${n.version} (checked)`);
    return local[2];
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
    const ex = require('../../../packages/hf-models/extras');
    const want = this.o.settings().extras || {};
    if (want.voice || want.images) {
      const inst = ex.installed(this.store.folders());
      const e = ex.swapEntries(want, { ...this.extraBins(), node: process.execPath, models: this.modelsDir, threads: Math.max(1, Math.floor(require('os').cpus().length / 2)) }, inst.files);
      if (e.yaml) lines.push(e.yaml);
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
    this.setState({ status: 'starting', error: null, problem: null });
    this.log(`starting llama-swap on 127.0.0.1:${this.o.swapPort}`);
    const child = spawn(swap, ['-config', cfgFile, '-listen', `127.0.0.1:${this.o.swapPort}`], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    this.child = child;
    const pipe = (stream, src) => { let buf = ''; stream.on('data', (c) => { buf += c; let i; while ((i = buf.indexOf('\n')) >= 0) { this.log(buf.slice(0, i), src); buf = buf.slice(i + 1); } }); };
    pipe(child.stdout, 'engine'); pipe(child.stderr, 'engine');
    child.on('exit', (code, sig) => {
      if (this.child !== child) return;
      this.child = null; this.stopMeasuring();
      const wanted = this.stopping; this.stopping = false;
      // Killed by the system (SIGKILL, exit 137) usually means it ran out of memory.
      const killed = !wanted && (sig === 'SIGKILL' || code === 137);
      this.setState({ status: wanted ? 'stopped' : 'error', error: wanted ? null : `engine stopped unexpectedly (${sig || code})`, running: [],
        ...(killed && !this.state.problem ? { problem: { kind: 'memory', at: new Date().toISOString(), detail: `stopped by the system (${sig || code})` } } : {}) });
      this.log(wanted ? 'engine stopped' : `engine exited (${sig || code})`);
    });
    // Healthy when llama-swap answers.
    const t0 = Date.now();
    while (Date.now() - t0 < 20000) {
      if (!this.child) throw new Error(this.state.error || 'engine failed to start');
      if (await this.ping()) { this.setState({ status: 'running', since: new Date().toISOString() }); this.startMeasuring(); return; }
      await new Promise((r) => setTimeout(r, 300));
    }
    await this.stop(); throw new Error('engine did not answer in 20 s');
  }

  stop() {
    this.stopMeasuring();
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
  // ---------- measured GPU memory per model ----------
  // While the model server runs, every 20 s: for each loaded model, the GPU memory its llama-server really uses
  // (packages/hf-models/gpumem.js), saved in the model store so the fit and context numbers use it next time.
  startMeasuring() {
    this.stopMeasuring();
    if (!this.o.hw.gpu || this.o.hw.backend === 'cpu') return;
    this.measureTimer = setInterval(() => { this.measureLoaded().catch(() => {}); }, this.o.measureEvery || 20000);
    this.measureTimer.unref();
  }
  stopMeasuring() { if (this.measureTimer) clearInterval(this.measureTimer); this.measureTimer = null; }
  async measureLoaded() {
    if (this.state.status !== 'running' || !this.child || !this.o.hw.gpu || this.o.hw.backend === 'cpu') return {};
    const ids = (await this.refreshRunning()).filter((r) => r.state === 'ready' && this.entry(r.model)).map((r) => r.model);
    if (!ids.length) return {};
    const gm = this.o.gpumem || require('../../../packages/hf-models/gpumem');
    const models = ids.map((id) => { try { return { id, file: this.store.paths(this.store.get(id)).model }; } catch { return null; } }).filter(Boolean);
    const got = await gm.measureModels({ models, rootPid: this.child.pid, hw: this.o.hw });
    const saved = {};
    for (const [id, m] of Object.entries(got)) { const r = this.store.setMeasured(id, m, this.o.hw); if (r) { saved[id] = r; this.log(`${id} uses ${(r.bytes / 1024 ** 3).toFixed(1)} GB of GPU memory (measured, ${r.method})`); } }
    if (Object.keys(saved).length) this.emit('models');
    return saved;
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

module.exports = { OUT_OF_MEMORY, Engine, findFile, extract, binName };
