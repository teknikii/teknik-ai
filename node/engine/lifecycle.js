'use strict';
// Engine lifecycle operations that are safe to run remotely (from Teknik Core) and from the CLI:
// status, model-server start/stop/restart, autostart, logs, doctor (+ safe fixes), bench, bug report,
// and updates (the Engine and its components). They register into the admin op registry (admin.js).
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const { execFileSync } = require('child_process');
const common = require('./common');
const update = require('./update');
const admin = require('./admin');

// The running Engine tells us about its link to Core (set by teknik-engine.js startNode).
let link = () => null;
function setLink(fn) { link = typeof fn === 'function' ? fn : () => null; }

function run(cmd, args, opts = {}) {
  try { return { ok: true, out: execFileSync(cmd, args, { encoding: 'utf8', timeout: opts.timeout || 15000, stdio: ['ignore', 'pipe', 'pipe'] }) }; }
  catch (e) { return { ok: false, out: `${e.stdout || ''}${e.stderr || ''}`, stdout: String(e.stdout || ''), code: e.status, missing: e.code === 'ENOENT' }; }
}
const readNum = (f) => { try { return Number(fs.readFileSync(f, 'utf8').trim()); } catch { return null; } };
const backendUrl = () => (common.readConfig().backend || 'http://127.0.0.1:8080').replace(/\/$/, '');

// ---------- secrets never leave the computer ----------
function redact(text) {
  return String(text || '')
    .replace(/\b(tn|tk|tke)_[A-Za-z0-9_-]{8,}/g, '$1_[redacted]')
    .replace(/\bhf_[A-Za-z0-9]{8,}/g, 'hf_[redacted]')
    .replace(/(Bearer\s+)[^\s"']+/gi, '$1[redacted]')
    .replace(/("?(?:token|hfToken|hf_token|password|secret|api[_-]?key|key)"?\s*[:=]\s*"?)[^"\s,}]+/gi, '$1[redacted]');
}

// ---------- status ----------
function gpuLive() {
  const out = { vendor: null, name: null, vramTotal: null, vramUsed: null, busyPercent: null, tempC: null, powerW: null };
  try {
    for (const card of fs.readdirSync('/sys/class/drm').filter((n) => /^card\d+$/.test(n))) {
      const dev = `/sys/class/drm/${card}/device`;
      const total = readNum(`${dev}/mem_info_vram_total`); if (!total || (out.vramTotal && total <= out.vramTotal)) continue;
      out.vendor = 'amd'; out.vramTotal = total; out.vramUsed = readNum(`${dev}/mem_info_vram_used`); out.busyPercent = readNum(`${dev}/gpu_busy_percent`);
      try { out.name = fs.readFileSync(`${dev}/product_name`, 'utf8').trim(); } catch { out.name = common.hardware().gpu; }
      try {
        const hw = fs.readdirSync(`${dev}/hwmon`)[0];
        const t = readNum(`${dev}/hwmon/${hw}/temp2_input`) || readNum(`${dev}/hwmon/${hw}/temp1_input`); if (t) out.tempC = Math.round(t / 1000);
        const p = readNum(`${dev}/hwmon/${hw}/power1_average`) || readNum(`${dev}/hwmon/${hw}/power1_input`); if (p) out.powerW = Math.round(p / 1e6);
      } catch { /* no hwmon */ }
    }
  } catch { /* not linux */ }
  if (!out.vendor) {
    const r = run('nvidia-smi', ['--query-gpu=name,memory.total,memory.used,utilization.gpu,temperature.gpu,power.draw', '--format=csv,noheader,nounits'], { timeout: 5000 });
    if (r.ok) {
      const [name, tot, used, util, temp, pw] = r.out.split('\n')[0].split(',').map((s) => s.trim());
      Object.assign(out, { vendor: 'nvidia', name, vramTotal: Number(tot) * 1048576, vramUsed: Number(used) * 1048576, busyPercent: Number(util), tempC: Number(temp), powerW: Math.round(Number(pw)) || null });
    }
  }
  return out;
}
function cpuTemp() {
  try {
    for (const h of fs.readdirSync('/sys/class/hwmon')) {
      const name = fs.readFileSync(`/sys/class/hwmon/${h}/name`, 'utf8').trim();
      if (/k10temp|coretemp|zenpower|cpu_thermal/.test(name)) { const t = readNum(`/sys/class/hwmon/${h}/temp1_input`); if (t) return Math.round(t / 1000); }
    }
  } catch { /* none */ }
  return null;
}
function serviceState(which) {
  if (process.env.TEKNIK_FAKE_SERVICES && !process.env.TEKNIK_REAL_SYSTEMCTL) return 'active';
  const r = run('systemctl', ['--user', 'is-active', common.SERVICES[which]], { timeout: 5000 });
  const word = (r.ok ? r.out : r.stdout || '').trim().split('\n')[0];
  if (r.missing || /bus|No medium|not been booted/i.test(r.out || '') && !word) return 'no-systemd';
  return word || 'unknown';
}
async function serverHealthy() { return common.swapHealthy(backendUrl()); }

async function status() {
  const comps = {};
  for (const [name, c] of Object.entries(update.COMPONENTS)) comps[name] = c.installed() ? (c.current() || 'installed') : null;
  const l = link();
  return {
    engine: { version: update.installedVersion() || 'dev', selfUpdatable: update.selfUpdatable(), lastUpdate: update.readState() },
    components: comps, backend: update.backend(),
    services: { modelServer: serviceState('swap'), engine: serviceState('engine'), modelServerHealthy: await serverHealthy() },
    autostart: autostartState(),
    hardware: { gpu: gpuLive(), cpuTempC: cpuTemp(), ramTotal: os.totalmem(), ramFree: os.freemem(), loadAvg: os.loadavg()[0], cpus: os.cpus().length },
    core: l ? { url: l.core, connected: !!l.connected, since: l.since, lastError: l.lastError } : { url: common.readConfig().core || null, connected: null },
    host: os.hostname(), uptimeS: Math.round(os.uptime()),
  };
}

// ---------- services + autostart ----------
function swapControl(action) {
  if (!['start', 'stop', 'restart'].includes(action)) throw new Error('action must be start, stop or restart');
  common.service(action, 'swap');
  return { action, ok: true };
}
function autostartState() {
  if (process.env.TEKNIK_FAKE_SERVICES && !process.env.TEKNIK_REAL_SYSTEMCTL) {
    try { return /disable/.test(fs.readFileSync(process.env.TEKNIK_FAKE_SERVICES, 'utf8').split('\n').filter((l) => /able /.test(l)).pop() || '') ? 'disabled' : 'enabled'; } catch { return 'enabled'; }
  }
  const r = run('systemctl', ['--user', 'is-enabled', common.SERVICES.engine], { timeout: 5000 });
  const word = (r.ok ? r.out : r.stdout || '').trim().split('\n')[0];
  return word || (r.missing || /bus|No medium/i.test(r.out || '') ? 'no-systemd' : 'unknown');
}
function setAutostart(on) {
  for (const w of ['swap', 'engine']) common.service(on ? 'enable' : 'disable', w);
  return { autostart: on ? 'enabled' : 'disabled' };
}

// ---------- logs ----------
function logs({ unit = 'engine', lines = 200 } = {}) {
  const which = unit === 'swap' || unit === 'model-server' ? 'swap' : 'engine';
  const n = Math.min(Math.max(Number(lines) || 200, 10), 2000);
  let text;
  if (process.env.TEKNIK_FAKE_JOURNAL_DIR) { try { text = fs.readFileSync(path.join(process.env.TEKNIK_FAKE_JOURNAL_DIR, `${which}.log`), 'utf8').split('\n').slice(-n).join('\n'); } catch { text = ''; } }
  else {
    const r = run('journalctl', ['--user', '-u', common.SERVICES[which], '-n', String(n), '--no-pager', '-o', 'short-iso'], { timeout: 15000 });
    text = r.ok ? r.out : `could not read the log: ${r.missing ? 'journalctl is not available' : (r.out || 'unknown error').trim()}`;
  }
  return { unit: which, lines: redact(text).split('\n').filter((x) => x !== '') };
}

// ---------- doctor ----------
// Each check: {id, title, status:'ok'|'warn'|'fail', detail, fix (plain words), autofix (bool)}
async function doctor() {
  const cfg = common.readConfig(); const p = common.paths(); const checks = [];
  const add = (id, title, status, detail, fix = '', autofix = false) => checks.push({ id, title, status, detail, fix, autofix: status !== 'ok' && autofix });

  // GPU
  const be = update.backend();
  if (be === 'cpu') add('gpu', 'Graphics card', 'ok', 'Running on the CPU (llama.cpp CPU build).');
  else if (be === 'cuda' || be === 'rocm') {
    const r = be === 'cuda' ? run('nvidia-smi', ['-L']) : run('rocminfo', []);
    add('gpu', 'Graphics card', r.ok ? 'ok' : 'fail', r.ok ? `${be.toUpperCase()} sees: ${(r.out.match(/GPU \d+: ([^(\n]+)/) || r.out.match(/Marketing Name:\s*(.+)/) || [])[1] || 'a GPU'}`.trim() : `${be === 'cuda' ? 'nvidia-smi' : 'rocminfo'} did not find a GPU`,
      be === 'cuda' ? 'Install the NVIDIA driver, then reboot.' : 'Install ROCm for your distribution, or switch back with: teknik-core backend vulkan');
  } else {
    const r = run('vulkaninfo', ['--summary'], { timeout: 20000 });
    const names = r.ok ? [...r.out.matchAll(/deviceName\s*=\s*(.+)/g)].map((m) => m[1].trim()) : [];
    const real = names.filter((n) => !/llvmpipe|lavapipe|softpipe/i.test(n));
    if (r.missing) add('gpu', 'Graphics card', 'warn', 'vulkaninfo is not installed, so the GPU could not be checked.', 'Install vulkan-tools (pacman: vulkan-tools, apt: vulkan-tools, dnf: vulkan-tools).');
    else if (real.length) add('gpu', 'Graphics card', 'ok', `Vulkan sees: ${real.join(', ')}`);
    else add('gpu', 'Graphics card', 'fail', names.length ? `Vulkan only sees a software device (${names.join(', ')}); models will run on the CPU.` : 'Vulkan sees no GPU.',
      'Install the Mesa Vulkan driver for your GPU (AMD: vulkan-radeon on Arch, mesa-vulkan-drivers on Ubuntu/Fedora), then reboot.');
  }

  // Sandbox for Hands-on mode
  if (cfg.tools === false) add('sandbox', 'Sandbox for Hands-on mode', 'ok', 'Computer tools are turned off, so no sandbox is needed.');
  else {
    const bw = run('bwrap', ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', 'true'], { timeout: 10000 });
    const userns = readNum('/proc/sys/kernel/apparmor_restrict_unprivileged_userns');
    if (bw.ok) add('sandbox', 'Sandbox for Hands-on mode', 'ok', 'bubblewrap works: commands run sandboxed in your workspace.');
    else if (bw.missing) add('sandbox', 'Sandbox for Hands-on mode', 'fail', 'bubblewrap is not installed, so Hands-on commands run without a sandbox.', 'Install it: teknik-core components add sandbox (or your package manager: bubblewrap).');
    else add('sandbox', 'Sandbox for Hands-on mode', 'fail', `bubblewrap is installed but cannot start${userns === 1 ? ' (AppArmor blocks user namespaces)' : ''}.`,
      userns === 1 ? 'Allow it with an AppArmor profile: teknik-core components add sandbox' : `bubblewrap said: ${(bw.out || '').trim().slice(0, 200)}`);
  }

  // Services
  const sw = serviceState('swap'); const en = serviceState('engine');
  if (sw === 'no-systemd') add('services', 'Background services', 'warn', 'systemd user services are not available here.', 'Start the model server and Teknik Core yourself, or use Teknik Core for your computer.');
  else add('services', 'Background services', sw === 'active' && (en === 'active' || link()) ? 'ok' : 'fail', `model server: ${sw}, Teknik Core: ${link() ? 'running' : en}`, 'Restart them (autofix), or check the logs.', true);

  // Model server answers
  const healthy = await serverHealthy();
  if (healthy) add('server', 'Model server', 'ok', `${backendUrl()} answers.`);
  else {
    const u = new URL(backendUrl()); const busy = await portOpen(u.hostname, Number(u.port) || 80);
    add('server', 'Model server', 'fail', busy ? `Something is listening on port ${u.port}, but it is not the Teknik model server.` : `Nothing answers on ${backendUrl()}.`,
      busy ? `Another program uses port ${u.port}: stop it, or change the port with: teknik-core settings set backend http://127.0.0.1:<port>` : 'Restart the model server (autofix).', !busy);
  }

  // llama-swap config
  if (!fs.existsSync(p.swapConfig)) add('config', 'Model server settings', 'fail', 'llama-swap.yaml is missing.', 'Write it again (autofix).', true);
  else {
    const bin = path.join(p.home, 'bin', 'llama-swap');
    const v = fs.existsSync(bin) ? run(bin, ['-config', p.swapConfig, '-validate'], { timeout: 15000 }) : { ok: true, out: '' };
    add('config', 'Model server settings', v.ok ? 'ok' : 'fail', v.ok ? 'llama-swap.yaml is valid.' : `llama-swap rejects the settings: ${(v.out || '').trim().slice(0, 300)}`, 'Write them again from your models (autofix).', true);
  }

  // Models present
  try {
    const st = common.store(); const list = st.list(); const roles = st.roles();
    const missing = list.filter((e) => e.present === false);
    const emptyRoles = ['main'].filter((r) => !roles[r]);
    if (!list.length) add('models', 'Models', 'warn', 'No models are installed.', 'Add one: teknik-core models, or from Teknik: Settings > Computers.');
    else if (missing.length) add('models', 'Models', 'fail', `Files are missing for: ${missing.map((e) => e.name).join(', ')}`, 'Download them again from Teknik (Settings > Computers > Replace) or delete them.');
    else add('models', 'Models', emptyRoles.length ? 'warn' : 'ok', `${list.length} installed${emptyRoles.length ? ', but no Main model is chosen' : ''}.`, emptyRoles.length ? 'Pick a Main model: teknik-core models' : '');
  } catch (e) { add('models', 'Models', 'warn', `Could not read the model list: ${e.message}`); }

  // Disk
  try {
    const s = fs.statfsSync(p.models); const free = s.bavail * s.bsize;
    add('disk', 'Disk space', free < 5e9 ? 'fail' : free < 20e9 ? 'warn' : 'ok', `${common.fmtGB(free)} free where the models live (${p.models}).`, free < 20e9 ? 'Delete unused models, or move them: teknik-core settings set models-dir /path/on/a/bigger/disk' : '');
  } catch { add('disk', 'Disk space', 'warn', 'Could not read free disk space.'); }

  // Core
  if (!cfg.token) add('core', 'Teknik Core connection', 'ok', 'Not joined to a Teknik Core. The models run on this computer only.', 'To use them from other devices, join a Teknik Core: teknik-core pair <code> --core https://your-core (make the code in Teknik: Settings > Install).');
  else {
    const l = link();
    let ok = l ? !!l.connected : false; let detail = l && l.connected ? `Connected to ${l.core}.` : '';
    if (!ok) {
      try { const r = await fetch(`${(cfg.core || '').replace(/\/$/, '')}/health`, { signal: AbortSignal.timeout(5000) }); ok = r.ok; detail = ok ? `${cfg.core} answers${l ? ', reconnecting' : ''}.` : `${cfg.core} answered HTTP ${r.status}.`; }
      catch (e) { detail = `Cannot reach ${cfg.core}: ${e.cause ? e.cause.code || e.cause.message : e.message}`; }
    }
    add('core', 'Teknik Core connection', ok ? 'ok' : 'fail', detail, ok ? '' : 'Check the internet connection and the Core address in ~/.config/teknik/engine.json.' + (l && l.lastError ? ` Last error: ${l.lastError}` : ''));
  }
  const worst = checks.some((c) => c.status === 'fail') ? 'fail' : checks.some((c) => c.status === 'warn') ? 'warn' : 'ok';
  return { status: worst, checks, at: new Date().toISOString() };
}
function portOpen(host, port) {
  return new Promise((resolve) => { const s = net.connect({ host, port, timeout: 2000 }, () => { s.destroy(); resolve(true); }); s.on('error', () => resolve(false)); s.on('timeout', () => { s.destroy(); resolve(false); }); });
}
// Only fixes that cannot lose anything.
async function doctorFix(id) {
  if (id === 'services') { common.service('restart', 'swap'); return { fixed: id, did: 'restarted the model server' }; }
  if (id === 'server') { common.service('restart', 'swap'); return { fixed: id, did: 'restarted the model server' }; }
  if (id === 'config') { const r = await common.applyConfig(); return { fixed: id, did: 'wrote the model server settings again and restarted it', ok: r.ok !== false }; }
  throw new Error(`there is no automatic fix for ${id}; follow the advice in the check`);
}

// ---------- bench ----------
const BENCH_PROMPT = 'Write one short paragraph about why the ocean is salty.';
const benchFile = () => path.join(common.paths().config, 'bench.json');
async function bench({ roles, onProgress } = {}) {
  const st = common.store(); const assigned = st.roles(); const results = [];
  const want = (roles && roles.length ? roles : ['main', 'coder', 'fast']).filter((r) => assigned[r]);
  let i = 0;
  for (const role of want) {
    const entry = st.list().find((e) => e.id === assigned[role]);
    const one = async () => {
      const t0 = Date.now();
      const r = await fetch(`${backendUrl()}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(10 * 60 * 1000),
        body: JSON.stringify({ model: role, messages: [{ role: 'user', content: BENCH_PROMPT }], max_tokens: 128, temperature: 0, stream: false }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error((j.error && (j.error.message || j.error)) || `HTTP ${r.status}`);
      const secs = (Date.now() - t0) / 1000; const toks = (j.usage && j.usage.completion_tokens) || 0;
      const t = j.timings || {};
      return { secs, tokens: toks, genTps: t.predicted_per_second || (toks && secs ? toks / secs : null), promptTps: t.prompt_per_second || null };
    };
    try {
      const first = await one(); // includes loading the model into memory
      const second = await one();
      const res = { role, model: entry ? entry.name : assigned[role], loadS: Math.max(0, Math.round((first.secs - second.secs) * 10) / 10), tokensPerSecond: second.genTps ? Math.round(second.genTps * 10) / 10 : null,
        promptTokensPerSecond: second.promptTps ? Math.round(second.promptTps) : null, fit: entry && entry.tuning ? entry.tuning.fit : null };
      res.advice = advise(res, entry);
      results.push(res);
    } catch (e) { results.push({ role, model: entry ? entry.name : assigned[role], error: e.message }); }
    i += 1; if (onProgress) onProgress({ done: i, total: want.length });
  }
  const out = { at: new Date().toISOString(), prompt: BENCH_PROMPT, results };
  try { fs.writeFileSync(benchFile(), JSON.stringify(out, null, 2)); } catch { /* read-only config */ }
  return out;
}
function advise(r, entry) {
  const tps = r.tokensPerSecond; if (tps === null) return '';
  const t = (entry && entry.tuning) || {};
  if (tps < 5) return 'Very slow: this model is too big for this computer. Pick a smaller quantization or model (Replace).';
  if (t.fit === 'gpu_ram' && tps < 15) return `Part of the model runs from RAM. If you have spare GPU memory, lower "MoE layers in RAM" (now ${t.nCpuMoe}) in Edit, or press Auto.`;
  if (t.fit === 'gpu' && tps < 20) return 'Slower than expected for a model that fits on the GPU: run the doctor to check the GPU is used.';
  return tps >= 40 ? 'Fast.' : 'Good.';
}
function benchResults() { try { return JSON.parse(fs.readFileSync(benchFile(), 'utf8')); } catch { return null; } }

// ---------- bug report bundle ----------
async function bugReport() {
  const p = common.paths(); const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-report-')); const name = `teknik-bugreport-${stamp}`;
  const root = path.join(dir, name); fs.mkdirSync(root);
  const w = (f, v) => fs.writeFileSync(path.join(root, f), typeof v === 'string' ? redact(v) : redact(JSON.stringify(v, null, 2)));
  w('status.json', await status().catch((e) => ({ error: e.message })));
  w('doctor.json', await doctor().catch((e) => ({ error: e.message })));
  w('engine.json', common.readConfig());
  for (const f of [p.swapConfig, p.extrasYaml, p.extrasJson, update.stateFile(), benchFile()]) { try { w(path.basename(f), fs.readFileSync(f, 'utf8')); } catch { /* not there */ } }
  try { w('models.json', { models: common.store().list().map((e) => ({ id: e.id, name: e.name, repo: e.repo, quant: e.quant, size: e.size, present: e.present, roles: e.roles, tuning: e.tuning })), roles: common.store().roles() }); } catch { /* no store */ }
  w('engine.log', logs({ unit: 'engine', lines: 500 }).lines.join('\n'));
  w('model-server.log', logs({ unit: 'swap', lines: 500 }).lines.join('\n'));
  w('system.txt', [`os: ${os.type()} ${os.release()} ${os.arch()}`, `cpus: ${os.cpus().length} x ${(os.cpus()[0] || {}).model}`, `ram: ${common.fmtGB(os.totalmem())}`, `node: ${process.version}`].join('\n'));
  const outDir = path.join(p.home, 'reports'); fs.mkdirSync(outDir, { recursive: true });
  const file = path.join(outDir, `${name}.tar.gz`);
  execFileSync('tar', ['-czf', file, '-C', dir, name], { timeout: 60000 });
  fs.rmSync(dir, { recursive: true, force: true });
  const buf = fs.readFileSync(file);
  return { file, name: `${name}.tar.gz`, size: buf.length, base64: buf.length <= 5 * 1024 * 1024 ? buf.toString('base64') : null };
}

// ---------- register remote-safe ops ----------
const R = admin.registerOp;
R('engine.status', async () => status(), { describe: 'versions, services, GPU, memory, temperatures and the Core link' });
R('swap.start', async () => swapControl('start'), { destructive: true, describe: 'start the model server' });
R('swap.stop', async () => swapControl('stop'), { destructive: true, describe: 'stop the model server (frees GPU memory)' });
R('swap.restart', async () => swapControl('restart'), { destructive: true, describe: 'restart the model server' });
R('autostart.get', async () => ({ autostart: autostartState() }), { describe: 'does Teknik Core start when the computer starts' });
R('autostart.set', async (a) => setAutostart(a.on !== false), { destructive: true, describe: 'start Teknik Core with the computer, or not' });
R('logs.get', async (a) => logs(a), { describe: 'recent log lines (secrets removed)' });
R('doctor.run', async () => doctor(), { describe: 'check the GPU, sandbox, services, settings, models, disk and Core link' });
R('doctor.fix', async (a) => doctorFix(String(a.id || '')), { destructive: true, describe: 'apply a safe automatic fix for a doctor check' });
R('bench.run', async (a) => { const job = admin.startJob('bench.run', (progress) => bench({ roles: a.roles, onProgress: progress })); return { job: { id: job.id, status: job.status } }; },
  { destructive: true, describe: 'measure tokens per second for each role (loads the models)' });
R('bench.results', async () => benchResults() || { results: [] }, { describe: 'the last speed test' });
R('bugreport.create', async () => bugReport(), { describe: 'a .tar.gz with logs, settings and versions (secrets removed)' });
R('engine.update.check', async (a) => ({ engine: await update.checkEngine({ source: a.source }).catch((e) => ({ error: e.message, current: update.installedVersion(), updatable: update.selfUpdatable(), last: update.readState() })),
  components: a.components === false ? [] : await update.checkComponents() }), { describe: 'is a newer Teknik Core or component available' });
R('engine.update', async (a) => update.updateEngine({ source: a.source, force: !!a.force }), { destructive: true, describe: 'update Teknik Core from the Core it joined (rolls back if it does not reconnect)' });
R('engine.update.rollback', async () => update.rollbackEngine(), { destructive: true, describe: 'go back to the previous Teknik Core version' });
R('components.update', async (a) => {
  const names = a.name && a.name !== 'all' ? [String(a.name)] : Object.keys(update.COMPONENTS).filter((n) => update.COMPONENTS[n].installed());
  const job = admin.startJob('components.update', async (progress) => {
    const results = [];
    for (const n of names) {
      try { results.push(await update.updateComponent(n, { onProgress: progress })); } catch (e) { results.push({ name: n, updated: false, error: e.message }); }
    }
    return { results };
  });
  return { job: { id: job.id, status: job.status }, components: names };
}, { destructive: true, describe: 'update llama.cpp, llama-swap, whisper.cpp or stable-diffusion.cpp (rolls back if the model server does not come back)' });
R('components.rollback', async (a) => { const r = update.rollbackComponent(String(a.name || '')); await common.applyConfig().catch(() => null); return r; },
  { destructive: true, describe: 'go back to the previous version of a component' });

module.exports = { setLink, status, swapControl, autostartState, setAutostart, logs, doctor, doctorFix, bench, benchResults, bugReport, redact, advise };
