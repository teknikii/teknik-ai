'use strict';
// Engine commands that only make sense on the computer itself (never run remotely): switching the GPU
// backend, adding/removing components (voice, images, sandbox, MCP), pairing with a Core, settings
// (including moving the models folder), and uninstalling. They print plain words and ask before anything big.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync, spawnSync } = require('child_process');
const common = require('./common');
const update = require('./update');

const say = (m) => console.log(m);
const findOnPath = (name) => (process.env.PATH || '').split(':').map((d) => path.join(d, name)).find((p) => { try { fs.accessSync(p, fs.constants.X_OK); return true; } catch { return false; } }) || null;

// ---------- the llama-swap extras (image / voice servers), the Node port of the installer's block ----------
const IMAGE_MODELS = {
  zimage: { files: [['leejet/Z-Image-Turbo-GGUF', 'z_image_turbo-Q4_K.gguf', 'image/z_image_turbo-Q4_K.gguf'], ['unsloth/Qwen3-4B-Instruct-2507-GGUF', 'Qwen3-4B-Instruct-2507-Q4_K_M.gguf', 'image/Qwen3-4B-Instruct-2507-Q4_K_M.gguf']] },
  chroma: { files: [['silveroxides/Chroma1-HD-GGUF', 'Chroma1-HD-Q4_K_M.gguf', 'image/Chroma1-HD-Q4_K_M.gguf'], ['city96/t5-v1_1-xxl-encoder-gguf', 't5-v1_1-xxl-encoder-Q5_K_M.gguf', 'image/t5-v1_1-xxl-encoder-Q5_K_M.gguf']] },
};
const VAE = ['Comfy-Org/z_image_turbo', 'split_files/vae/ae.safetensors', 'image/ae.safetensors'];
const WHISPER_MODEL = ['ggerganov/whisper.cpp', 'ggml-large-v3-turbo-q5_0.bin', 'whisper/ggml-large-v3-turbo-q5_0.bin'];

function chromaFlag(sd) {
  const r = spawnSync(sd, ['--help'], { encoding: 'utf8', timeout: 15000, env: { ...process.env, LD_LIBRARY_PATH: path.dirname(sd) } });
  const help = `${r.stdout || ''}${r.stderr || ''}`;
  if (help.includes('--model-args')) return '--model-args chroma_use_dit_mask=false';
  if (help.includes('--chroma-disable-dit-mask')) return '--chroma-disable-dit-mask';
  return '';
}

// Writes llama-swap.extras.yaml + .json. One writer for every front door: the entries come from
// hf-models/extras.js swapEntries, the same as the desktop runtime's model server config.
// imageModel: 'chroma' | 'zimage' | undefined (auto). want: {voice, images, imageModel} (default: whatever is installed).
// Model files are found in the models folder and every known models folder.
function writeExtras({ imageModel, want } = {}) {
  const ex = common.requireHf('extras'); const { knownFolders } = common.requireHf('folders');
  const p = common.paths(); const home = p.home; const M = p.models;
  const inst = ex.installed([M, ...knownFolders({ extra: common.readConfig().modelFolders || [] })]);
  let im = (want && want.imageModel) || imageModel || common.readConfig().imageModel || (inst.files['image/Chroma1-HD-Q4_K_M.gguf'] ? 'chroma' : 'zimage');
  // Without an explicit choice, an image model that is not all there gives way to the other one when it is.
  const other = im === 'chroma' ? 'zimage' : 'chroma';
  if (!want && !inst.complete[im] && inst.complete[other]) im = other;
  const w = want ? { voice: !!want.voice, images: !!want.images, imageModel: im } : { voice: true, images: true, imageModel: im };
  const sd = common.findFile(path.join(home, 'sd'), 'sd-server'); const whisper = common.findFile(path.join(home, 'whisper'), 'whisper-server');
  const tts = fs.existsSync(path.join(home, 'tts', 'teknik-tts.js')) && fs.existsSync(path.join(home, 'tts', 'node_modules', 'kokoro-js')) ? path.join(home, 'tts', 'teknik-tts.js') : null;
  const e = ex.swapEntries(w, { sd, whisper, tts, node: process.execPath, models: M, threads: Math.max(1, Math.floor(os.cpus().length / 2)), chromaFlag: sd && w.images && im === 'chroma' ? chromaFlag(sd) : '' }, inst.files);
  fs.mkdirSync(path.dirname(p.extrasYaml), { recursive: true });
  fs.writeFileSync(p.extrasYaml, e.yaml ? `${e.yaml}\n` : '');
  fs.writeFileSync(p.extrasJson, JSON.stringify({ gpu: e.gpu, cpu: e.cpu }));
  return { gpu: e.gpu, cpu: e.cpu, imageModel: e.gpu.includes('image') ? im : null };
}

async function fetchHf([repo, file, rel], token) {
  const out = path.join(common.paths().models, rel);
  if (fs.existsSync(out)) { say(`have ${path.basename(out)}`); return out; }
  const { download } = common.requireHf('download'); // resumable (.part), so a re-run continues
  const base = (process.env.HF_ENDPOINT || 'https://huggingface.co').replace(/\/$/, '');
  say(`downloading ${path.basename(out)}`);
  await download(`${base}/${repo}/resolve/main/${file}?download=true`, out, { token, onProgress: progressLine(path.basename(out)) });
  if (process.stdout.isTTY) process.stdout.write('\n');
  return out;
}
function progressLine(label) {
  let last = 0;
  return ({ done, total }) => { const now = Date.now(); if (now - last < 500 && done !== total) return; last = now; if (process.stdout.isTTY) process.stdout.write(`\r  ${label}: ${common.fmtGB(done)}${total ? ` of ${common.fmtGB(total)}` : ''}   `); };
}

async function installRelease(name, re, repo) {
  const asset = await update.findAsset(repo, re);
  if (!asset) throw new Error(`no ${name} release for this computer was found`);
  say(`downloading ${asset.name}`);
  const { out } = await update.stageComponent(name, asset, progressLine(asset.name));
  process.stdout.write('\n');
  const dir = update.COMPONENTS[name].dir();
  fs.rmSync(dir, { recursive: true, force: true }); fs.renameSync(out, dir);
  fs.writeFileSync(path.join(dir, '.url'), asset.url);
  fs.rmSync(path.join(common.paths().home, '.staging', name), { recursive: true, force: true });
  return dir;
}

function npmInstall(dir) {
  const npm = [path.join(path.dirname(process.execPath), 'npm'), 'npm'].find((p) => p === 'npm' || fs.existsSync(p));
  execFileSync(npm, ['install', '--omit=dev', '--silent', '--no-audit', '--no-fund'], { cwd: dir, stdio: 'inherit', timeout: 20 * 60 * 1000, env: { ...process.env, PATH: `${path.dirname(process.execPath)}:${process.env.PATH}` } });
}

// ---------- components ----------
function componentsState() {
  const cfg = common.readConfig(); const home = common.paths().home; const M = common.paths().models;
  const extras = common.readExtras();
  return {
    voice: fs.existsSync(path.join(home, 'whisper', 'whisper-server')) && extras.cpu.includes('whisper'),
    images: extras.gpu.includes('image'),
    imageModel: extras.gpu.includes('image') ? (fs.readFileSync(common.paths().extrasYaml, 'utf8').includes('Chroma1-HD') ? 'chroma' : 'zimage') : null,
    sandbox: !!findOnPath('bwrap') && cfg.tools !== false,
    tools: cfg.tools !== false,
    mcp: cfg.mcp !== false,
    modelsDir: M,
  };
}

async function addComponent(what, opts = {}) {
  const cfg = common.readConfig(); const home = common.paths().home; const token = process.env.HF_TOKEN || cfg.hfToken;
  if (what === 'voice') {
    await installRelease('whisper.cpp', /whisper-bin-ubuntu-x64\.tar\.gz$/, 'ggml-org/whisper.cpp');
    if (!opts.skipModels) await fetchHf(WHISPER_MODEL, token);
    const tts = path.join(home, 'tts'); fs.mkdirSync(tts, { recursive: true });
    const core = common.fileSource();
    for (const [name, dest] of [['teknik-tts.js', 'teknik-tts.js'], ['tts-package.json', 'package.json']]) {
      const r = await fetch(`${core}/install/files/${name}`, { signal: AbortSignal.timeout(30000) }); if (!r.ok) throw new Error(`could not download ${name} from ${core}`);
      fs.writeFileSync(path.join(tts, dest), Buffer.from(await r.arrayBuffer()));
    }
    npmInstall(tts);
  } else if (what === 'images') {
    const im = IMAGE_MODELS[opts.imageModel] ? opts.imageModel : 'zimage';
    if (!common.findFile(path.join(home, 'sd'), 'sd-server')) await installRelease('stable-diffusion.cpp', /Linux-Ubuntu-24\.04-x86_64-vulkan\.zip$/, 'leejet/stable-diffusion.cpp');
    if (!opts.skipModels) { await fetchHf(VAE, token); for (const f of IMAGE_MODELS[im].files) await fetchHf(f, token); }
    common.writeConfig({ imageModel: im });
  } else if (what === 'sandbox') {
    if (!findOnPath('bwrap')) installPackages(['bubblewrap']);
    if (readNum('/proc/sys/kernel/apparmor_restrict_unprivileged_userns') === 1) apparmorProfile();
    common.writeConfig({ tools: true, sandbox: 'auto' });
    restartEngine();
    return { sandbox: true };
  } else if (what === 'mcp') { common.writeConfig({ mcp: true }); restartEngine(); return { mcp: true }; }
  else throw new Error('components: voice, images, sandbox or mcp');
  const ex = writeExtras({ imageModel: what === 'images' ? opts.imageModel : undefined });
  const r = await common.applyConfig().catch((e) => ({ ok: false, error: e.message }));
  return { added: what, extras: ex, restarted: r.ok !== false, error: r.ok === false ? (r.error || r.reason) : undefined };
}

async function removeComponent(what, opts = {}) {
  const home = common.paths().home; const M = common.paths().models;
  if (what === 'voice') {
    fs.rmSync(path.join(home, 'whisper'), { recursive: true, force: true }); fs.rmSync(path.join(home, 'tts'), { recursive: true, force: true });
    if (opts.deleteModels) { fs.rmSync(path.join(M, 'whisper'), { recursive: true, force: true }); fs.rmSync(path.join(M, 'kokoro'), { recursive: true, force: true }); }
  } else if (what === 'images') {
    fs.rmSync(path.join(home, 'sd'), { recursive: true, force: true });
    if (opts.deleteModels) fs.rmSync(path.join(M, 'image'), { recursive: true, force: true });
  } else if (what === 'sandbox') { common.writeConfig({ tools: false }); restartEngine(); return { removed: what, note: 'Hands-on computer tools are off now (they only run inside the sandbox).' }; }
  else if (what === 'mcp') { common.writeConfig({ mcp: false }); restartEngine(); return { removed: what }; }
  else throw new Error('components: voice, images, sandbox or mcp');
  writeExtras();
  const r = await common.applyConfig().catch((e) => ({ ok: false, error: e.message }));
  return { removed: what, restarted: r.ok !== false, modelsKept: !opts.deleteModels };
}

const readNum = (f) => { try { return Number(fs.readFileSync(f, 'utf8').trim()); } catch { return null; } };
function sudoRun(cmd, args) {
  const pre = process.getuid && process.getuid() === 0 ? [] : ['sudo'];
  const r = spawnSync(pre.length ? pre[0] : cmd, pre.length ? [cmd, ...args] : args, { stdio: 'inherit' });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} failed`);
}
function installPackages(pkgs) {
  if (findOnPath('pacman')) sudoRun('pacman', ['-S', '--needed', '--noconfirm', ...pkgs]);
  else if (findOnPath('apt-get')) sudoRun('apt-get', ['install', '-y', ...pkgs]);
  else if (findOnPath('dnf')) sudoRun('dnf', ['install', '-y', ...pkgs]);
  else throw new Error(`install ${pkgs.join(' ')} with your package manager, then run this again`);
}
function apparmorProfile() {
  const bwrap = findOnPath('bwrap'); if (!bwrap) return;
  const profile = `abi <abi/4.0>,\ninclude <tunables/global>\nprofile teknik-bwrap ${bwrap} flags=(unconfined) {\n  userns,\n  include if exists <local/teknik-bwrap>\n}\n`;
  const tmp = path.join(os.tmpdir(), `teknik-bwrap-${process.pid}`); fs.writeFileSync(tmp, profile);
  sudoRun('install', ['-m', '644', tmp, '/etc/apparmor.d/teknik-bwrap']); fs.rmSync(tmp, { force: true });
  sudoRun('apparmor_parser', ['-r', '/etc/apparmor.d/teknik-bwrap']);
}
function restartEngine() { try { common.service('restart', 'engine'); } catch { say(`Restart Teknik Core to apply this: systemctl --user restart ${common.SERVICES.engine}`); } }

// ---------- GPU backend ----------
async function switchBackend(name) {
  if (!update.BACKENDS[name]) throw new Error('backend: vulkan, rocm, cuda or cpu');
  const before = common.readConfig().llamaBackend || 'vulkan';
  common.writeConfig({ llamaBackend: name });
  let r;
  try { r = await update.updateComponent('llama.cpp', { force: true, onProgress: progressLine('llama.cpp') }); } catch (e) { r = { updated: false, error: e.message }; }
  if (process.stdout.isTTY) process.stdout.write('\n');
  if (!r.updated) { common.writeConfig({ llamaBackend: before }); return { backend: before, switched: false, error: r.error || 'the model server did not start with that backend, so it was put back' }; }
  return { backend: name, switched: true, llamaCpp: r.to };
}

// ---------- pairing ----------
async function pair(code, { core, name } = {}) {
  const cfg = common.readConfig();
  const base = String(core || cfg.core || '').trim().replace(/\/$/, '');
  if (!base) throw Object.assign(new Error('Which Teknik Core should this computer join? Add its address: teknik-core pair <code> --core https://your-core'), { code: 'no_core' });
  const r = await fetch(`${base}/api/nodes/pair`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, name: name || cfg.name || os.hostname() }), signal: AbortSignal.timeout(20000) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((j.error && j.error.message) || `the Core answered HTTP ${r.status}`);
  // The address the user typed wins (a LAN or Tailscale URL); otherwise the Core's own public address.
  const url = core ? base : (j.core || base);
  common.writeConfig({ core: url, token: j.token, name: j.name });
  restartEngine();
  return { core: url, name: j.name };
}

// ---------- settings ----------
const SETTINGS = {
  name: { get: (c) => c.name, set: (v) => ({ name: v }), restart: true },
  workspace: { get: (c) => c.workspace, set: (v) => ({ workspace: path.resolve(common.expandHome(v)) }), restart: true },
  'hf-token': { get: (c) => (c.hfToken ? `hf_...${String(c.hfToken).slice(-4)}` : ''), set: (v) => ({ hfToken: v || undefined }) },
  backend: { get: (c) => c.backend || 'http://127.0.0.1:8080', set: (v) => ({ backend: v.replace(/\/$/, '') }), restart: true },
  core: { get: (c) => c.core, set: (v) => ({ core: v.replace(/\/$/, '') || undefined }), restart: true },
  // Where Teknik Core updates come from when it is not the joined Core (empty = the joined Core).
  'update-source': { get: (c) => c.updateSource || '', set: (v) => ({ updateSource: v.replace(/\/$/, '') || undefined }) },
  tools: { get: (c) => (c.tools === false ? 'off' : 'on'), set: (v) => ({ tools: /^(on|true|1|yes)$/i.test(v) }), restart: true },
  mcp: { get: (c) => (c.mcp === false ? 'off' : 'on'), set: (v) => ({ mcp: /^(on|true|1|yes)$/i.test(v) }), restart: true },
  admin: { get: (c) => (c.admin === false ? 'off' : 'on'), set: (v) => ({ admin: /^(on|true|1|yes)$/i.test(v) }), restart: true },
  // Coding sessions started from the app on this computer (contracts section 36): off unless turned on here. Read
  // while running, so no restart; Core cannot change it.
  sessions: { get: (c) => (c.sessions === true ? 'on' : 'off'), set: (v) => ({ sessions: /^(on|true|1|yes)$/i.test(v) }) },
  // Phase 18: the AI's own browser (on by default with tools), its window, and desktop computer use (off unless
  // turned on here; Core can turn it off, never on). Read while running, so no restart.
  browser: { get: (c) => (c.browser === false ? 'off' : 'on'), set: (v) => ({ browser: /^(on|true|1|yes)$/i.test(v) }) },
  // auto (the default): the window shows on the computer Teknik Core runs on, hidden elsewhere; on or off overrides.
  'browser-window': { get: (c) => (c.browserWindow === true ? 'on' : c.browserWindow === false ? 'off' : 'auto'), set: (v) => ({ browserWindow: /^auto$/i.test(v) ? null : /^(on|true|1|yes)$/i.test(v) }) },
  'computer-use': { get: (c) => (c.computerUse === true ? 'on' : 'off'), set: (v) => ({ computerUse: /^(on|true|1|yes)$/i.test(v) }) },
  'models-dir': { get: () => common.paths().models },
};
function settingsGet() { const c = common.readConfig(); return Object.fromEntries(Object.entries(SETTINGS).map(([k, s]) => [k, s.get(c) ?? ''])); }
async function settingsSet(key, value, opts = {}) {
  const s = SETTINGS[key]; if (!s) throw new Error(`unknown setting ${key}; one of: ${Object.keys(SETTINGS).join(', ')}`);
  if (key === 'models-dir') return moveModels(value, opts);
  common.writeConfig(s.set(String(value)));
  if (s.restart) restartEngine();
  return { [key]: s.get(common.readConfig()) };
}

const fileSha = (f) => new Promise((resolve, reject) => { const h = crypto.createHash('sha256'); fs.createReadStream(f).on('data', (d) => h.update(d)).on('end', () => resolve(h.digest('hex'))).on('error', reject); });
function walk(dir, base = dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const p = path.join(dir, e.name); if (e.isDirectory()) walk(p, base, out); else if (e.isFile()) out.push(path.relative(base, p)); }
  return out;
}
// Copy every file, check each copy (size + sha256), then switch; the old folder is only deleted on request.
async function moveModels(target, { deleteOld = false } = {}) {
  const from = common.paths().models; const to = path.resolve(common.expandHome(String(target)));
  if (to === from) return { moved: false, modelsDir: to };
  if (to.startsWith(`${from}${path.sep}`)) throw new Error('the new folder cannot be inside the current one');
  fs.mkdirSync(to, { recursive: true });
  const files = walk(from).filter((f) => !f.endsWith('.part'));
  const need = files.reduce((n, f) => n + fs.statSync(path.join(from, f)).size, 0);
  const s = fs.statfsSync(to); if (s.bavail * s.bsize < need) throw new Error(`not enough space: need ${common.fmtGB(need)}, ${common.fmtGB(s.bavail * s.bsize)} free in ${to}`);
  let i = 0;
  for (const f of files) {
    const a = path.join(from, f); const b = path.join(to, f); fs.mkdirSync(path.dirname(b), { recursive: true });
    fs.copyFileSync(a, b);
    if (fs.statSync(a).size !== fs.statSync(b).size || await fileSha(a) !== await fileSha(b)) throw new Error(`copy check failed for ${f}; nothing was switched`);
    i += 1; if (process.stdout.isTTY) process.stdout.write(`\r  copied ${i} of ${files.length} files`);
  }
  if (process.stdout.isTTY) process.stdout.write('\n');
  const before = common.readConfig().modelsDir;
  common.writeConfig({ modelsDir: to });
  const ex = common.paths().extrasYaml; try { const y = fs.readFileSync(ex, 'utf8'); fs.writeFileSync(ex, y.split(from).join(to)); } catch { /* no extras */ }
  const r = await common.applyConfig().catch((e) => ({ ok: false, error: e.message }));
  if (r.ok === false) {
    common.writeConfig({ modelsDir: before }); try { const y = fs.readFileSync(ex, 'utf8'); fs.writeFileSync(ex, y.split(to).join(from)); } catch { /* no extras */ }
    await common.applyConfig().catch(() => null);
    throw new Error(`the model server did not start from the new folder, so nothing changed (${r.error || r.reason || 'unknown'}); the copies in ${to} can be deleted`);
  }
  if (deleteOld) fs.rmSync(from, { recursive: true, force: true });
  return { moved: true, modelsDir: to, files: files.length, oldKept: !deleteOld ? from : null };
}

// ---------- uninstall ----------
function uninstall({ keepModels = true, keepConfig = false } = {}) {
  const p = common.paths(); const removed = [];
  for (const w of ['engine', 'swap']) { try { common.service('stop', w); } catch { /* not running */ } try { common.service('disable', w); } catch { /* not enabled */ } }
  const ud = path.join(os.homedir(), '.config', 'systemd', 'user');
  for (const u of ['teknik-core.service', 'teknik-engine.service', 'teknik-llama-swap.service', 'teknik-node.service']) { const f = path.join(ud, u); if (fs.existsSync(f)) { fs.rmSync(f); removed.push(f); } }
  if (!process.env.TEKNIK_FAKE_SERVICES) { try { execFileSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'ignore' }); } catch { /* no systemd */ } }
  for (const w of ['teknik-core', 'teknik-engine']) { const wrap = path.join(os.homedir(), '.local', 'bin', w); if (fs.existsSync(wrap)) { fs.rmSync(wrap); removed.push(wrap); } }
  const models = path.resolve(p.models); let keptCore = null;
  // Everything in the Engine's home except the models folder (when kept) and the database of `teknik-core serve`
  // (core-here: chats, memories and accounts are never deleted by an uninstall).
  if (fs.existsSync(p.home)) {
    for (const e of fs.readdirSync(p.home)) {
      const full = path.join(p.home, e);
      if (e === 'core-here') { keptCore = full; continue; }
      if (keepModels && (full === models || models.startsWith(`${full}${path.sep}`))) continue;
      fs.rmSync(full, { recursive: true, force: true }); removed.push(full);
    }
    if (!keepModels && models.startsWith(p.home) === false && fs.existsSync(models)) { fs.rmSync(models, { recursive: true, force: true }); removed.push(models); }
  }
  if (!keepConfig && fs.existsSync(p.config)) { fs.rmSync(p.config, { recursive: true, force: true }); removed.push(p.config); }
  return { removed, keptModels: keepModels ? models : null, keptConfig: keepConfig ? p.config : null, keptCore };
}

// `teknik-core reset`: start over on this computer. Stops the model server, deletes every model Teknik downloaded (files
// of models found in your own folders are only forgotten), the add-ons' files in the models folder, and the model
// roles and tuning; with keepConversations false also the database of `teknik-core serve` (core-here: conversations,
// Crew, memories). Only Teknik's own folders are touched; settings (engine.json) and the program stay.
// -> {removedModels, freed, conversations, kept}
function reset({ keepConversations = true } = {}) {
  const p = common.paths();
  try { common.service('stop', 'swap'); } catch { /* not running */ }
  const st = common.store(); st.rescan();
  const removedModels = []; const kept = []; let freed = 0;
  for (const e of st.list()) {
    if (e.locations) kept.push(e.name);
    try { const r = st.remove(e.id, { force: true }); freed += r.freed || 0; removedModels.push(e.id); } catch { /* gone */ }
  }
  const own = path.resolve(p.models);
  for (const d of ['whisper', 'image', 'kokoro']) { const full = path.join(own, d); if (fs.existsSync(full)) { freed += dirBytes(full); fs.rmSync(full, { recursive: true, force: true }); } }
  let conversations = false;
  const core = path.join(p.home, 'core-here');
  if (!keepConversations && fs.existsSync(core) && core.startsWith(path.resolve(p.home) + path.sep)) { fs.rmSync(core, { recursive: true, force: true }); conversations = true; }
  return { removedModels, freed, conversations, kept };
}
function dirBytes(d) { let n = 0; try { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const f = path.join(d, e.name); n += e.isDirectory() ? dirBytes(f) : (() => { try { return fs.statSync(f).size; } catch { return 0; } })(); } } catch { /* none */ } return n; }

module.exports = { reset, writeExtras, componentsState, addComponent, removeComponent, switchBackend, pair, settingsGet, settingsSet, moveModels, uninstall, IMAGE_MODELS };
