'use strict';
// Coding sessions started from the app (docs/contracts.md section 36, WP-R6). Teknik Core sends
//   {t:'session_start', id, root, path, core, key, prompt, instructions?, mode}   and   {t:'session_stop', id}
// and this module answers {t:'session_started', id, live_id} | {t:'session_failed', id, message, code}, then
// {t:'session_ended', id, code} when the session's process exits.
//
// Off unless this computer turned it on: engine.json `sessions: true` (`teknik-core settings set sessions on`). Core
// cannot turn it on. The folder is a root this computer allows (section 34) and must be writable.
// A session is `teknik code --headless --share=full <folder>`: OpenCode with no terminal, shared live with the Core
// (section 35). TEKNIK_CORE and TEKNIK_API_KEY (the short-lived key Core minted for this session) are only in the
// child's environment: never on disk, never in argv. At most 3 run at once. The child prints {"live_id":".."} as its
// first stdout line once it is shared.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFile } = require('child_process');
const { computeRoots, resolveRel } = require('./files');

const MAX = 3;
const ID = /^[\w-]{1,64}$/;
const KEY = /^tk_[\w-]{8,200}$/;
const STOP_GRACE_MS = 5000;
const PROBE_TTL_MS = 10 * 60 * 1000;
// Never handed to a session: this computer's own link to the Core.
const DROP_ENV = ['TEKNIK_ENGINE_TOKEN', 'TEKNIK_NODE_TOKEN', 'TEKNIK_PROFILE', 'TEKNIK_PLUGIN_OPTIONS', 'OPENCODE_PASSWORD', 'OPENCODE_SERVER_PASSWORD', 'TEKNIK_SESSION_PROMPT'];

const isExe = (f) => { try { fs.accessSync(f, fs.constants.X_OK); return fs.statSync(f).isFile(); } catch { return false; } };
// The `teknik` command: TEKNIK_SESSIONS_TEKNIK_BIN, else on PATH, else ~/.local/bin/teknik (where its installer puts it).
function findTeknik(env = process.env) {
  if (env.TEKNIK_SESSIONS_TEKNIK_BIN) return isExe(env.TEKNIK_SESSIONS_TEKNIK_BIN) ? env.TEKNIK_SESSIONS_TEKNIK_BIN : null;
  const names = process.platform === 'win32' ? ['teknik.cmd', 'teknik.exe'] : ['teknik'];
  for (const dir of String(env.PATH || '').split(path.delimiter).filter(Boolean)) {
    for (const n of names) if (isExe(path.join(dir, n))) return path.join(dir, n);
  }
  const home = path.join(env.HOME || os.homedir(), '.local', 'bin', 'teknik');
  return isExe(home) ? home : null;
}

// `teknik code --headless --probe` prints {"teknik":"<version>","opencode":"<version>"|null}.
function probe(bin, env) {
  return new Promise((resolve) => {
    if (!bin) { resolve({ teknik: null, opencode: null }); return; }
    execFile(bin, ['code', '--headless', '--probe'], { env, timeout: 30000, windowsHide: true }, (err, stdout) => {
      let j = null;
      try { j = JSON.parse(String(stdout || '').trim().split('\n').pop()); } catch { /* not JSON */ }
      const v = (x) => (typeof x === 'string' && x.trim() ? x.trim().slice(0, 40) : null);
      resolve(j && typeof j === 'object' ? { teknik: v(j.teknik), opencode: v(j.opencode) } : { teknik: null, opencode: null });
    });
  });
}

// opts: {send(frame), wsReal, getFolders(), isOn(), coreUrl(), env, teknikBin, log, max}
function createSessions(opts) {
  const send = opts.send;
  const log = opts.log || (() => {});
  const env0 = opts.env || process.env;
  const max = opts.max || MAX;
  const isOn = () => { try { return opts.isOn() === true; } catch { return false; } };
  const running = new Map(); // id -> {child, started, stopping, killTimer}
  let probed = { at: 0, teknik: null, opencode: null, bin: null };

  const binNow = () => (opts.teknikBin !== undefined ? opts.teknikBin : findTeknik(env0));

  // What hello announces: {on, opencode, teknik}. Versions are only looked up while sessions are on.
  function capability() { return { on: isOn(), opencode: isOn() ? probed.opencode : null, teknik: isOn() ? probed.teknik : null }; }
  async function refresh({ force = false } = {}) {
    if (!isOn()) return capability();
    const bin = binNow();
    if (force || bin !== probed.bin || Date.now() - probed.at > PROBE_TTL_MS || !probed.teknik || !probed.opencode) {
      const r = await probe(bin, env0);
      probed = { at: Date.now(), bin, ...r };
    }
    return capability();
  }

  const failed = (id, code, message) => send({ t: 'session_failed', id, code, message });

  function start(msg) {
    const id = String(msg.id || '');
    if (!ID.test(id)) return;
    if (running.has(id)) return;
    if (!isOn()) { failed(id, 'sessions_off', 'Coding sessions are turned off on this computer (teknik-core settings set sessions on).'); return; }
    if (running.size >= max) { failed(id, 'too_many_sessions', `This computer already runs ${running.size} coding sessions; stop one first.`); return; }
    const key = String(msg.key || '');
    if (!KEY.test(key)) { failed(id, 'bad_args', 'the session key is missing'); return; }
    let core = '';
    try { const u = new URL(String((opts.coreUrl && opts.coreUrl()) || msg.core || '')); if (u.protocol === 'http:' || u.protocol === 'https:') core = u.origin + u.pathname.replace(/\/+$/, ''); } catch { /* none */ }
    if (!core) { failed(id, 'bad_args', 'no Teknik Core address for the session'); return; }
    // The folder: a root this computer allows, writable, and an existing folder inside it.
    let cwd;
    try {
      let folders = []; try { folders = opts.getFolders() || []; } catch { /* workspace only */ }
      const root = computeRoots(opts.wsReal, folders).find((r) => r.id === msg.root);
      if (!root) { failed(id, 'no_root', `this computer has no folder "${String(msg.root || '')}"`); return; }
      if (!root.write) { failed(id, 'read_only', `${root.label} is read-only on this computer`); return; }
      cwd = resolveRel(root.real, typeof msg.path === 'string' ? msg.path : '', { mustExist: true });
      if (!fs.statSync(cwd).isDirectory()) { failed(id, 'bad_args', 'that is not a folder'); return; }
    } catch (e) { failed(id, e.code && /^[a-z_]+$/.test(e.code) ? e.code : 'failed', e.message); return; }
    const bin = binNow();
    if (!bin) { failed(id, 'sessions_off', 'The teknik command is not installed on this computer.'); return; }

    const env = { ...env0 };
    for (const k of DROP_ENV) delete env[k];
    env.TEKNIK_CORE = core;
    env.TEKNIK_API_KEY = key;
    if (typeof msg.prompt === 'string' && msg.prompt.trim()) env.TEKNIK_SESSION_PROMPT = msg.prompt.slice(0, 32 * 1024);
    // The owner's custom instructions (the session key cannot read the settings): `--headless` merges
    // TEKNIK_PLUGIN_OPTIONS into the Teknik plugin's options, which adds them to the session's context.
    if (typeof msg.instructions === 'string' && msg.instructions.trim()) env.TEKNIK_PLUGIN_OPTIONS = JSON.stringify({ instructions: msg.instructions.slice(0, 8000) });
    let child;
    try { child = spawn(bin, ['code', '--headless', '--share=full', cwd], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }); } catch (e) { failed(id, 'failed', `could not start teknik: ${e.message}`); return; }
    const p = { child, started: false, stopping: false, killTimer: null, out: '', err: '' };
    running.set(id, p);
    log(`session ${id} starting in ${cwd}`);
    const startTimer = setTimeout(() => { if (!p.started) { failed(id, 'timeout', 'the session did not start in time'); p.started = null; stop(id); } }, Number(env0.TEKNIK_SESSION_CHILD_TIMEOUT_MS) || 55000);
    child.stdout.on('data', (d) => {
      if (p.started !== false) return;
      p.out += d.toString('utf8');
      const nl = p.out.indexOf('\n');
      if (nl < 0) { if (p.out.length > 64 * 1024) p.out = ''; return; }
      let j = null; try { j = JSON.parse(p.out.slice(0, nl)); } catch { /* not the line */ }
      if (j && typeof j.live_id === 'string' && j.live_id) {
        p.started = true; clearTimeout(startTimer);
        log(`session ${id} shared as ${j.live_id}`);
        send({ t: 'session_started', id, live_id: j.live_id.slice(0, 64) });
      } else p.out = p.out.slice(nl + 1);
    });
    child.stderr.on('data', (d) => { p.err = (p.err + d.toString('utf8')).slice(-4000); });
    child.on('error', (e) => { clearTimeout(startTimer); if (!running.has(id)) return; running.delete(id); if (p.started === false) failed(id, 'failed', `could not start teknik: ${e.code || e.message}`); });
    child.on('exit', (code, signal) => {
      clearTimeout(startTimer); clearTimeout(p.killTimer);
      if (!running.has(id)) return;
      running.delete(id);
      log(`session ${id} ended (${code === null ? signal : code})`);
      if (p.started === false) {
        const why = p.err.trim().split('\n').filter(Boolean).slice(-3).join(' ').slice(0, 1000);
        failed(id, 'failed', why || `teknik code ended (${code === null ? signal : code}) before the session was shared`);
      } else if (p.started === true) send({ t: 'session_ended', id, code: code === null ? null : code });
    });
  }

  function stop(id) {
    const p = running.get(String(id || ''));
    if (!p || p.stopping) return;
    p.stopping = true;
    try { p.child.kill('SIGTERM'); } catch { /* gone */ }
    p.killTimer = setTimeout(() => { try { p.child.kill('SIGKILL'); } catch { /* gone */ } }, STOP_GRACE_MS);
    if (p.killTimer.unref) p.killTimer.unref();
  }
  function stopAll() { for (const id of [...running.keys()]) stop(id); }

  function onFrame(msg) {
    if (msg.t === 'session_start') start(msg);
    else if (msg.t === 'session_stop') stop(msg.id);
  }

  return { capability, refresh, onFrame, start, stop, stopAll, running: () => [...running.keys()] };
}

// The switch in engine.json (`sessions: true`), read on each use so a change needs no restart.
function switchFrom(cfgFile, fallback = false) {
  return () => {
    if (!cfgFile) return fallback === true;
    try { return JSON.parse(fs.readFileSync(cfgFile, 'utf8')).sessions === true; } catch { return false; }
  };
}

module.exports = { createSessions, switchFrom, findTeknik, probe, MAX };
