'use strict';
// Shared helpers for every `teknik-core` command: paths, engine config, service control (systemd --user),
// llama-swap health, writing the llama-swap config safely (restart + roll back if it does not come up),
// hardware numbers for "does it fit", and the model store. Other commands import from here.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

// hf-models lives next to the engine when installed (…/teknik-engine/hf-models) and in packages/ in the repo.
function requireHf(name = 'index') {
  const tries = [path.join(__dirname, '..', 'hf-models', name), path.join(__dirname, '..', '..', 'packages', 'hf-models', name)];
  for (const t of tries) { try { return require(t); } catch (e) { if (e.code !== 'MODULE_NOT_FOUND' || !String(e.message).includes(t)) throw e; } }
  throw new Error('hf-models is missing; reinstall Teknik Core');
}

// The terminal UI library: shipped as engine/tui.js in an install (so older updaters accept it), packages/tui in the repo.
function requireTui() {
  const tries = [path.join(__dirname, 'tui.js'), path.join(__dirname, '..', '..', 'packages', 'tui', 'index.js')];
  for (const t of tries) if (fs.existsSync(t)) return require(t);
  throw new Error('the terminal UI is missing; reinstall Teknik Core');
}

// The shared list of setup steps and dashboard actions (engine/core-ops.js in an install); 'client' is the
// Teknik Core API client (engine/core-client.js).
function requireCoreOps(name = 'index') {
  const tries = name === 'client' ? [path.join(__dirname, 'core-client.js'), path.join(__dirname, '..', '..', 'packages', 'core-ops', 'client.js')]
    : [path.join(__dirname, 'core-ops.js'), path.join(__dirname, '..', '..', 'packages', 'core-ops', 'index.js')];
  for (const t of tries) if (fs.existsSync(t)) return require(t);
  throw new Error('core-ops is missing; reinstall Teknik Core');
}

const expandHome = (p) => (p && p.startsWith('~') ? path.join(os.homedir(), p.slice(1)) : p);

function paths() {
  const home = process.env.TEKNIK_HOME || path.join(os.homedir(), '.local', 'share', 'teknik');
  const config = process.env.TEKNIK_CONFIG_DIR || path.join(os.homedir(), '.config', 'teknik');
  const cfg = readConfig({ config });
  return {
    home, config,
    engineConfig: path.join(config, 'engine.json'),
    models: expandHome(cfg.modelsDir || process.env.TEKNIK_MODELS_DIR || path.join(home, 'models')),
    swapConfig: path.join(config, 'llama-swap.yaml'),
    extrasYaml: path.join(config, 'llama-swap.extras.yaml'),
    extrasJson: path.join(config, 'llama-swap.extras.json'),
    llamaServer: cfg.llamaServer || findFile(path.join(home, 'llama.cpp'), 'llama-server'),
  };
}

// ---------- engine config (engine.json; node.json before the rename) ----------
function configFile(config) {
  const dir = config || process.env.TEKNIK_CONFIG_DIR || path.join(os.homedir(), '.config', 'teknik');
  return process.env.TEKNIK_ENGINE_CONFIG || process.env.TEKNIK_NODE_CONFIG
    || [path.join(dir, 'engine.json'), path.join(dir, 'node.json')].find((f) => fs.existsSync(f)) || path.join(dir, 'engine.json');
}
function readConfig({ config } = {}) {
  try { return JSON.parse(fs.readFileSync(configFile(config), 'utf8')); } catch { return {}; }
}
function writeConfig(patch) {
  const f = configFile();
  const next = { ...readConfig(), ...patch };
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(`${f}.tmp`, JSON.stringify(next, null, 2), { mode: 0o600 });
  fs.renameSync(`${f}.tmp`, f);
  return next;
}

function findFile(dir, name) {
  try {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isFile() && e.name === name) return p;
      if (e.isDirectory()) { const f = findFile(p, name); if (f) return f; }
    }
  } catch { /* missing */ }
  return null;
}

// ---------- services ----------
// The headless Teknik Core runs as teknik-core.service. Computers installed before the rename still have
// teknik-engine.service (or the even older teknik-node.service) until their next update switches them over.
const CORE_UNIT = 'teknik-core.service';
const LEGACY_UNITS = ['teknik-engine.service', 'teknik-node.service'];
const unitDir = () => path.join(process.env.HOME || os.homedir(), '.config', 'systemd', 'user');
function engineUnit() {
  const d = unitDir();
  if (fs.existsSync(path.join(d, CORE_UNIT))) return CORE_UNIT;
  for (const u of LEGACY_UNITS) if (fs.existsSync(path.join(d, u))) return u;
  return CORE_UNIT;
}
const SERVICES = { swap: 'teknik-llama-swap.service', get engine() { return engineUnit(); } };
function service(action, which = 'swap') {
  const unit = SERVICES[which] || which;
  if (process.env.TEKNIK_FAKE_SERVICES) return fakeService(action, unit);
  return execFileSync('systemctl', ['--user', action, unit], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000 });
}
function fakeService(action, unit) { // tests: TEKNIK_FAKE_SERVICES=<file> records calls
  fs.appendFileSync(process.env.TEKNIK_FAKE_SERVICES, `${action} ${unit}\n`); return '';
}
async function swapHealthy(backend) {
  try { const r = await fetch(`${backend.replace(/\/$/, '')}/v1/models`, { signal: AbortSignal.timeout(3000) }); return r.ok; } catch { return false; }
}

// ---------- hardware (enough for "does it fit") ----------
function hardware() {
  let vram = 0; let gpu = null;
  try {
    for (const card of fs.readdirSync('/sys/class/drm').filter((n) => /^card\d+$/.test(n))) {
      const dev = `/sys/class/drm/${card}/device`;
      const v = Number(fs.readFileSync(`${dev}/mem_info_vram_total`, 'utf8')) || 0;
      if (v > vram) {
        vram = v;
        let name = ''; try { name = fs.readFileSync(`${dev}/product_name`, 'utf8').trim(); } catch { /* not exposed */ }
        let vendor = ''; try { vendor = fs.readFileSync(`${dev}/vendor`, 'utf8').trim(); } catch { /* unknown */ }
        gpu = name || (vendor === '0x1002' ? 'AMD Radeon GPU' : vendor === '0x8086' ? 'Intel GPU' : 'GPU');
      }
    }
  } catch { /* not linux or no amdgpu */ }
  if (!vram) {
    try {
      const out = execFileSync('nvidia-smi', ['--query-gpu=name,memory.total', '--format=csv,noheader,nounits'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 });
      const [name, mib] = out.split('\n')[0].split(',').map((s) => s.trim());
      if (mib) { vram = Number(mib) * 1048576; gpu = name; }
    } catch { /* no nvidia */ }
  }
  if (process.env.TEKNIK_FAKE_VRAM_GB) { vram = Number(process.env.TEKNIK_FAKE_VRAM_GB) * 1073741824; gpu = gpu || 'Test GPU'; }
  let free = null;
  try { const p = paths().models; fs.mkdirSync(p, { recursive: true }); const s = fs.statfsSync(p); free = s.bavail * s.bsize; } catch { /* unknown */ }
  if (process.env.TEKNIK_FAKE_FREE_DISK_GB) free = Number(process.env.TEKNIK_FAKE_FREE_DISK_GB) * 1e9;
  // Apple Silicon: one memory for CPU and GPU (the fit rule keeps a gap free for macOS and apps). The fit rule also
  // uses what apps leave free now, and the reserve setting (engine.json memoryReserve, bytes).
  const unified = process.platform === 'darwin' && process.arch === 'arm64' && !process.env.TEKNIK_FAKE_VRAM_GB;
  if (unified) { vram = 0; gpu = gpu || 'Apple Silicon'; }
  let availableBytes; try { availableBytes = process.env.TEKNIK_FAKE_VRAM_GB ? undefined : requireHf('fit').availableNow() || undefined; } catch { /* unknown */ }
  const reserveBytes = Number(readConfig().memoryReserve) > 0 ? Number(readConfig().memoryReserve) : undefined;
  return { vramBytes: vram, ramBytes: os.totalmem(), gpu, freeDisk: free, unified, availableBytes, reserveBytes };
}

// ---------- model store ----------
function store(opts = {}) {
  const { ModelStore } = requireHf('store');
  const { download } = requireHf('download');
  const cfg = readConfig();
  const { knownFolders } = requireHf('folders');
  // Also look in the desktop app's folder and any folders added with `teknik-core models folders add`.
  return new ModelStore(opts.dir || paths().models, { download, hw: opts.hw || hardware(), token: process.env.HF_TOKEN || cfg.hfToken || undefined,
    folders: () => knownFolders({ extra: readConfig().modelFolders || [] }) });
}

// What is already installed of the extras, so the picker starts with them checked (never silently dropped).
// voice: the whisper model file or the Kokoro TTS folder; images: the Z-Image Turbo or Chroma1-HD file.
function installedExtras(p = paths()) {
  const has = (...f) => { try { return fs.statSync(path.join(...f)).size > 0; } catch { return false; } };
  const { knownFolders } = requireHf('folders');
  const folders = [p.models, ...knownFolders({ extra: readConfig().modelFolders || [] })];
  return requireHf('extras').installed(folders, { whisper: has(p.home, 'whisper', 'whisper-server'), tts: has(p.home, 'tts', 'teknik-tts.js') });
}

// ---------- llama-swap config: build + apply safely ----------
function readExtras(p = paths()) {
  let meta = {}; try { meta = JSON.parse(fs.readFileSync(p.extrasJson, 'utf8')); } catch { /* none */ }
  let yaml = ''; try { yaml = fs.readFileSync(p.extrasYaml, 'utf8'); } catch { /* none */ }
  return { yaml, gpu: meta.gpu || [], cpu: meta.cpu || [] };
}
function buildConfig(st = store(), p = paths()) {
  if (!p.llamaServer) throw new Error('llama-server was not found; reinstall Teknik Core');
  return st.configYaml({ server: p.llamaServer, extras: readExtras(p) });
}
// Writes the config and restarts llama-swap; puts the old config back if the new one does not come up.
async function applyConfig({ restart = true, st = store() } = {}) {
  const p = paths(); const yaml = buildConfig(st, p);
  if (!restart) { fs.mkdirSync(path.dirname(p.swapConfig), { recursive: true }); fs.writeFileSync(p.swapConfig, yaml); return { ok: true, restarted: false }; }
  const { applyConfig: safeApply } = requireHf('store');
  const backend = (readConfig().backend || 'http://127.0.0.1:8080');
  const r = await safeApply(p.swapConfig, yaml, { restart: async () => service('restart', 'swap'), healthy: () => swapHealthy(backend), timeoutMs: Number(process.env.TEKNIK_HEALTH_TIMEOUT_MS) || 30000 });
  return { ...r, restarted: true };
}

const fmtGB = (b) => (b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(b / 1e6))} MB`);
const roleLabel = (r) => ({ main: 'Main', coder: 'Coder', fast: 'Quick' })[r] || r;

// Where Teknik Core files (updates, voice) come from: an explicit source, TEKNIK_UPDATE_SOURCE, the "updateSource"
// setting, else the Teknik Core this computer joined. There is no built-in default server.
function fileSource(explicit) {
  const c = readConfig();
  const src = String(explicit || process.env.TEKNIK_UPDATE_SOURCE || c.updateSource || c.core || '').trim().replace(/\/+$/, '');
  if (!src) {
    throw Object.assign(new Error('This computer has not joined a Teknik Core, so there is no place to get Teknik Core files from. '
      + 'Join one with "teknik-core pair <code> --core https://your-core", or set TEKNIK_UPDATE_SOURCE (or "teknik-core settings set update-source <url>") to a Teknik Core address.'), { code: 'no_source' });
  }
  return src;
}

module.exports = { fileSource, CORE_UNIT, LEGACY_UNITS, unitDir, engineUnit, requireHf, requireTui, requireCoreOps, installedExtras, paths, readConfig, writeConfig, configFile, findFile, service, swapHealthy, hardware, store, readExtras, buildConfig, applyConfig, expandHome, fmtGB, roleLabel, SERVICES };
