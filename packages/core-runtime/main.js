#!/usr/bin/env node
'use strict';
// Teknik Core desktop runtime. Started by the Tauri shell as a Node sidecar (or by hand for development):
//   node packages/core-runtime/main.js --data <user data dir> [--resources <folder with core/ app/ node/ ...>]
// On Android (desktop/mobile/android/CoreService.kt, docs/contracts.md section 47) it runs inside the app's :core
// process with:
//   --bin <folder>          the model server programs come with the app (lib*.so in the native library folder):
//                           used from there, never downloaded
//   --ready-file <file>     the ready event ({control, token, data, core}) is also written to this file (there is no
//                           shell reading stdout); removed again on shutdown
//   --no-stdin              no shell on stdin: its end does not mean "quit" (POST /quit on the control API does)
// It runs:
//   - the engine (llama.cpp + llama-swap) and the local AI endpoint
//   - in "local" mode: Teknik Core itself (embedded PGlite database), with this computer's model runtime linked to it
//   - in "attach" mode: this computer joins another Teknik Core on a server (paired by code) and runs its models
//   - a control API for the dashboard and tray (127.0.0.1, per-run token)
// Shell protocol: JSON lines. stdout: {"event":"ready",...} {"event":"status","text":...} {"event":"open","url":...}
//                 stdin:  {"cmd":"start"|"stop"|"restart"|"open"|"quit"}
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');

function arg(name, def) { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : def; }
const RES = path.resolve(arg('resources', path.join(__dirname, '..', '..')));
const DATA = path.resolve(arg('data', process.env.TEKNIK_CORE_DATA || path.join(os.homedir(), '.teknik-core')));
const BIN = arg('bin', null) ? path.resolve(arg('bin')) : undefined;
const READY_FILE = arg('ready-file', null) ? path.resolve(arg('ready-file')) : null;
const NO_STDIN = process.argv.includes('--no-stdin');

const hardware = require('./engine/hardware');
const catalog = require('./engine/catalog');
const { Engine } = require('./engine/manager');
const { createSettings } = require('./settings');
const { createProxy } = require('./proxy');
const { createControl } = require('./control');

// Bytes in a folder (for "Start over": what it frees).
function dirSize(d) {
  let n = 0;
  try { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) n += dirSize(p); else if (e.isFile()) { try { n += fs.statSync(p).size; } catch { /* gone */ } } } } catch { /* unreadable */ }
  return n;
}

const emit = (obj) => { try { process.stdout.write(`${JSON.stringify(obj)}\n`); } catch { /* shell gone */ } };

class App extends EventEmitter {
  constructor(opts = {}) {
    super();
    this.o = opts;
    this.data = opts.data || DATA;
    this.res = opts.resources || RES;
    this.settings = createSettings(this.data);
    this.hw = opts.hw || hardware.detect();
    this.stats = { lastTps: null, lastPromptTps: null, tokensOut: 0, requests: 0, lastAt: null };
    this.engine = new Engine({ dataDir: this.data, hw: this.hw, settings: () => this.settings.get(), saveSettings: (p) => this.settings.patch(p),
      swapPort: opts.swapPort || this.settings.get().swapPort, binDir: opts.binDir !== undefined ? opts.binDir : BIN, releases: opts.releases });
    this.proxy = createProxy({ engine: this.engine, settings: () => this.settings.get(), stats: this.stats });
    this.workspace = opts.workspace || path.join(os.homedir(), 'TeknikWork');
    // GPU numbers that need a slow probe (Windows, macOS) are refreshed in the background.
    this.gpuSampler = opts.gpuSampler || hardware.createLiveSampler(this.hw);
    this.core = null; this.node = null; this.coreUrl = null;
    this.engine.on('state', (st) => {
      this.pushStatus();
      // Tell the Core right away which models this computer now serves (instead of the 30 s refresh).
      if (this.node && (st.status === 'running' || st.status === 'stopped')) this.node.refreshModels().catch(() => {});
    });
    this.engine.on('models', () => { if (this.node) this.node.refreshModels().catch(() => {}); });
  }

  log(m) { this.engine.log(m); }

  // This computer's name in Teknik Core: the name picked in setup, else the hostname, in the form every route accepts
  // (1 to 80 letters, numbers, . _ @ -). Never "<host> (this computer)": the app shows "this computer" itself.
  computerName(name) {
    const { safeComputerName } = require(path.join(this.res, 'core', 'computer-name.js'));
    // TEKNIK_DEVICE_NAME: the phone's model name from Android (its hostname is only "localhost").
    const host = process.env.TEKNIK_DEVICE_NAME || os.hostname();
    return safeComputerName(name !== undefined ? name : this.settings.get().attach.name || host, safeComputerName(host));
  }

  async init() {
    this.gpuSampler.start();
    this.internalPort = await this.proxy.listenInternal();
    this.endpoint = await this.proxy.applyPublic().catch((e) => { this.log(`local AI endpoint not started: ${e.message}`); return null; });
    const s = this.settings.get();
    if (s.mode === 'local') await this.startLocalCore();
    if (s.mode === 'attach' && s.attach.token) this.startNodeLink(s.attach.core, s.attach.token);
    if (s.mode && s.engine.autoStart && this.engine.installed().length) this.engine.start().catch((e) => this.log(`engine: ${e.message}`));
  }

  // ---------- local Core ----------
  // One start at a time; shutdown waits for a start in progress (else a Core that finished starting after the app
  // shut down kept listening with nobody to stop it).
  startLocalCore() {
    if (this.core) return Promise.resolve();
    if (!this.coreStarting) this.coreStarting = this.startLocalCoreNow().finally(() => { this.coreStarting = null; });
    return this.coreStarting;
  }

  async startLocalCoreNow() {
    const s = this.settings.get();
    const host = s.core.lan ? '0.0.0.0' : '127.0.0.1';
    const lanIp = lanIPv4();
    Object.assign(process.env, {
      TEKNIK_DB: 'pglite', TEKNIK_PGLITE_DIR: path.join(this.data, 'db'), TEKNIK_FILES_DIR: path.join(this.data, 'files'),
      TEKNIK_ENV_FILE: path.join(this.data, 'core.env'), TEKNIK_HOST: host, TEKNIK_PORT: String(s.core.port),
      TEKNIK_PUBLIC_URL: s.core.lan && lanIp ? `http://${lanIp.address}:${s.core.port}` : `http://127.0.0.1:${s.core.port}`,
      TEKNIK_DESKTOP_SECRET: this.desktopSecret || (this.desktopSecret = crypto.randomBytes(32).toString('base64url')),
      // Phone link (contracts section 46): this computer's name in the QR code, and its own network listener so a
      // phone on the same Wi-Fi reaches it without a relay. Set TEKNIK_LINK_LAN=0 before starting to keep it off.
      // A phone keeps it off: other devices link to a computer, not to a phone (they may still turn it on).
      TEKNIK_COMPUTER_NAME: this.computerName(), TEKNIK_LINK_LAN: process.env.TEKNIK_LINK_LAN || (this.hw.phone ? '0' : '1'),
      // A phone serves other devices only after its owner turns it on, on the phone (setLinkOthers; contracts 47.5).
      ...(this.hw.phone ? { TEKNIK_LINK_SERVE: s.linkOthers === true ? '1' : '0' } : {}),
    });
    const C = (m) => require(path.join(this.res, 'core', m));
    const config = C('config.js');
    if (C('secrets.js').ensureSecretKey()) this.log('created the encryption key for this Core');
    C('push.js').ensureVapidKeys();
    const db = C('db.js');
    const applied = await db.migrate();
    if (applied.length) this.log(`database ready (${applied.length} migrations)`);
    const auth = C('auth.js');
    await auth.ensureUser('owner');
    const server = C('server.js').createServer();
    await C('schedules.js').start();
    try { await C('cloud-backup.js').start(); } catch (e) { this.log(`cloud backups: ${e.message}`); }
    try { C('connectors/watchers.js').start(); } catch (e) { this.log(`watchers: ${e.message}`); }
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(config.port, config.host, resolve); });
    this.core = { server, db, auth, C };
    try { await C('phone-link.js').start(server); } catch (e) { this.log(`phone link: ${e.message}`); }
    this.coreUrl = `http://127.0.0.1:${s.core.port}`;
    this.log(`Teknik Core running at ${this.coreUrl}${s.core.lan ? ` (and ${process.env.TEKNIK_PUBLIC_URL} on your network)` : ''}`);
    // This computer is the Core's node: reuse a saved token, or make one.
    let tok = s.localNodeToken;
    const valid = tok && (await db.query('SELECT 1 FROM node_tokens WHERE hash = $1 AND revoked_at IS NULL', [auth.sha256(tok)])).rowCount;
    const name = this.computerName();
    if (!valid) { tok = await auth.createNodeToken(name); this.settings.patch({ localNodeToken: tok }); }
    // Installs from before 0.10.4 named it "<host> (this computer)", which no route accepts; a renamed computer
    // keeps its token. Either way the saved name follows.
    else await db.query('UPDATE node_tokens SET name = $2 WHERE hash = $1 AND name <> $2', [auth.sha256(tok), name]);
    this.startNodeLink(this.coreUrl, tok);
  }

  async stopLocalCore() {
    if (!this.core) return;
    const { server, db, C } = this.core; this.core = null;
    try { C('schedules.js').stop(); } catch { /* ok */ }
    try { C('phone-link.js').stop(); } catch { /* ok */ }
    try { C('cloud-backup.js').stop(); } catch { /* ok */ }
    try { C('connectors/watchers.js').stop(); } catch { /* ok */ }
    try { C('nodes.js').closeAll(); } catch { /* ok */ }
    await new Promise((r) => { server.close(() => r()); server.closeAllConnections?.(); });
    await db.pool.end().catch(() => {});
  }

  // ---------- node link (local Core or a server Core) ----------
  startNodeLink(core, token) {
    if (this.node) this.node.stop();
    const { startNode } = require(path.join(this.res, 'node', 'teknik-engine.js'));
    const s = this.settings.get();
    // local: the Core this computer links to runs here too (the app may label it "this computer"). installed: the model
    // files in this app's store, the one count of "models" everywhere (the model server's ids also hold the roles).
    this.node = startNode({ core: core.replace(/\/$/, ''), token, backend: `http://127.0.0.1:${this.internalPort}`, name: this.computerName(), local: s.mode !== 'attach',
      workspace: this.workspace, tools: true, sandbox: 'auto', mcp: true, browser: s.browser !== false, browserWindow: typeof s.browserWindow === 'boolean' ? s.browserWindow : null, computerUse: s.computerUse === true },
    { onStatus: () => this.pushStatus(), admin: this.adminOps(), folders: () => this.settings.get().sharedFolders || [],
      installed: () => this.engine.store.list(), loaded: () => this.engine.refreshRunning(),
      // The browser and desktop control switches live in settings.json (this engine has no engine.json); Core turning
      // desktop control off lands here too.
      onSwitch: (k, v) => { if (['browserWindow', 'computerUse'].includes(k)) { this.settings.patch({ [k]: k === 'browserWindow' && v === null ? null : v === true }); this.emit('changed'); } } });
  }

  // ---------- desktop control (contracts section 44) ----------
  // Turned on only here: the This computer page through the control API (127.0.0.1, per-run token). Teknik Core can
  // turn it off (browser_admin computer_use_off) but has no way to call these.
  computerUseApi() {
    const cu = this.node && this.node.computerUse;
    if (!cu) throw Object.assign(new Error('Teknik Core is not running on this computer yet'), { status: 409 });
    return cu;
  }
  async computerUse(op, b = {}) {
    const cu = this.computerUseApi();
    switch (op) {
      case 'status': return b.recheck ? cu.recheck() : cu.status();
      case 'on': return cu.turnOn();
      case 'off': return cu.turnOff();
      case 'install': return cu.install();
      case 'pane': return cu.openPane(String(b.pane || ''));
      default: throw Object.assign(new Error('unknown action'), { status: 400 });
    }
  }

  // ---------- shared folders (contracts section 34) ----------
  // The folders the Teknik app may open on this computer, besides the workspace. Kept in settings.json
  // `sharedFolders` (same shape as engine.json `folders`) and edited only here: the This computer window through the
  // control API (127.0.0.1, per-run token). No engine_admin op and nothing else the Core sends can add one.
  sharedFoldersApi() {
    const f = require(path.join(this.res, 'node', 'engine', 'files.js'));
    const read = () => ({ folders: this.settings.get().sharedFolders || [] });
    const write = (p) => this.settings.patch({ sharedFolders: p.folders });
    return { f, read, write };
  }
  sharedFolders() {
    const { f, read } = this.sharedFoldersApi();
    return { workspace: this.workspace, folders: f.foldersList(read) };
  }
  addSharedFolder(b = {}) {
    const { f, read, write } = this.sharedFoldersApi();
    try { f.foldersAdd(read, write, b.path, { label: b.label || null, readOnly: !!b.readOnly }); } catch (e) { throw Object.assign(e, { status: 400 }); }
    this.announceRoots();
    return this.sharedFolders();
  }
  removeSharedFolder(b = {}) {
    const { f, read, write } = this.sharedFoldersApi();
    try { f.foldersRemove(read, write, b.path); } catch (e) { throw Object.assign(e, { status: 400 }); }
    this.announceRoots();
    return this.sharedFolders();
  }
  // Tell the Core the new list now instead of at the next 30 s check.
  announceRoots() { if (this.node && typeof this.node.refreshRoots === 'function') this.node.refreshRoots().catch(() => {}); }

  // The Core's admin pages (models, roles, folders, the model server) act on this app's Engine, never on a
  // headless install's folders or systemd services (see admin-ops.js).
  adminOps() { return this.admin || (this.admin = require('./admin-ops').createAdminOps(this)); }

  // ---------- setup ----------
  async setupLocal() {
    this.settings.patch({ mode: 'local' });
    await this.startLocalCore();
    this.emit('changed');
    return this.snapshot();
  }

  // ---------- first-run model choices (same steps and options as the installer picker) ----------
  // Nothing downloads here: this only describes the choices.
  setupPlan() {
    const setup = require('../../packages/hf-models/setup');
    const st = this.engine.store; st.rescan();
    const hw = this.fitHw();
    const roles = Object.fromEntries(setup.ROLES.map((r) => [r, setup.roleOptions(r, hw, st).map((o) => ({ ...o, choice: undefined }))]));
    // No hard-coded defaults: one Main model that fits easily, shared by Coder and Quick (packages/hf-models/fit.js).
    const picks = setup.initialPicks({ hw, st });
    const ops = require('../../packages/core-ops');
    return { steps: ops.SETUP_STEPS, sources: ops.ROLE_SOURCES, roles, picks, extras: this.engine.extrasState(), folders: this.engine.folders(), modelsDir: this.engine.modelsDir,
      name: this.settings.get().attach.name || process.env.TEKNIK_DEVICE_NAME || os.hostname(), freeDisk: st.freeBytes(), memory: this.memorySummary(hw) };
  }
  // The hardware the fit rule needs: unified memory (Apple Silicon), GPU memory, memory, and what apps leave free now.
  fitHw() {
    const fit = require('../../packages/hf-models/fit');
    const g = this.hw.gpu || null;
    // Measured free memory only on the real computer (a given hw is a test's or a caller's: no live probe).
    const available = this.o.availableBytes !== undefined ? this.o.availableBytes : this.o.hw ? null : fit.availableNow(this.hw.platform);
    return { ...this.hw, unified: !!(g && g.vendor === 'apple'), vramBytes: (g && this.hw.backend !== 'cpu' && g.vendor !== 'apple' && g.vramTotal) || 0, ramBytes: this.hw.ramTotal,
      gpu: g && g.name, availableBytes: available || undefined, reserveBytes: this.settings.get().memoryReserve || undefined, freeDisk: this.engine.store.freeBytes() };
  }
  // What the first-run sheet and Computers and models show above the models: the chip, the memory the AI can use
  // (after the OS and open apps), free disk, and how the runtime loads models (one at a time; voice stays loaded).
  memorySummary(hw = this.fitHw()) {
    const fit = require('../../packages/hf-models/fit');
    const m = fit.memoryOf(hw);
    return { kind: m.kind, phone: !!m.phone, os: this.hw.platform, chip: (this.hw.gpu && this.hw.gpu.name) || null, total: m.total, ram: m.ram, vram: m.vram, reserve: m.reserve, ramReserve: m.ramReserve || null, reserveSetting: this.settings.get().memoryReserve || null, usable: m.usable, comfortable: m.comfortable, spill: m.spill,
      available: m.available, freeDisk: hw.freeDisk, overhead: fit.OVERHEAD, extras: fit.EXTRA_MEMORY, loading: 'one-at-a-time', keepLoadedSetting: false };
  }
  // b: {roles:{main:{kind:'installed'|'curated'|'hf'|'none', id?, repo?, quant?}}, voice?, speech?, images?, imageModel?, modelsDir, name}
  // Called by the wizard's review step ("Download and set up"); starts the downloads in the background. Voice, spoken
  // replies and images download only when asked for here (true); the desktop app offers them after the main model
  // works (POST /extras), so its setup never sends them and nothing extra is fetched.
  async setupApply(b = {}) {
    const e = this.engine;
    if (b.modelsDir && require('path').resolve(b.modelsDir) !== require('path').resolve(e.modelsDir)) e.setModelsDir(b.modelsDir);
    if (b.name) this.settings.patch({ attach: { ...this.settings.get().attach, name: this.computerName(String(b.name).slice(0, 60)) } });
    const jobs = [];
    for (const [role, p] of Object.entries(b.roles || {})) {
      if (!['main', 'coder', 'fast'].includes(role) || !p) continue;
      if (p.kind === 'none') { try { e.store.assign(null, role); } catch { /* fine */ } continue; }
      if (p.kind === 'installed') { e.store.assign(p.id, role); continue; }
      if (p.kind === 'curated') jobs.push(e.downloadModel(p.id, { autoMain: false }).then(() => e.store.assign(p.id, role)));
      else if (p.kind === 'hf') jobs.push(e.addFromHf({ repo: p.repo, quant: p.quant, file: p.file, role, wait: true }));
    }
    if (b.voice === true || b.images === true || b.speech === true) jobs.push(e.installExtras({ voice: !!b.voice, speech: b.speech === undefined ? undefined : !!b.speech, images: !!b.images, imageModel: b.imageModel }));
    this.setupState = { running: true, errors: [] };
    Promise.allSettled(jobs).then((rs) => {
      for (const r of rs) if (r.status === 'rejected') { e.log(`setup: ${r.reason && r.reason.message}`); this.setupState.errors.push(String(r.reason && r.reason.message)); }
      this.setupState.running = false; e.emit('models'); this.emit('changed');
    });
    this.emit('changed');
    return { started: jobs.length };
  }

  // ---------- a smaller model, and starting over ----------
  // "Use a smaller model": the Main model that fits easily (fit.safeDefaults). Roles held by a model that does not fit
  // easily move to it. Downloads it first when needed. -> {id, name, downloading, moved:[roles]}
  async useSmaller() {
    const fit = require('../../packages/hf-models/fit');
    const hw = this.fitHw(); const id = fit.safeDefaults(hw).main;
    if (!id) throw Object.assign(new Error('No recommended model fits this computer easily. Use a provider or another computer.'), { status: 409 });
    const st = this.engine.store; const roles = st.roles();
    const tooBig = (rid) => { const e = rid && this.engine.entry(rid); if (!e) return true; try { return fit.fitFor(st.descOf(e), hw).fit !== 'easy'; } catch { return true; } };
    const moved = ['main', 'coder', 'fast'].filter((r) => r === 'main' ? tooBig(roles.main) || !roles.main : roles[r] && tooBig(roles[r]));
    const name = (catalog.byId(id) || {}).name || id;
    const assign = async () => { for (const r of moved) st.assign(id, r); this.engine.setState({ problem: null }); this.engine.emit('models'); if (this.engine.state.status === 'running' || this.engine.state.status === 'error') await this.engine.restart().catch((e) => this.log(`engine: ${e.message}`)); };
    if (this.engine.isInstalled(id)) { await assign(); return { id, name, downloading: false, moved }; }
    this.engine.downloadModel(id, { autoMain: false }).then(assign).catch((e) => this.log(`smaller model: ${e.message}`));
    return { id, name, downloading: true, moved };
  }

  // What "Start over" deletes: every model Teknik downloaded (with sizes), the add-ons' files, and (only when asked)
  // the conversations and settings. Files of models found in your own folders are never deleted, only forgotten.
  resetPlan() {
    const st = this.engine.store; st.rescan();
    const models = st.list().map((e) => ({ id: e.id, name: e.name, size: e.locations ? 0 : e.size || 0, external: !!e.locations, present: e.present }));
    const own = path.resolve(this.engine.modelsDir);
    const extras = ['whisper', 'image', 'kokoro'].map((d) => path.join(own, d)).filter((d) => fs.existsSync(d)).map((d) => ({ path: d, size: dirSize(d) }));
    const data = ['db', 'files'].map((d) => path.join(this.data, d)).filter((d) => fs.existsSync(d));
    return { models, extras, freed: models.reduce((a, m) => a + m.size, 0) + extras.reduce((a, x) => a + x.size, 0), conversations: { paths: data, size: data.reduce((a, d) => a + dirSize(d), 0) }, dataDir: this.data, modelsDir: own };
  }
  // b: {conversations: bool} (default false: conversations, Crew, memories and settings stay). Stops the AI, cancels
  // downloads, deletes what resetPlan lists and puts this computer back to "not set up", so the first-run sheet can
  // make a new Core. Only Teknik's own folders are touched. -> {removed, freed, conversations, restart}
  async reset(b = {}) {
    const plan = this.resetPlan();
    const wipe = b.conversations === true;
    // Never outside our own data folder: it must be the folder this runtime keeps its settings in.
    if (wipe && !fs.existsSync(path.join(this.data, 'settings.json'))) throw Object.assign(new Error('the data folder does not look like Teknik Core\'s; nothing was deleted'), { status: 409 });
    for (const id of [...this.engine.downloads.keys()]) this.engine.cancelDownload(id);
    if (this.engine.state.status !== 'stopped') await this.engine.stop().catch(() => {});
    const removed = []; let freed = 0;
    for (const m of plan.models) {
      try { const r = this.engine.store.remove(m.id, { force: true }); freed += r.freed || 0; removed.push(m.id); } catch (e) { this.log(`start over: ${m.id}: ${e.message}`); }
    }
    for (const x of plan.extras) { if (x.path.startsWith(plan.modelsDir + path.sep)) { fs.rmSync(x.path, { recursive: true, force: true }); freed += x.size; } }
    // Lending this GPU to another Core ends; this computer's own Core keeps its node link (its Core keeps running).
    if (this.node && (wipe || this.settings.get().mode === 'attach')) { this.node.stop(); this.node = null; }
    let restart = false;
    if (wipe) {
      await this.stopLocalCore().catch(() => {});
      for (const d of plan.conversations.paths) if (d.startsWith(this.data + path.sep)) fs.rmSync(d, { recursive: true, force: true });
      fs.rmSync(path.join(this.data, 'core.env'), { force: true });
      // Settings back to new, keeping the ports (other apps may point at them).
      const cur = this.settings.get(); const d = require('./settings').defaults();
      this.settings.patch({ ...d, core: { ...d.core, port: cur.core.port }, endpoint: { ...d.endpoint, port: cur.endpoint.port }, swapPort: cur.swapPort });
      restart = true; // the embedded database cannot reopen in this process: Teknik restarts the runtime
    } else {
      this.settings.patch({ mode: null, defaultModel: null, roles: {}, tuning: {}, extras: {}, autostartAsked: false });
    }
    this.engine.setState({ status: 'stopped', error: null, problem: null, running: [] });
    this.engine.emit('models'); this.emit('changed');
    this.log(`start over: removed ${removed.length} models${wipe ? ', conversations and settings' : ''}`);
    return { removed, freed, conversations: wipe, restart };
  }

  async setupAttach({ core, code, name }) {
    let url;
    try { url = new URL(/^https?:\/\//.test(core || '') ? core : `https://${core}`); } catch { throw Object.assign(new Error('that server address is not valid'), { status: 400 }); }
    const base = url.origin;
    const r = await fetch(`${base}/api/nodes/pair`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, name: this.computerName(name || undefined) }), signal: AbortSignal.timeout(15000) })
      .catch((e) => { throw Object.assign(new Error(`could not reach ${base}: ${e.message}`), { status: 502 }); });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(j.error ? j.error.message : `pairing failed (HTTP ${r.status})`), { status: r.status === 401 ? 400 : r.status });
    await this.stopLocalCore();
    this.settings.patch({ mode: 'attach', attach: { core: base, token: j.token, name: j.name } });
    this.startNodeLink(base, j.token);
    this.emit('changed');
    return this.snapshot();
  }

  async disconnect() {
    if (this.node) { this.node.stop(); this.node = null; }
    this.settings.patch({ mode: null, attach: { ...this.settings.get().attach, token: null } });
    this.emit('changed');
    return this.snapshot();
  }

  async setPassword(pw) {
    if (!this.core) throw Object.assign(new Error('only for a Core running on this computer'), { status: 400 });
    if (!pw || String(pw).length < 10) throw Object.assign(new Error('use at least 10 characters'), { status: 400 });
    await this.core.auth.setPassword('owner', String(pw));
    return { ok: true };
  }

  async updateSettings(b) {
    const s = this.settings.get();
    const next = {};
    if (b.endpoint) next.endpoint = { ...s.endpoint, ...pick(b.endpoint, ['enabled', 'lan', 'requireKey', 'port']) };
    if (b.endpoint && b.endpoint.newKey) next.endpoint.key = `tke_${crypto.randomBytes(18).toString('base64url')}`;
    if (b.engine) next.engine = { ...s.engine, ...pick(b.engine, ['autoStart', 'backend']) };
    if (b.core) next.core = { ...s.core, ...pick(b.core, ['lan', 'port']) };
    if (b.core && b.core.publicUrl !== undefined) {
      const u = require(path.join(this.res, 'node', 'engine', 'remote.js')).cleanUrl(b.core.publicUrl);
      if (b.core.publicUrl && !u) throw Object.assign(new Error('That is not a web address (it starts with http:// or https://).'), { status: 400 });
      next.core.publicUrl = u || null;
    }
    if (b.updates && typeof b.updates === 'object') next.updates = { ...(s.updates || {}), ...(typeof b.updates.auto === 'boolean' ? { auto: b.updates.auto } : {}) };
    if (b.tuning && typeof b.tuning === 'object') next.tuning = { ...s.tuning, ...b.tuning };
    if (b.roles && typeof b.roles === 'object') next.roles = { ...s.roles, ...b.roles };
    if (b.autostartAsked !== undefined) next.autostartAsked = !!b.autostartAsked;
    // Advanced: memory kept free for the OS and apps (bytes, or null for the default). fit.reserveOf clamps it to at
    // least max(2 GB, 10 percent).
    if (b.memoryReserve !== undefined) { const v = Number(b.memoryReserve); next.memoryReserve = b.memoryReserve === null || !(v > 0) ? null : Math.round(v); }
    this.settings.patch(next);
    if (next.endpoint) this.endpoint = await this.proxy.applyPublic().catch((e) => { this.log(`local AI endpoint: ${e.message}`); return null; });
    if ((next.tuning || next.roles || (next.engine && 'backend' in b.engine)) && this.engine.state.status === 'running') await this.engine.restart();
    return this.snapshot();
  }

  async openUrl() {
    const s = this.settings.get();
    if (s.mode === 'attach') return s.attach.core;
    if (!this.core) return null;
    return `${this.coreUrl}/api/auth/desktop?t=${encodeURIComponent(this.core.C('api/desktop.js').makeToken(this.desktopSecret))}`;
  }

  // ---------- status ----------
  snapshot() {
    const s = this.settings.get();
    const roles = this.engine.roles();
    const live = hardware.merged(hardware.live(hardware.realSys, this.hw), this.gpuSampler.get());
    const ep = this.endpoint;
    const lanIp = lanIPv4();
    return {
      setup: this.setupState || null,
      // The repo's (or the Core pack's teknik/) package.json: the same version as the app (version lock).
      version: require(path.join(__dirname, '..', '..', 'package.json')).version,
      mode: s.mode, hardware: this.hw, live, engine: { ...this.engine.state, installed: this.engine.engineInstalled() },
      models: { installed: this.engine.installed(), default: roles.main, roles, recommended: catalog.recommend(this.fitHw()) },
      speed: { ...this.stats },
      core: s.mode === 'local' ? { url: this.coreUrl, running: !!this.core, lan: s.core.lan, lanUrl: s.core.lan && lanIp ? `http://${lanIp.address}:${s.core.port}` : null } : null,
      attach: s.mode === 'attach' ? { core: s.attach.core, name: s.attach.name } : null,
      node: this.node ? this.node.status() : null,
      endpoint: { enabled: s.endpoint.enabled, lan: s.endpoint.lan, requireKey: s.endpoint.requireKey, key: s.endpoint.key,
        url: ep ? `http://127.0.0.1:${ep.port}/v1` : null, lanUrl: ep && ep.host === '0.0.0.0' && lanIp ? `http://${lanIp.address}:${ep.port}/v1` : null },
      settings: { autoStart: s.engine.autoStart, backend: s.engine.backend, tuning: s.tuning, ports: { core: s.core.port, endpoint: s.endpoint.port }, autostartAsked: s.autostartAsked, publicUrl: s.core.publicUrl || null, updates: { auto: !s.updates || s.updates.auto !== false } },
    };
  }

  statusText() {
    const st = this.engine.state.status;
    const main = this.engine.roles().main;
    // The Main model may not be in the curated catalog (Hugging Face pick, adopted file): fall back to its id.
    const name = main ? ((catalog.byId(main) || {}).name || main) : 'no model';
    if (st === 'running') return `Running: ${name}${this.stats.lastTps ? `, ${this.stats.lastTps} tok/s` : ''}`;
    if (st === 'starting') return `Starting ${name}...`;
    if (st === 'error') return 'AI stopped with an error';
    return 'AI is stopped';
  }
  pushStatus() {
    // A status line must never take the runtime down (it once crash-looped on an unknown model id).
    let text = 'Teknik Core';
    try { text = this.statusText(); } catch (e) { this.log(`status: ${e.message}`); }
    emit({ event: 'status', text, state: this.engine.state.status });
  }

  // ---------- shared dashboard ops (same actions as `teknik-core`, see packages/core-ops) ----------
  // The Core this app talks to for memory and chat settings: the local one (with a key minted here), or the
  // one it joined (with the API key the owner saves in Settings).
  async coreApi() {
    const { coreClient } = require('../../packages/core-ops/client');
    const s = this.settings.get();
    if (s.mode === 'local' && this.core) {
      let key = s.localApiKey;
      const ok = key && (await this.core.db.query('SELECT 1 FROM api_keys WHERE hash = $1 AND revoked_at IS NULL', [this.core.auth.sha256(key)]).catch(() => ({ rowCount: 0 }))).rowCount;
      if (!ok) { key = await this.core.auth.createApiKey('owner', 'Teknik Core app (this computer)'); this.settings.patch({ localApiKey: key }); }
      return coreClient({ url: this.coreUrl, key });
    }
    if (s.mode === 'attach') return coreClient({ url: s.attach.core, key: s.attach.apiKey });
    return coreClient({ url: null, key: null });
  }
  contextList() {
    const st = this.engine.store; const hw = { ...this.hw, vramBytes: (this.hw.gpu && this.hw.gpu.vramTotal) || 0, ramBytes: this.hw.ramTotal };
    return { models: st.list().filter((e) => e.present).map((e) => ({ ...st.contextOf(e, hw), roles: e.roles })), vram: hw.vramBytes, kvTypes: ['f16', 'q8_0', 'q4_0'], flashAttn: ['auto', 'on', 'off'] };
  }
  // Change ctx / KV cache / flash attention; if the model server does not come back, the old values return.
  async contextSet(b) {
    const st = this.engine.store; const before = { ...st.get(String(b.id)).tuning };
    const tuning = {}; if (b.ctx !== undefined) tuning.ctx = Number(b.ctx); if (b.kvCache !== undefined) tuning.kvCache = b.kvCache; if (b.flashAttn !== undefined) tuning.flashAttn = b.flashAttn;
    try { await this.engine.editModel(String(b.id), { tuning }); }
    catch (e) {
      st.edit(String(b.id), { tuning: { ctx: before.ctx, kvCache: before.kvCache || null, flashAttn: before.flashAttn || 'auto' } });
      if (this.engine.state.status !== 'running' && this.engine.installed().length) await this.engine.start().catch(() => {});
      throw Object.assign(new Error(`the model server did not start with that, so the old values are back: ${e.message}`), { status: 409 });
    }
    return this.contextList();
  }
  health() {
    const e = this.engine; const s = this.settings.get(); const free = e.store.freeBytes();
    const roles = e.store.roles();
    const checks = [
      { id: 'gpu', title: 'Graphics card', ok: !!this.hw.gpu, detail: this.hw.gpu ? `${this.hw.gpu.name}, ${(this.hw.gpu.vramTotal / 1e9).toFixed(1)} GB` : 'No GPU found: models run on the CPU, slowly' },
      { id: 'runtime', title: 'Model runtime', ok: e.engineInstalled(), detail: e.engineInstalled() ? 'llama.cpp and llama-swap installed' : 'Downloads on first start' },
      { id: 'models', title: 'Models', ok: e.installed().length > 0, detail: `${e.installed().length} installed` },
      { id: 'main', title: 'Main model', ok: !!roles.main && e.isInstalled(roles.main), detail: roles.main || 'No Main model: pick one under Models' },
      { id: 'server', title: 'Model server', ok: e.state.status === 'running', detail: e.state.status + (e.state.error ? `: ${e.state.error}` : '') },
      { id: 'disk', title: 'Free disk', ok: free === null || free > 5e9, detail: free === null ? 'unknown' : `${(free / 1e9).toFixed(1)} GB free in ${e.modelsDir}` },
      { id: 'core', title: s.mode === 'attach' ? 'Link to your Core' : 'Teknik Core', ok: s.mode === 'attach' ? !!(this.node && this.node.connected) : !!this.core, detail: s.mode === 'attach' ? s.attach.core : this.coreUrl || 'not running' },
    ];
    return { ok: checks.every((c) => c.ok), checks };
  }
  connection() {
    const s = this.settings.get();
    return { mode: s.mode, core: s.mode === 'attach' ? s.attach.core : this.coreUrl || null, name: s.attach.name, connected: s.mode === 'attach' ? !!(this.node && this.node.connected) : !!this.core, apiKey: s.mode === 'local' ? true : !!s.attach.apiKey };
  }
  // Reach this Core from a phone away from home: the user's own address (VPN, tunnel or reverse proxy), Tailscale
  // when it is on this computer, or pairing with a Teknik Core on a server. Same-network address when "Allow devices
  // on my network" is on.
  async remoteAccess() {
    const remote = require(path.join(this.res, 'node', 'engine', 'remote.js'));
    const s = this.settings.get();
    const ts = await (this.o && this.o.tailscale ? this.o.tailscale() : remote.tailscaleStatus());
    if (s.mode === 'attach') {
      return { mode: 'attach', core: s.attach.core, url: s.attach.core, tailscale: ts, ready: !!s.attach.core,
        steps: [`Your phone uses the Teknik Core this computer joined: open ${s.attach.core} in its browser and sign in.`] };
    }
    const lanIp = lanIPv4();
    const p = remote.plan(ts, { port: s.core.port, lan: !!s.core.lan, publicUrl: s.core.publicUrl });
    return { mode: s.mode || null, ...p, lanUrl: s.core.lan && lanIp ? `http://${lanIp.address}:${s.core.port}` : null };
  }
  // Phone link from This computer: Teknik Core on this computer, as its owner (contracts section 46).
  async phoneLink() {
    if (!this.core) throw Object.assign(new Error('Turn on Teknik Core on this computer first: the phone links to it.'), { status: 409 });
    const uid = (await this.core.auth.ensureUser(process.env.TEKNIK_OWNER || 'owner')).id;
    return { mod: this.core.C('phone-link.js'), uid };
  }
  /** A phone: let other devices use this phone's AI (the phone link), off by default. The control API only. */
  async setLinkOthers(on) {
    if (!this.hw.phone) throw Object.assign(new Error('only on a phone: a computer always serves the devices linked to it'), { status: 400 });
    this.settings.patch({ linkOthers: on === true });
    let link = { serving: on === true, network: { on: false, port: null } };
    if (this.core) link = await this.core.C('phone-link.js').setServing(on === true);
    this.emit('changed');
    return { linkOthers: on === true, ...link };
  }
  coreSettings() {
    const s = this.settings.get(); const mask = (v) => (v ? `${String(v).slice(0, 6)}...${String(v).slice(-4)}` : null);
    return { name: s.attach.name, core: this.connection().core, publicUrl: s.core.publicUrl || null, modelsDir: this.engine.modelsDir, modelFolders: s.modelFolders || [], hfToken: mask(s.hfToken), coreApiKey: mask(s.attach.apiKey) };
  }
  setCoreSettings(b) {
    const s = this.settings.get();
    if (typeof b.name === 'string' && b.name.trim()) this.settings.patch({ attach: { ...this.settings.get().attach, name: this.computerName(b.name.trim().slice(0, 60)) } });
    if (b.hfToken !== undefined) this.settings.patch({ hfToken: b.hfToken ? String(b.hfToken).trim() : null });
    if (b.coreApiKey !== undefined) this.settings.patch({ attach: { ...this.settings.get().attach, apiKey: b.coreApiKey ? String(b.coreApiKey).trim() : null } });
    if (b.publicUrl !== undefined) {
      const u = require(path.join(this.res, 'node', 'engine', 'remote.js')).cleanUrl(b.publicUrl);
      if (b.publicUrl && !u) throw Object.assign(new Error('That is not a web address (it starts with http:// or https://).'), { status: 400 });
      this.settings.patch({ core: { ...this.settings.get().core, publicUrl: u || null } });
    }
    void s; return this.coreSettings();
  }

  async shutdown() {
    this.gpuSampler.stop();
    if (this.coreStarting) await this.coreStarting.catch(() => {});
    if (this.node) { this.node.stop(); this.node = null; }
    await this.engine.stop().catch(() => {});
    await this.stopLocalCore().catch(() => {});
    this.proxy.close();
  }
}

// The first network address of this device, or undefined. os.networkInterfaces() can throw where the system does
// not let an app list its network interfaces (some Android versions): that must never stop a set-up or a status.
function lanIPv4() {
  try { return Object.values(os.networkInterfaces()).flat().find((i) => i && i.family === 'IPv4' && !i.internal); } catch { return undefined; }
}

function pick(o, keys) { const out = {}; for (const k of keys) if (o && k in o) out[k] = o[k]; return out; }

// The ready event as a file (Android: the app reads it, contracts section 47). Written whole, then renamed, so a reader
// never sees half of it; readable only by this app.
function writeReady(file, info) {
  if (!file) return;
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ ...info, pid: process.pid, at: new Date().toISOString() }), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

// Android: stdout is the system log (tag TeknikCore) and the log file the app shows, and nothing else reads the
// runtime's own log there. Its lines (not the model server's output) go to stdout too, as "teknik: ...", so a set-up
// that failed says why in `adb logcat` and in the smoke test's report. Never a token: sign-in links and keys are cut.
const quiet = (line) => String(line).replace(/([?&](t|token|key)=)[^&\s]+/gi, '$1...').replace(/\bhf_[A-Za-z0-9]{8,}/g, 'hf_...').replace(/(Bearer\s+)\S+/gi, '$1...');
function echoLog(engine) {
  const log = engine.log.bind(engine);
  engine.log = (line, src = 'teknik') => {
    const r = log(line, src);
    if (src === 'teknik') { try { process.stdout.write(`teknik: ${quiet(line).replace(/\s+$/, '')}\n`); } catch { /* the log has gone */ } }
    return r;
  };
}

async function main() {
  if (READY_FILE) fs.rmSync(READY_FILE, { force: true });
  const app = new App();
  if (READY_FILE) echoLog(app.engine);
  const control = createControl(app);
  const controlPort = await control.listen(Number(arg('control-port', 0)));
  await app.init();
  const ready = { event: 'ready', control: `http://127.0.0.1:${controlPort}`, token: control.token, data: app.data };
  // With a ready file (Android) stdout goes to the system log, so the token stays in the file only.
  emit(READY_FILE ? { event: 'ready', control: ready.control, data: app.data } : ready);
  writeReady(READY_FILE, { ...ready, core: app.coreUrl || null });
  app.on('changed', () => { try { writeReady(READY_FILE, { ...ready, core: app.coreUrl || null }); } catch { /* next change */ } });
  app.pushStatus();
  let quitting = false;
  const quit = async () => {
    if (quitting) return; quitting = true;
    if (READY_FILE) fs.rmSync(READY_FILE, { force: true });
    await app.shutdown().catch(() => {});
    process.exit(0);
  };
  control.onQuit = quit; // POST /quit (Android's Stop; the desktop shell uses stdin)
  // Commands from the tray (one JSON object per line on stdin).
  let buf = '';
  const stdin = NO_STDIN ? null : process.stdin;
  if (stdin) stdin.on('data', async (c) => {
    buf += c; let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      let m; try { m = JSON.parse(line); } catch { continue; }
      try {
        if (m.cmd === 'start' || m.cmd === 'stop' || m.cmd === 'restart') await app.engine[m.cmd]();
        else if (m.cmd === 'open') emit({ event: 'open', url: await app.openUrl() });
        else if (m.cmd === 'quit') await quit();
      } catch (e) { app.log(`${m.cmd}: ${e.message}`); app.pushStatus(); }
    }
  });
  if (stdin) stdin.on('end', quit); // the shell went away
  process.on('SIGTERM', quit); process.on('SIGINT', quit);
}

if (require.main === module) main().catch((e) => { emit({ event: 'fatal', message: e.message }); console.error(e); process.exit(1); });
module.exports = { quiet, App, writeReady };
