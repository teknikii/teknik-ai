'use strict';
// Updating the Teknik Engine itself and its components (llama.cpp, llama-swap, whisper.cpp,
// stable-diffusion.cpp). Every update keeps the previous version next to the new one and can roll back.
//
// Engine:  files come from the Teknik Core it is connected to (GET /install/engine-manifest.json lists each
//          file with its sha256). They are staged, verified, swapped in atomically (old folder kept as .prev),
//          then finalize.js restarts the service from outside it and rolls back if the new Engine does not
//          reconnect to Core within 60 s. The outcome lives in update-state.json; the Engine reports it to Core.
// Components: the latest GitHub release asset (same choices as install.sh), staged, swapped, then the model
//          server restarts with a health check; a failed check puts the previous version back.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync, spawn } = require('child_process');
const common = require('./common');

// ---------- where things are ----------
function engineDir() { return process.env.TEKNIK_ENGINE_DIR || path.join(__dirname, '..'); }
// The Engine inside Teknik Core for your computer updates with the app, not by itself.
function selfUpdatable(dir = engineDir()) {
  return !!process.env.TEKNIK_ENGINE_DIR || (path.basename(dir) === 'teknik-engine' && fs.existsSync(path.join(dir, 'package.json')));
}
const stateFile = () => path.join(common.paths().config, 'update-state.json');
function readState() { try { return JSON.parse(fs.readFileSync(stateFile(), 'utf8')); } catch { return null; } }
function writeState(next) {
  const f = stateFile(); fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(`${f}.tmp`, JSON.stringify(next, null, 2)); fs.renameSync(`${f}.tmp`, f);
  return next;
}
function installedVersion(dir = engineDir()) {
  try { return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).version; } catch { return null; }
}

// 0.4.10 > 0.4.9; "dev" is never newer than a number.
function cmpVersion(a, b) {
  const p = (v) => String(v || '').split(/[.-]/).map((x) => (/^\d+$/.test(x) ? Number(x) : -1));
  const x = p(a); const y = p(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) { const d = (x[i] ?? 0) - (y[i] ?? 0); if (d) return d > 0 ? 1 : -1; }
  return 0;
}

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

async function getJson(url, headers = {}) {
  const r = await fetch(url, { headers: { 'user-agent': 'teknik-engine', ...headers }, signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error(`${url} answered HTTP ${r.status}`);
  return r.json();
}
async function getBuffer(url, onProgress) {
  const r = await fetch(url, { headers: { 'user-agent': 'teknik-engine' }, signal: AbortSignal.timeout(30 * 60 * 1000) });
  if (!r.ok) throw new Error(`${url} answered HTTP ${r.status}`);
  const total = Number(r.headers.get('content-length')) || 0; const chunks = []; let done = 0;
  for await (const c of r.body) { chunks.push(Buffer.from(c)); done += c.length; if (onProgress) onProgress({ done, total }); }
  return Buffer.concat(chunks);
}

// ---------- the Engine itself ----------
function manifestUrl(source) {
  const core = (source || process.env.TEKNIK_UPDATE_SOURCE || common.readConfig().core || 'https://ai.teknik.sh').replace(/\/$/, '');
  return `${core}/install/engine-manifest.json`;
}
async function checkEngine({ source } = {}) {
  const m = await getJson(manifestUrl(source));
  const current = installedVersion();
  return { current, latest: m.version, available: cmpVersion(m.version, current) > 0, changelog: m.changelog || '', updatable: selfUpdatable(),
    last: readState() };
}

// Stage + verify + swap. With restart, hands over to finalize.js (restart + health + auto-rollback) and returns
// right away with phase "restarting"; the result arrives through update-state.json.
async function updateEngine({ source, force = false, restart = true, onProgress } = {}) {
  const dir = engineDir();
  if (!selfUpdatable(dir)) throw Object.assign(new Error('This is the Teknik Core desktop app; it updates itself.'), { code: 'not_supported' });
  const base = manifestUrl(source).replace(/\/install\/engine-manifest\.json$/, '');
  const m = await getJson(`${base}/install/engine-manifest.json`);
  const from = installedVersion(dir);
  if (!force && cmpVersion(m.version, from) <= 0) return { phase: 'up_to_date', from, to: m.version };
  const st = readState();
  if (st && st.phase === 'swapped' && Date.now() - Date.parse(st.at) < 3 * 60 * 1000) throw Object.assign(new Error('an update is already being finished'), { code: 'busy' });

  const staging = `${dir}.staging`; const prev = `${dir}.prev`;
  fs.rmSync(staging, { recursive: true, force: true });
  fs.cpSync(dir, staging, { recursive: true, verbatimSymlinks: true });
  const total = m.files.reduce((n, f) => n + (f.size || 0), 0); let done = 0;
  for (const f of m.files) {
    if (!/^(teknik-engine\.js|package\.json|engine\/[\w-]+\.js|hf-models\/[\w-]+\.js)$/.test(f.dest)) throw new Error(`unexpected file in the manifest: ${f.dest}`);
    const buf = await getBuffer(`${base}/install/files/${encodeURIComponent(f.name)}`);
    if (sha256(buf) !== f.sha256) { fs.rmSync(staging, { recursive: true, force: true }); throw new Error(`checksum mismatch for ${f.dest}; nothing was changed`); }
    const out = path.join(staging, f.dest); fs.mkdirSync(path.dirname(out), { recursive: true }); fs.writeFileSync(out, buf);
    done += buf.length; if (onProgress) onProgress({ done, total });
  }
  // New dependencies? (package.json changed) -> install them in the staging copy.
  const deps = (d) => { try { return JSON.stringify(JSON.parse(fs.readFileSync(path.join(d, 'package.json'), 'utf8')).dependencies || {}); } catch { return ''; } };
  if (deps(staging) !== deps(dir)) npmInstall(staging);
  // The finalizer runs from a copy outside the install folder (the old, known-good one).
  const helper = path.join(common.paths().home, 'update-helper', 'finalize.js');
  fs.mkdirSync(path.dirname(helper), { recursive: true });
  fs.copyFileSync(path.join(__dirname, 'finalize.js'), helper);

  fs.rmSync(prev, { recursive: true, force: true });
  fs.renameSync(dir, prev);
  fs.renameSync(staging, dir);
  const state = writeState({ phase: 'swapped', kind: 'engine', from, to: m.version, changelog: m.changelog || '', at: new Date().toISOString() });
  if (restart) startFinalizer({ dir, prev, helper });
  return { phase: restart ? 'restarting' : 'swapped', from, to: m.version, changelog: state.changelog };
}

function npmInstall(dir) {
  const npm = [path.join(path.dirname(process.execPath), 'npm'), 'npm'].find((p) => p === 'npm' || fs.existsSync(p));
  execFileSync(npm, ['install', '--omit=dev', '--silent', '--no-audit', '--no-fund'], { cwd: dir, stdio: 'ignore', timeout: 10 * 60 * 1000,
    env: { ...process.env, PATH: `${path.dirname(process.execPath)}:${process.env.PATH}` } });
}

// systemd kills every process in the Engine service's cgroup on restart, so the finalizer runs as its own
// transient user unit. Without systemd (tests, other inits) it runs detached.
// A computer still running under the old unit name (teknik-engine.service) is switched to teknik-core.service
// here: the new unit file is written next to the old one (same ExecStart), and the finalizer stops the old
// unit, starts the new one, and on rollback goes back to the old unit.
function prepareUnitRename() {
  const cur = common.engineUnit();
  if (cur === common.CORE_UNIT || process.env.TEKNIK_FAKE_SERVICES && !process.env.TEKNIK_TEST_UNIT_RENAME) return null;
  const oldFile = path.join(common.unitDir(), cur);
  if (!fs.existsSync(oldFile)) return null;
  const text = fs.readFileSync(oldFile, 'utf8')
    .replace(/^Description=.*$/m, 'Description=Teknik Core (headless: runs this computer\'s models and connects it to your Teknik Core)');
  fs.writeFileSync(path.join(common.unitDir(), common.CORE_UNIT), text);
  return cur;
}

function startFinalizer({ dir, prev, helper }) {
  const oldUnit = prepareUnitRename();
  const args = [helper, '--dir', dir, '--prev', prev, '--state', stateFile(), '--unit', oldUnit ? common.CORE_UNIT : common.SERVICES.engine,
    ...(oldUnit ? ['--old-unit', oldUnit] : []),
    '--timeout', String(Number(process.env.TEKNIK_UPDATE_TIMEOUT_S) || 60), '--delay', String(Number(process.env.TEKNIK_UPDATE_DELAY_MS) || 1500)];
  if (!process.env.TEKNIK_UPDATE_DETACHED) {
    try {
      execFileSync('systemd-run', ['--user', '--collect', '--quiet', `--unit=teknik-core-update-${Date.now()}`, process.execPath, ...args], { stdio: 'ignore', timeout: 15000 });
      return 'systemd-run';
    } catch { /* no systemd-run: fall back */ }
  }
  const p = spawn(process.execPath, args, { detached: true, stdio: 'ignore', env: process.env });
  p.unref();
  return 'detached';
}

// Called by the Engine once it is connected to Core: marks a fresh update healthy. Returns the state to report.
function markConnected(version) {
  const st = readState();
  if (!st) return null;
  if (st.phase === 'swapped' && st.to === version) return writeState({ ...st, phase: 'healthy', finished_at: new Date().toISOString() });
  return st;
}

function rollbackEngine({ restart = true } = {}) {
  const dir = engineDir(); const prev = `${dir}.prev`;
  if (!fs.existsSync(prev)) throw new Error('there is no previous Teknik Core version to go back to');
  const failed = `${dir}.failed`; const from = installedVersion(dir); const to = installedVersion(prev);
  fs.rmSync(failed, { recursive: true, force: true });
  fs.renameSync(dir, failed); fs.renameSync(prev, dir);
  writeState({ phase: 'rolled_back', kind: 'engine', from, to, manual: true, at: new Date().toISOString(), finished_at: new Date().toISOString() });
  if (restart) setTimeout(() => { try { common.service('restart', 'engine'); } catch { /* reported by status */ } }, 1000).unref();
  return { phase: 'rolled_back', from, to };
}

// ---------- components ----------
const GH = () => (process.env.TEKNIK_GH_API || 'https://api.github.com/repos').replace(/\/$/, '');
const ARCH = () => (process.env.TEKNIK_FAKE_ARCH || os.arch()) === 'arm64' ? 'arm64' : 'x64';
const BACKENDS = {
  vulkan: () => new RegExp(`-bin-ubuntu-vulkan-${ARCH()}\\.tar\\.gz$`),
  cpu: () => new RegExp(`-bin-ubuntu-${ARCH()}\\.tar\\.gz$`),
  rocm: () => new RegExp(`-bin-ubuntu-rocm-[\\d.]+-${ARCH()}\\.tar\\.gz$`),
  cuda: () => new RegExp(`^llama-b\\d+-bin-ubuntu-cuda-[\\d.]+-${ARCH()}\\.tar\\.gz$`),
};
// API first; github.com pages when the API refuses (rate limit), see hf-models/gh-releases.js.
async function releases(repo, n = 15) { return common.requireHf('gh-releases').listReleases(repo, { n, reposBase: GH() }); }
async function findAsset(repo, re, { tagRe } = {}) {
  if (!re) return null; // no build of it for this computer
  for (const r of await releases(repo)) {
    if (r.draft || (tagRe && !tagRe.test(r.tag_name))) continue;
    const a = (r.assets || []).find((x) => re.test(x.name));
    if (a) return { tag: r.tag_name, name: a.name, url: a.browser_download_url, size: a.size };
  }
  return null;
}

function home() { return common.paths().home; }
// name -> how to find the latest release, where it lives and how to tell its version.
const COMPONENTS = {
  'llama.cpp': {
    dir: () => path.join(home(), 'llama.cpp'),
    installed: () => fs.existsSync(path.join(home(), 'llama.cpp')),
    current: () => { try { return fs.readFileSync(path.join(home(), 'llama.cpp', '.tag'), 'utf8').trim(); } catch { return null; } },
    latest: async () => findAsset('ggml-org/llama.cpp', BACKENDS[backend()](), { tagRe: /^b\d+$/ }),
    extract: 'tar', marker: '.tag', binary: 'llama-server',
  },
  'llama-swap': {
    file: () => path.join(home(), 'bin', 'llama-swap'),
    installed: () => fs.existsSync(path.join(home(), 'bin', 'llama-swap')),
    current: () => {
      try { return fs.readFileSync(path.join(home(), 'bin', 'llama-swap.version'), 'utf8').trim(); } catch { /* not recorded yet */ }
      try { const out = execFileSync(path.join(home(), 'bin', 'llama-swap'), ['-version'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'] }); const m = out.match(/v?(\d+(?:\.\d+)*)/); return m ? `v${m[1]}` : null; } catch { return null; }
    },
    latest: async () => {
      const r = await getJson(`${GH()}/mostlygeek/llama-swap/releases/latest`);
      const want = new RegExp(`_linux_${ARCH() === 'arm64' ? 'arm64' : 'amd64'}\\.tar\\.gz$`);
      const a = (r.assets || []).find((x) => want.test(x.name));
      return a ? { tag: r.tag_name, name: a.name, url: a.browser_download_url, size: a.size } : null;
    },
    extract: 'tar-file', binary: 'llama-swap',
  },
  'whisper.cpp': {
    dir: () => path.join(home(), 'whisper'),
    installed: () => fs.existsSync(path.join(home(), 'whisper', 'whisper-server')),
    current: () => tagFromUrlFile(path.join(home(), 'whisper', '.url')),
    latest: async () => findAsset('ggml-org/whisper.cpp', common.requireHf('extras').whisperAssetRe('linux', ARCH())),
    extract: 'tar-strip', marker: '.url', binary: 'whisper-server',
  },
  'stable-diffusion.cpp': {
    dir: () => path.join(home(), 'sd'),
    installed: () => !!common.findFile(path.join(home(), 'sd'), 'sd-server'),
    current: () => tagFromUrlFile(path.join(home(), 'sd', '.url')),
    latest: async () => findAsset('leejet/stable-diffusion.cpp', common.requireHf('extras').sdAssetRe('linux', ARCH(), backend())),
    extract: 'zip', marker: '.url', binary: 'sd-server',
  },
};
function tagFromUrlFile(f) { try { const u = fs.readFileSync(f, 'utf8').trim(); const m = u.match(/\/download\/([^/]+)\//); return m ? decodeURIComponent(m[1]) : u; } catch { return null; } }
function backend() { const b = common.readConfig().llamaBackend; return BACKENDS[b] ? b : 'vulkan'; }

async function checkComponents() {
  const out = [];
  for (const [name, c] of Object.entries(COMPONENTS)) {
    const row = { name, installed: c.installed(), current: c.installed() ? c.current() : null, latest: null, available: false };
    if (row.installed) {
      try { const l = await c.latest(); row.latest = l ? l.tag : null; row.available = !!(l && l.tag !== row.current); } catch (e) { row.error = e.message; }
    }
    out.push(row);
  }
  return out;
}

// Download + extract into a staging folder, check the binary is there.
async function stageComponent(name, asset, onProgress) {
  const c = COMPONENTS[name];
  const staging = path.join(home(), '.staging', name); fs.rmSync(staging, { recursive: true, force: true }); fs.mkdirSync(staging, { recursive: true });
  const buf = await getBuffer(asset.url, onProgress);
  const file = path.join(staging, asset.name); fs.writeFileSync(file, buf);
  const out = path.join(staging, 'out'); fs.mkdirSync(out);
  if (c.extract === 'zip') execFileSync('unzip', ['-q', '-o', file, '-d', out], { timeout: 300000 });
  else execFileSync('tar', ['-xzf', file, '-C', out, ...(c.extract === 'tar-strip' ? ['--strip-components=1'] : [])], { timeout: 300000 });
  fs.rmSync(file);
  const bin = common.findFile(out, c.binary);
  if (!bin) throw new Error(`${c.binary} was not in ${asset.name}; nothing was changed`);
  fs.chmodSync(bin, 0o755);
  return { staging, out, bin };
}

// Updates one component; restarts the model server and rolls back if it does not come up healthy.
async function updateComponent(name, { onProgress, apply = common.applyConfig, force = false } = {}) {
  const c = COMPONENTS[name]; if (!c) throw new Error(`unknown component ${name} (llama.cpp, llama-swap, whisper.cpp, stable-diffusion.cpp)`);
  if (!c.installed()) throw new Error(`${name} is not installed on this computer`);
  const asset = await c.latest(); if (!asset) throw new Error(`no ${name} release was found for this computer`);
  const from = c.current();
  if (!force && asset.tag === from) return { name, updated: false, from, to: asset.tag };
  const { staging, out, bin } = await stageComponent(name, asset, onProgress);
  const cfgBefore = common.readConfig(); const extrasBefore = readFileOr(common.paths().extrasYaml);
  let undo;
  if (c.extract === 'tar-file') {
    const target = c.file(); const prev = `${target}.prev`;
    fs.rmSync(prev, { force: true }); fs.renameSync(target, prev); fs.copyFileSync(bin, target); fs.chmodSync(target, 0o755);
    fs.writeFileSync(`${target}.version`, asset.tag);
    undo = () => { fs.rmSync(target, { force: true }); fs.renameSync(prev, target); fs.writeFileSync(`${target}.version`, from || ''); };
  } else {
    const dir = c.dir(); const prev = `${dir}.prev`;
    const oldBin = common.findFile(dir, c.binary);
    fs.rmSync(prev, { recursive: true, force: true }); fs.renameSync(dir, prev);
    // tar-strip / zip / tar: the binary's folder becomes the component folder layout as the installer made it
    fs.renameSync(c.extract === 'tar' ? out : out, dir);
    fs.writeFileSync(path.join(dir, c.marker), c.marker === '.tag' ? asset.tag : asset.url);
    const newBin = common.findFile(dir, c.binary);
    if (name === 'llama.cpp') common.writeConfig({ llamaServer: newBin });
    if (oldBin && newBin && oldBin.replace(prev, dir) !== newBin) rewriteExtras(path.dirname(oldBin.replace(prev, dir)), path.dirname(newBin));
    undo = () => {
      fs.rmSync(dir, { recursive: true, force: true }); fs.renameSync(prev, dir);
      common.writeConfig({ llamaServer: cfgBefore.llamaServer });
      if (extrasBefore !== null) fs.writeFileSync(common.paths().extrasYaml, extrasBefore);
    };
  }
  fs.rmSync(staging, { recursive: true, force: true });
  let r;
  try { r = await apply(); } catch (e) { r = { ok: false, error: e.message }; }
  if (!r || r.ok === false) {
    undo();
    try { await apply(); } catch { /* the previous config is back either way */ }
    return { name, updated: false, rolledBack: true, from, to: asset.tag, error: (r && (r.error || r.reason)) || 'the model server did not come back up' };
  }
  return { name, updated: true, from, to: asset.tag };
}
function readFileOr(f) { try { return fs.readFileSync(f, 'utf8'); } catch { return null; } }
// sd / whisper binaries live in folders named after the release; keep the extras config pointing at them.
function rewriteExtras(oldDir, newDir) {
  const f = common.paths().extrasYaml; const s = readFileOr(f);
  if (s && s.includes(oldDir)) fs.writeFileSync(f, s.split(oldDir).join(newDir));
}

function rollbackComponent(name) {
  const c = COMPONENTS[name]; if (!c) throw new Error(`unknown component ${name}`);
  if (c.extract === 'tar-file') {
    const t = c.file(); if (!fs.existsSync(`${t}.prev`)) throw new Error(`there is no previous ${name}`);
    fs.renameSync(t, `${t}.failed`); fs.renameSync(`${t}.prev`, t); fs.rmSync(`${t}.failed`, { force: true }); fs.rmSync(`${t}.version`, { force: true });
  } else {
    const d = c.dir(); if (!fs.existsSync(`${d}.prev`)) throw new Error(`there is no previous ${name}`);
    fs.rmSync(`${d}.failed`, { recursive: true, force: true }); fs.renameSync(d, `${d}.failed`); fs.renameSync(`${d}.prev`, d);
    if (name === 'llama.cpp') common.writeConfig({ llamaServer: common.findFile(d, 'llama-server') });
  }
  return { name, rolledBack: true };
}

module.exports = { engineDir, selfUpdatable, readState, writeState, installedVersion, cmpVersion, checkEngine, updateEngine, rollbackEngine,
  markConnected, startFinalizer, COMPONENTS, BACKENDS, checkComponents, updateComponent, rollbackComponent, stageComponent, findAsset, backend, stateFile };
