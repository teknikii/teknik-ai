#!/usr/bin/env node
'use strict';
// Teknik Engine (teknik-engine.js; old name teknik-node.js): runs on a computer with models. Dials OUT to Teknik Core
// over a WebSocket ("node" in the protocol) and
//  1. answers model requests using the local model server (llama-swap), and
//  2. runs PC tools (shell, read/write/list files) inside a workspace folder.
// No open ports needed. Protocol: docs/contracts.md section 10.
//
// Config: ~/.config/teknik/engine.json (old name node.json is still read)
//   {"core":"https://core.example.com","token":"tn_...","backend":"http://127.0.0.1:8080",
//    "name":"my-computer","workspace":"~/TeknikWork","tools":true,
//    "folders":[{"path":"~/src/app","label":"app","write":true}],   (more folders the app may open, section 34)
//    "browser":true, "browserWindow":false, "computerUse":false}     (Phase 18: the AI's browser, desktop control)
// There is no default Core: until this computer joins one, its models run locally only and nothing is dialed.
// or env TEKNIK_CORE / TEKNIK_ENGINE_TOKEN (or TEKNIK_NODE_TOKEN) / TEKNIK_BACKEND / TEKNIK_ENGINE_NAME (or TEKNIK_NODE_NAME)
//   / TEKNIK_WORKSPACE / TEKNIK_TOOLS; TEKNIK_ENGINE_CONFIG (or TEKNIK_NODE_CONFIG) points at a config file.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

// Stamped from package.json next to this file (the installer downloads both).
const VERSION = (() => { try { return require('./package.json').version; } catch { return 'dev'; } })();

// Only these paths may be called on the local backend.
const ALLOWED = [
  /^\/v1\/chat\/completions$/, /^\/v1\/completions$/, /^\/v1\/embeddings$/, /^\/v1\/models$/,
  /^\/v1\/audio\/transcriptions$/, /^\/v1\/audio\/speech$/, /^\/v1\/images\/generations$/,
  /^\/sdapi\/v1\/img2img$/, // edit_image + Image Studio edits (image-to-image)
  /^\/sdapi\/v1\/txt2img$/, // Image Studio: prompt, negative prompt, steps, guidance, seed
];
const FORWARD_HEADERS = ['content-type', 'accept'];
const TOOL_NAMES = ['pc_shell', 'pc_read_file', 'pc_write_file', 'pc_list_dir'];
// Phase 18 (docs/plans/browser-control.md): the AI's own browser (on with tools unless engine.json says browser:
// false) and desktop computer use (off unless engine.json says computerUse: true; Core can never turn it on).
const BROWSER_TOOLS = ['browser_open', 'browser_snapshot', 'browser_click', 'browser_type', 'browser_select', 'browser_scroll', 'browser_back', 'browser_screenshot', 'browser_tabs'];
const COMPUTER_TOOLS = ['computer_screenshot', 'computer_click', 'computer_type', 'computer_key', 'computer_scroll', 'computer_move'];
const SHELL_OUTPUT_CAP = 100 * 1024;
const READ_CAP = 200 * 1024;
const WRITE_CAP = 10 * 1024 * 1024;
const LIST_CAP = 500;

const log = (...a) => console.log(new Date().toISOString(), ...a);

// ---------- config ----------
function expandHome(p) { return p && p.startsWith('~') ? path.join(os.homedir(), p.slice(1)) : p; }

function loadConfig() {
  // engine.json is the current name; node.json (before the Teknik Engine rename) is still read.
  const dir = path.join(os.homedir(), '.config', 'teknik');
  const cfgFile = process.env.TEKNIK_ENGINE_CONFIG || process.env.TEKNIK_NODE_CONFIG
    || [path.join(dir, 'engine.json'), path.join(dir, 'node.json')].find((f) => fs.existsSync(f)) || path.join(dir, 'engine.json');
  const fileCfg = fs.existsSync(cfgFile) ? JSON.parse(fs.readFileSync(cfgFile, 'utf8')) : {};
  const toolsEnv = process.env.TEKNIK_TOOLS;
  return {
    cfgFile,
    core: String(process.env.TEKNIK_CORE || fileCfg.core || '').trim().replace(/\/$/, ''),
    token: process.env.TEKNIK_ENGINE_TOKEN || process.env.TEKNIK_NODE_TOKEN || fileCfg.token,
    backend: (process.env.TEKNIK_BACKEND || fileCfg.backend || 'http://127.0.0.1:8080').replace(/\/$/, ''),
    name: safeComputerName(process.env.TEKNIK_ENGINE_NAME || process.env.TEKNIK_NODE_NAME || fileCfg.name || os.hostname(), safeComputerName(os.hostname())),
    workspace: path.resolve(expandHome(process.env.TEKNIK_WORKSPACE || fileCfg.workspace || '~/TeknikWork')),
    tools: toolsEnv !== undefined ? !/^(0|false|no|off)$/i.test(toolsEnv) : fileCfg.tools !== false,
    sandbox: process.env.TEKNIK_SANDBOX || fileCfg.sandbox || 'auto', // auto | bwrap | none
    // Run stdio MCP servers that the owner configured in Core (Settings, Tools). "mcp": false turns it off.
    mcp: process.env.TEKNIK_MCP !== undefined ? !/^(0|false|no|off)$/i.test(process.env.TEKNIK_MCP) : fileCfg.mcp !== false,
    // Let Teknik Core manage models on this computer (owner only, confirm for changes). "admin": false turns it off.
    admin: process.env.TEKNIK_ENGINE_ADMIN !== undefined ? !/^(0|false|no|off)$/i.test(process.env.TEKNIK_ENGINE_ADMIN) : fileCfg.admin !== false,
    // Folders besides the workspace that the owner may open from the app (contracts section 34). Only this computer
    // edits the list (teknik-core settings folders add|rm|list); it is read again while running.
    folders: Array.isArray(fileCfg.folders) ? fileCfg.folders : [],
    browser: fileCfg.browser !== false,
    browserWindow: fileCfg.browserWindow === true ? true : fileCfg.browserWindow === false ? false : null, // null: auto
    computerUse: fileCfg.computerUse === true,
  };
}

// This engine runs on the computer its Teknik Core runs on (the desktop app's own Core, or an Engine next to its Core).
function isLocalEngine(cfg) { return cfg.local !== undefined ? cfg.local === true : isLoopback(cfg.core); }

// The Phase 18 switches, read from engine.json on every use (so a change applies without a restart). An engine with no
// config file (the desktop app) passes them in cfg.
function liveSwitches(cfg) {
  const tri = (v) => (v === true ? true : v === false ? false : null); // browserWindow null: auto (shown on Core's own computer)
  if (!cfg.cfgFile) return { browser: cfg.browser !== false, browserWindow: tri(cfg.browserWindow), computerUse: cfg.computerUse === true };
  try {
    const j = JSON.parse(fs.readFileSync(cfg.cfgFile, 'utf8'));
    return { browser: j.browser !== false, browserWindow: tri(j.browserWindow), computerUse: j.computerUse === true };
  } catch { return { browser: cfg.browser !== false, browserWindow: tri(cfg.browserWindow), computerUse: false }; }
}
function saveSwitch(cfg, key, value) {
  if (!cfg.cfgFile) { cfg[key] = value; return; }
  let j = {}; try { j = JSON.parse(fs.readFileSync(cfg.cfgFile, 'utf8')); } catch { /* new file */ }
  if (value === null) delete j[key]; else j[key] = value;
  fs.mkdirSync(path.dirname(cfg.cfgFile), { recursive: true });
  fs.writeFileSync(cfg.cfgFile, JSON.stringify(j, null, 2), { mode: 0o600 });
}
// A computer name Teknik Core accepts (contracts section 31): 1 to 80 letters, numbers, . _ @ -. The same rule as
// core/computer-name.js (an Engine is installed without core/; test/computer-name.test.js keeps the two equal).
function safeComputerName(raw, fallback = 'computer') {
  let s = String(raw == null ? '' : raw).replace(/\s*\(this computer\)\s*$/i, '');
  s = s.normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
  s = s.replace(/[^\w.@-]+/g, '-').replace(/-{2,}/g, '-').replace(/^[-.]+/, '').slice(0, 80).replace(/[-.]+$/, '');
  return /^[\w.@-]{1,80}$/.test(s) ? s : fallback;
}
const isLoopback = (u) => { try { return ['127.0.0.1', 'localhost', '[::1]', '::1'].includes(new URL(u).hostname); } catch { return false; } };

// ---------- stdio MCP servers (Phase 4) ----------
// Core sends {t:'mcp_start', id, command, args, env}; we spawn it (no shell) in the workspace folder and relay
// newline-delimited JSON-RPC both ways: {t:'mcp_msg', id, data} in and out, {t:'mcp_stop', id} to end it,
// and we report {t:'mcp_exit', id, code, stderr} when it stops.
// Sandbox (security S2): when shell commands run in bubblewrap, MCP servers do too: the whole filesystem read-only,
// the workspace read-write, and a private writable HOME ($TEKNIK_HOME/mcp-home, so npx/uvx caches work without
// touching the user's real home or caches). A broken sandbox refuses to start MCP servers, like pc_shell.
const MCP_MAX = 16;
const MCP_LINE_MAX = 4 * 1024 * 1024;
function mcpSpawnArgs(sandbox, cwd, command, args, mcpHome) {
  if (!sandbox || sandbox.kind !== 'bwrap') return [command, args, null];
  const home = mcpHome || path.join(process.env.TEKNIK_HOME || path.join(os.homedir(), '.local', 'share', 'teknik'), 'mcp-home');
  return [sandbox.bin, [
    '--ro-bind', '/', '/',
    '--dev', '/dev',
    '--proc', '/proc',
    '--tmpfs', '/tmp',
    '--bind', home, home,
    '--bind', cwd, cwd,
    '--chdir', cwd,
    '--unshare-pid',
    '--die-with-parent',
    '--new-session',
    '--setenv', 'HOME', home,
    '--setenv', 'XDG_CACHE_HOME', path.join(home, '.cache'),
    '--setenv', 'XDG_CONFIG_HOME', path.join(home, '.config'),
    '--setenv', 'XDG_DATA_HOME', path.join(home, '.local', 'share'),
    '--setenv', 'npm_config_cache', path.join(home, '.npm'),
    '--setenv', 'TEKNIK_SANDBOX', 'bwrap',
    '--', command, ...args,
  ], home];
}

function createMcpHost(send, cwd, getSandbox = () => ({ kind: 'none' }), opts = {}) {
  const procs = new Map();
  function stop(id) {
    const p = procs.get(id);
    if (!p) return;
    p.stopping = true;
    try { p.child.kill('SIGTERM'); } catch { /* gone */ }
    setTimeout(() => { try { p.child.kill('SIGKILL'); } catch { /* gone */ } }, 3000).unref();
  }
  function start(msg) {
    const { id } = msg;
    if (procs.has(id)) return;
    if (procs.size >= MCP_MAX) { send({ t: 'mcp_exit', id, code: null, error: 'too many MCP servers running on this PC' }); return; }
    if (typeof msg.command !== 'string' || !msg.command.trim()) { send({ t: 'mcp_exit', id, code: null, error: 'no command' }); return; }
    const args = Array.isArray(msg.args) ? msg.args.map(String) : [];
    const env = { ...process.env };
    for (const [k, v] of Object.entries(msg.env && typeof msg.env === 'object' ? msg.env : {})) if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) env[k] = String(v);
    const sandbox = getSandbox() || { kind: 'none' };
    if (sandbox.kind === 'broken') { send({ t: 'mcp_exit', id, code: null, error: 'the sandbox is not working on this computer, so MCP servers are not started (see teknik-core doctor)' }); return; }
    const [cmd, argv, home] = mcpSpawnArgs(sandbox, cwd, msg.command, args, opts.mcpHome);
    if (home) { try { fs.mkdirSync(home, { recursive: true, mode: 0o700 }); } catch (e) { send({ t: 'mcp_exit', id, code: null, error: `could not prepare the sandbox home: ${e.message}` }); return; } }
    let child;
    try { child = spawn(cmd, argv, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }); }
    catch (e) { send({ t: 'mcp_exit', id, code: null, error: `could not start: ${e.message}` }); return; }
    const p = { child, stderr: '', buf: '', stopping: false };
    procs.set(id, p);
    child.stdout.on('data', (chunk) => {
      p.buf += chunk.toString('utf8');
      let i;
      while ((i = p.buf.indexOf('\n')) >= 0) {
        const line = p.buf.slice(0, i).replace(/\r$/, ''); p.buf = p.buf.slice(i + 1);
        if (line.trim()) send({ t: 'mcp_msg', id, data: line });
      }
      if (p.buf.length > MCP_LINE_MAX) { p.buf = ''; stop(id); }
    });
    child.stderr.on('data', (c) => { p.stderr = (p.stderr + c.toString('utf8')).slice(-2000); });
    child.stdin.on('error', () => {});
    child.on('error', (e) => { if (!procs.has(id)) return; procs.delete(id); send({ t: 'mcp_exit', id, code: null, error: `could not start ${msg.command}: ${e.code || e.message}` }); });
    child.on('exit', (code) => { if (!procs.has(id)) return; procs.delete(id); send({ t: 'mcp_exit', id, code, stderr: p.stderr }); });
  }
  function message(msg) {
    const p = procs.get(msg.id);
    if (!p || typeof msg.data !== 'string') return;
    try { p.child.stdin.write(`${msg.data}\n`); } catch { /* exiting */ }
  }
  function stopAll() { for (const id of [...procs.keys()]) stop(id); }
  return { start, message, stop, stopAll, procs };
}

// ---------- workspace containment ----------
const inside = (p, root) => p === root || p.startsWith(root + path.sep);

function deepestExisting(p) {
  let cur = p;
  while (!fs.existsSync(cur)) {
    const up = path.dirname(cur);
    if (up === cur) break;
    cur = up;
  }
  return cur;
}

// Resolve a tool path to an absolute path that is guaranteed to stay inside the workspace,
// following symlinks. Throws with a readable message otherwise.
function resolveInside(wsReal, p, { mustExist = false } = {}) {
  if (p === undefined || p === null || p === '') p = '.';
  if (typeof p !== 'string') throw new Error('path must be a string');
  if (p.includes('\0')) throw new Error('path contains a NUL byte');
  const full = path.resolve(wsReal, expandHome(p));
  if (!inside(full, wsReal)) throw new Error(`path is outside the workspace (${wsReal}): ${p}`);
  if (fs.existsSync(full)) {
    const real = fs.realpathSync(full);
    if (!inside(real, wsReal)) throw new Error(`path leads outside the workspace through a symlink: ${p}`);
    return real;
  }
  // A dangling symlink at the target itself: refuse rather than write through it.
  try { if (fs.lstatSync(full).isSymbolicLink()) throw new Error(`path is a dangling symlink: ${p}`); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  if (mustExist) throw new Error(`no such file or folder: ${p}`);
  const anc = fs.realpathSync(deepestExisting(full));
  if (!inside(anc, wsReal)) throw new Error(`path leads outside the workspace through a symlink: ${p}`);
  return full;
}

// ---------- sandbox ----------
function findOnPath(bin) {
  for (const dir of (process.env.PATH || '').split(':')) {
    const f = path.join(dir || '.', bin);
    try { fs.accessSync(f, fs.constants.X_OK); return f; } catch { /* next */ }
  }
  return null;
}

// bubblewrap arguments: whole filesystem read-only, workspace read-write, private /tmp,
// own PID namespace (so killing bwrap kills everything), network kept.
function bwrapArgs(bwrap, wsReal, command) {
  return [bwrap, [
    '--ro-bind', '/', '/',
    '--dev', '/dev',
    '--proc', '/proc',
    '--tmpfs', '/tmp',
    '--bind', wsReal, wsReal,
    '--chdir', wsReal,
    '--unshare-pid',
    '--die-with-parent',
    '--new-session',
    '--setenv', 'TEKNIK_SANDBOX', 'bwrap',
    'bash', '-lc', command,
  ]];
}

function detectSandbox(mode, wsReal) {
  if (mode === 'none') return { kind: 'none' };
  const bwrap = findOnPath('bwrap');
  if (!bwrap) {
    if (mode === 'bwrap') log('sandbox "bwrap" requested but bwrap is not installed; refusing to run shell commands');
    return mode === 'bwrap' ? { kind: 'broken' } : { kind: 'none' };
  }
  const [cmd, args] = bwrapArgs(bwrap, wsReal, 'true');
  const probe = spawnSync(cmd, args, { timeout: 10000 });
  if (probe.status === 0) return { kind: 'bwrap', bin: bwrap };
  log(`bwrap is installed but failed a test run (${(probe.stderr || '').toString().trim() || probe.error}); ` +
    'on Ubuntu 24.04 this is the AppArmor user-namespace restriction.');
  return mode === 'bwrap' ? { kind: 'broken' } : { kind: 'none' };
}

// ---------- tools ----------
function runShell(state, { command, timeout_s }) {
  if (typeof command !== 'string' || !command.trim()) return Promise.reject(new Error('command is required'));
  if (state.sandbox.kind === 'broken') return Promise.reject(new Error('the sandbox is not working on this PC, so shell commands are disabled'));
  const timeout = Math.min(Math.max(Number(timeout_s) || 120, 1), 600);
  let cmd; let args;
  if (state.sandbox.kind === 'bwrap') [cmd, args] = bwrapArgs(state.sandbox.bin, state.wsReal, command);
  else { cmd = 'bash'; args = ['-lc', command]; }
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd: state.wsReal, detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, TEKNIK_WORKSPACE: state.wsReal } });
    let out = ''; let size = 0; let truncated = false; let timedOut = false;
    const take = (d) => {
      size += d.length;
      if (out.length < SHELL_OUTPUT_CAP) out += d.toString('utf8').slice(0, SHELL_OUTPUT_CAP - out.length);
      if (size > SHELL_OUTPUT_CAP) truncated = true;
    };
    child.stdout.on('data', take);
    child.stderr.on('data', take);
    const killGroup = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* gone */ } } };
    const timer = setTimeout(() => { timedOut = true; killGroup(); }, timeout * 1000);
    state.running.add(killGroup);
    child.on('error', (e) => { clearTimeout(timer); state.running.delete(killGroup); reject(e); });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      state.running.delete(killGroup);
      const head = [
        timedOut ? `timed out after ${timeout}s (killed)` : `exit code: ${code === null ? `killed by ${signal}` : code}`,
        state.sandbox.kind === 'bwrap' ? 'sandbox: bwrap' : 'sandbox: none',
      ];
      if (truncated) head.push(`output truncated to ${SHELL_OUTPUT_CAP} of ${size} bytes`);
      resolve(`${head.join('\n')}\n--- output ---\n${out}`);
    });
  });
}

function looksBinary(buf) {
  const n = Math.min(buf.length, 8192);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

function readFile(state, { path: p }) {
  const full = resolveInside(state.wsReal, p, { mustExist: true });
  const st = fs.statSync(full);
  if (st.isDirectory()) throw new Error(`${p} is a folder, use pc_list_dir`);
  if (!st.isFile()) throw new Error(`${p} is not a regular file`);
  const fd = fs.openSync(full, 'r');
  try {
    const buf = Buffer.alloc(Math.min(st.size, READ_CAP));
    fs.readSync(fd, buf, 0, buf.length, 0);
    if (looksBinary(buf)) return `${p} looks like a binary file (${st.size} bytes), so its contents are not shown.`;
    let text = buf.toString('utf8');
    if (st.size > READ_CAP) text += `\n\n[truncated: showed the first ${READ_CAP} of ${st.size} bytes]`;
    return text;
  } finally { fs.closeSync(fd); }
}

function writeFile(state, { path: p, content }) {
  if (typeof content !== 'string') throw new Error('content must be a string');
  if (Buffer.byteLength(content) > WRITE_CAP) throw new Error(`content is larger than ${WRITE_CAP} bytes`);
  if (!p) throw new Error('path is required');
  const full = resolveInside(state.wsReal, p);
  if (fs.existsSync(full) && fs.statSync(full).isDirectory()) throw new Error(`${p} is a folder`);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  // Re-check after creating parents (nothing may have swapped a folder for a symlink meanwhile).
  if (!inside(fs.realpathSync(path.dirname(full)), state.wsReal)) throw new Error('path left the workspace');
  fs.writeFileSync(full, content);
  return `wrote ${Buffer.byteLength(content)} bytes to ${path.relative(state.wsReal, full) || '.'}`;
}

function listDir(state, { path: p }) {
  const full = resolveInside(state.wsReal, p, { mustExist: true });
  if (!fs.statSync(full).isDirectory()) throw new Error(`${p} is not a folder`);
  const entries = fs.readdirSync(full, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  const rel = path.relative(state.wsReal, full) || '.';
  const lines = [`${rel}/ (${entries.length} entries)`];
  for (const e of entries.slice(0, LIST_CAP)) {
    const fp = path.join(full, e.name);
    if (e.isDirectory()) lines.push(`dir   ${e.name}/`);
    else if (e.isSymbolicLink()) { let t = '?'; try { t = fs.readlinkSync(fp); } catch { /* ignore */ } lines.push(`link  ${e.name} -> ${t}`); }
    else { let size = 0; try { size = fs.statSync(fp).size; } catch { /* ignore */ } lines.push(`file  ${e.name}  ${size} bytes`); }
  }
  if (entries.length > LIST_CAP) lines.push(`[${entries.length - LIST_CAP} more not shown]`);
  return lines.join('\n');
}

async function runTool(state, name, args) {
  if (!state.tools) throw new Error('tools are turned off on this PC');
  args = args && typeof args === 'object' ? args : {};
  switch (name) {
    case 'pc_shell': return runShell(state, args);
    case 'pc_read_file': return readFile(state, args);
    case 'pc_write_file': return writeFile(state, args);
    case 'pc_list_dir': return listDir(state, args);
    default: throw new Error(`unknown tool: ${name}`);
  }
}

// ---------- connection ----------
// Start the node link. Usable as a library (the Teknik Core desktop app runs it in-process) and by the CLI below.
// cfg: {core, token, backend, name, workspace, tools, sandbox, mcp}. Returns {stop(), status()}.
// opts.admin: {list(), run(op, args)} answers engine_admin frames instead of node/engine/admin.js. The desktop app
// (packages/core-runtime/admin-ops.js) passes one so the Core's admin pages work on its own Engine, not on the
// headless install's folders and systemd services. Only the ops it lists are advertised.
function startNode(cfg, opts = {}) {
  const WebSocket = require('ws');
  const onStatus = typeof opts.onStatus === 'function' ? opts.onStatus : () => {};
  cfg = { ...cfg, name: safeComputerName(cfg.name, safeComputerName(os.hostname())) };
  const st = { connected: false, core: cfg.core, name: cfg.name, models: [], lastError: null, since: null };
  const adminCtx = opts.admin && typeof opts.admin.run === 'function' && typeof opts.admin.list === 'function' ? opts.admin : null;
  const setSt = (patch) => { Object.assign(st, patch); try { onStatus({ ...st }); } catch { /* listener error */ } };
  let stopped = false; let reconnectTimer = null;

  fs.mkdirSync(cfg.workspace, { recursive: true });
  const wsReal = fs.realpathSync(cfg.workspace);
  const state = { wsReal, tools: cfg.tools, sandbox: cfg.tools ? detectSandbox(cfg.sandbox, wsReal) : { kind: 'none' }, running: new Set() };
  // Files from the app (contracts section 34): the workspace plus the folders in engine.json, read again on each use so
  // a change on this computer applies without a restart. The desktop app passes cfg.folders (or opts.folders()).
  const folderSource = typeof opts.folders === 'function' ? opts.folders
    : cfg.cfgFile ? () => { try { const j = JSON.parse(fs.readFileSync(cfg.cfgFile, 'utf8')); return Array.isArray(j.folders) ? j.folders : []; } catch { return cfg.folders || []; } }
      : () => cfg.folders || [];
  const files = require('./engine/files').createFiles({ wsReal, getFolders: folderSource, sandbox: () => state.sandbox, running: state.running });
  // Coding sessions from the app (contracts section 36): off unless engine.json says `sessions: true` (cfg.sessions
  // for an engine with no config file); only with tools on.
  const sessions = require('./engine/sessions').createSessions({ send: (m) => send(m), wsReal, getFolders: folderSource, coreUrl: () => cfg.core, log,
    isOn: () => !!cfg.tools && require('./engine/sessions').switchFrom(cfg.cfgFile, cfg.sessions)(), ...(opts.sessions || {}) });
  // Phase 18: the AI's browser and desktop computer use (node/engine/browser.js, node/engine/computer-use.js).
  let capsChanged = () => {};
  // An engine with no config file (the desktop app) keeps the switches in its own settings: opts.onSwitch(key, value).
  const save = (k, v) => { saveSwitch(cfg, k, v); if (!cfg.cfgFile && typeof opts.onSwitch === 'function') { try { opts.onSwitch(k, v); } catch { /* listener error */ } } };
  const browser = require('./engine/browser').createBrowser({ wsReal, log, sandbox: () => state.sandbox,
    settings: () => ({ showWindow: liveSwitches(cfg).browserWindow, local: isLocalEngine(cfg) }), saveSetting: save, onChange: () => capsChanged(), ...(opts.browser || {}) });
  const computer = require('./engine/computer-use').createComputerUse({ log, isOn: () => !!cfg.tools && liveSwitches(cfg).computerUse, onChange: () => capsChanged(), ...(opts.computerUse || {}) });
  // Turning desktop control on, with the tools or permissions it needs (node/engine/computer-use-setup.js). Only on
  // the object startNode returns, for code on this computer (the desktop app's control API); no frame from Core
  // reaches it.
  const cuSetup = require('./engine/computer-use-setup').createComputerUseSetup({ log, computer, getOn: () => !!cfg.tools && liveSwitches(cfg).computerUse,
    setOn: (v) => { if (!cfg.tools) throw Object.assign(new Error('tools are turned off on this computer'), { status: 400 }); save('computerUse', v); if (!v) computer.stop('turned off at this computer'); },
    macRequest: (ids) => require('./engine/computer-use-setup').defaultRun(['/usr/bin/osascript', '-l', 'JavaScript', '-e', require('./engine/computer-use-setup').macRequestScript(ids)], { timeout: 20000 }),
    onChange: () => capsChanged(), ...(opts.computerUseSetup || {}) });
  const toolList = () => {
    if (!cfg.tools) return [];
    const sw = liveSwitches(cfg);
    return [...TOOL_NAMES, ...(sw.browser ? BROWSER_TOOLS : []), ...(computer.status().ready ? COMPUTER_TOOLS : [])];
  };
  const capabilities = {
    tools: toolList(),
    files: !!cfg.tools,
    roots: cfg.tools ? files.roots() : [],
    workspace: wsReal,
    sandbox: state.sandbox.kind === 'bwrap' ? 'bwrap' : 'none',
    mcp: cfg.mcp,
    // Manage models from Teknik Core (engine_admin frames); the op list comes from node/engine/admin.js.
    models_admin: cfg.admin !== false,
    admin_ops: cfg.admin !== false ? (adminCtx ? adminCtx.list().map((o) => o.name) : adminOps()) : [],
    sessions: sessions.capability(),
    browser: cfg.tools && liveSwitches(cfg).browser ? browser.status() : null,
    computer_use: cfg.tools ? computer.status() : null,
    // The computer Teknik Core runs on (the desktop app's own models, or an Engine next to its Core).
    local: isLocalEngine(cfg),
    installed: null,
  };
  // Re-read the Phase 18 state; true when it changed (then hello goes out again).
  const refreshHands = () => {
    const before = JSON.stringify([capabilities.tools, capabilities.browser, capabilities.computer_use]);
    capabilities.tools = toolList();
    capabilities.browser = cfg.tools && liveSwitches(cfg).browser ? (({ profile, ...b }) => b)(browser.status()) : null;
    capabilities.computer_use = cfg.tools ? computer.status() : null;
    return JSON.stringify([capabilities.tools, capabilities.browser, capabilities.computer_use]) !== before;
  };
  refreshHands();
  log(`teknik-core ${VERSION}: workspace ${wsReal}, tools ${cfg.tools ? 'on' : 'off'}, sandbox ${state.sandbox.kind}`);
  try { require('./engine/lifecycle').setLink(() => ({ ...st })); } catch { /* lifecycle module missing in very old installs */ }

  let ws = null; let backoff = 1000; let modelTimer = null;
  // MCP servers use the same sandbox as shell commands; with tools off, the sandbox is still detected for them.
  let mcpSandbox = null;
  const mcpHost = createMcpHost((m) => send(m), wsReal, () => (cfg.tools ? state.sandbox : (mcpSandbox = mcpSandbox || detectSandbox(cfg.sandbox, wsReal))));
  const active = new Map(); // id -> AbortController

  // The model files this computer has (its model store) and how many are loaded now: the one count of models. The
  // model server's ids (localModels) also hold the roles and service models, so they are never counted.
  async function installedInfo() {
    try {
      const list = typeof opts.installed === 'function' ? opts.installed() : require('./engine/common').store().list();
      const ids = new Set(); const names = []; const ctx = {};
      for (const e of list || []) {
        if (!e || e.present === false || ids.has(e.id)) continue;
        ids.add(e.id); names.push(String(e.name || e.id));
        // The context it runs with (its tuning), by id and by role: Teknik Core fits each request to it.
        const n = e.tuning && Number(e.tuning.ctx);
        if (Number.isInteger(n) && n > 0) { ctx[e.id] = n; for (const r of e.roles || []) ctx[r] = n; }
      }
      let loaded = null;
      try {
        const running = typeof opts.loaded === 'function' ? await opts.loaded() : await loadedNow();
        if (Array.isArray(running)) {
          const roles = (list || []).reduce((m, e) => { for (const r of e.roles || []) m[r] = e.id; return m; }, {});
          loaded = new Set(running.filter((x) => !(x && typeof x === 'object' && x.state && x.state !== 'ready')).map((x) => (x && typeof x === 'object' ? x.model : x)).map((m) => roles[m] || m).filter((m) => ids.has(m))).size;
        }
      } catch { /* unknown */ }
      return { count: ids.size, names: names.slice(0, 100), loaded, ctx };
    } catch { return null; }
  }
  async function loadedNow() {
    const r = await fetch(`${cfg.backend}/running`, { signal: AbortSignal.timeout(2000) });
    return (await r.json()).running || [];
  }
  const modelsFrame = async () => { const models = await localModels(); capabilities.installed = await installedInfo(); return { t: 'models', models, installed: capabilities.installed }; };

  async function localModels() {
    try {
      const r = await fetch(`${cfg.backend}/v1/models`, { signal: AbortSignal.timeout(5000) });
      const j = await r.json();
      return (j.data || []).map((m) => m.id);
    } catch { return []; }
  }

  function send(msg) { if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg)); }
  let lastModels = [];
  function sendHello() { if (st.connected) send({ t: 'hello', name: cfg.name, version: VERSION, models: lastModels, capabilities }); }
  // A browser started or was installed, computer use became active or stopped: tell Core (debounced).
  let helloTimer = null;
  capsChanged = () => { clearTimeout(helloTimer); helloTimer = setTimeout(() => { if (refreshHands()) sendHello(); }, 200); };

  async function handleReq(msg) {
    const { id } = msg;
    if (!ALLOWED.some((re) => re.test(msg.path))) { send({ t: 'error', id, message: `path not allowed: ${msg.path}` }); return; }
    const ac = new AbortController();
    active.set(id, ac);
    const headers = {};
    const inHeaders = msg.headers || {};
    for (const [k, v] of Object.entries(inHeaders)) if (FORWARD_HEADERS.includes(k.toLowerCase()) && typeof v === 'string') headers[k.toLowerCase()] = v;
    if (!headers['content-type'] && msg.body) headers['content-type'] = 'application/json';
    try {
      const r = await fetch(cfg.backend + msg.path, {
        method: msg.method, signal: ac.signal, headers,
        body: msg.body ? Buffer.from(msg.body, 'base64') : undefined,
      });
      send({ t: 'head', id, status: r.status, headers: { 'content-type': r.headers.get('content-type') || 'application/json' } });
      if (r.body) {
        for await (const chunk of r.body) {
          if (ac.signal.aborted) break;
          send({ t: 'chunk', id, data: Buffer.from(chunk).toString('base64') });
        }
      }
      send({ t: 'end', id });
    } catch (e) {
      if (!ac.signal.aborted) send({ t: 'error', id, message: `local model server: ${e.cause ? e.cause.message || e.cause.code : e.message}` });
    } finally {
      active.delete(id);
    }
  }

  const toolAborts = new Map(); // tool id -> AbortController (Stop in the chat sends tool_cancel)
  async function handleTool(msg) {
    const { id, name } = msg;
    const t0 = Date.now();
    try {
      if (!capabilities.tools.includes(name)) throw new Error(`tool not available on this PC: ${name}`);
      if (BROWSER_TOOLS.includes(name) || COMPUTER_TOOLS.includes(name)) {
        // The B0 contract: the raw result as JSON (core/browser.js). Errors are results too ({ok:false, error}).
        const ac = new AbortController(); toolAborts.set(id, ac);
        const args = msg.args && typeof msg.args === 'object' ? { ...msg.args } : {};
        const install = args._install === true; delete args._install;
        let raw;
        try { raw = BROWSER_TOOLS.includes(name) ? await browser.run(name, args, { signal: ac.signal, install }) : await computer.run(name, args, { signal: ac.signal }); } finally { toolAborts.delete(id); }
        log(`tool ${name} ${raw.ok ? 'ok' : `failed: ${raw.error}`} (${Date.now() - t0} ms)`);
        send({ t: 'tool_result', id, ok: true, result: JSON.stringify(raw) });
        if (install && refreshHands()) sendHello();
        return;
      }
      const result = await runTool(state, name, msg.args);
      log(`tool ${name} ok (${Date.now() - t0} ms)`);
      send({ t: 'tool_result', id, ok: true, result: String(result) });
    } catch (e) {
      log(`tool ${name} failed: ${e.message}`);
      send({ t: 'tool_result', id, ok: false, result: '', error: e.message });
    }
  }

  // Files from the app (contracts section 34): {t:'files', id, op, args} -> {t:'files_result', id, ok, result, error?, code?}
  async function handleFiles(msg) {
    if (!cfg.tools) { send({ t: 'files_result', id: msg.id, ok: false, result: null, error: 'tools are turned off on this computer', code: 'failed' }); return; }
    const t0 = Date.now();
    await files.onFrame(msg, (out) => {
      log(`files ${msg.op} ${out.ok ? 'ok' : `failed (${out.code})`} (${Date.now() - t0} ms)`);
      send(out);
    });
  }

  // The AI's browser and computer use from Settings > Computers: {t:'browser_admin', id, op, args} ->
  // {t:'browser_admin_result', id, ok, result|error}. Computer use can be turned off here, never on.
  async function handleBrowserAdmin(msg) {
    const reply = (ok, result, error) => send({ t: 'browser_admin_result', id: msg.id, ok, result, error });
    try {
      if (!cfg.tools) throw new Error('tools are turned off on this computer');
      let result;
      switch (msg.op) {
        case 'status': result = { browser: liveSwitches(cfg).browser ? browser.status() : null, computer_use: computer.status() }; break;
        case 'install': await browser.install({ window: !!(msg.args && msg.args.window) }); result = { browser: browser.status() }; break;
        case 'clear': result = await browser.clear(); break;
        case 'show_window': result = { browser: await browser.setShowWindow(msg.args && (msg.args.on === 'auto' || msg.args.on === null) ? null : !!(msg.args && msg.args.on)) }; break;
        case 'computer_use_off': save('computerUse', false); computer.stop('turned off from Teknik'); result = { computer_use: computer.status() }; break;
        default: throw new Error(`unknown op ${msg.op}`);
      }
      log(`browser admin ${msg.op} ok`);
      reply(true, result);
    } catch (e) { log(`browser admin ${msg.op} failed: ${e.message}`); reply(false, null, e.message); }
    if (refreshHands()) sendHello();
  }

  // Engine admin over the node protocol: {t:'engine_admin', id, op, args} -> {t:'engine_admin_result', id, ok, result|error}
  async function handleAdmin(msg) {
    if (cfg.admin === false) { send({ t: 'engine_admin_result', id: msg.id, ok: false, error: 'managing this computer from Teknik is turned off' }); return; }
    try {
      const op = String(msg.op || ''); const args = msg.args || {};
      const result = adminCtx ? await adminCtx.run(op, args) : await require('./engine/admin').run(op, args);
      log(`admin ${msg.op} ok`);
      send({ t: 'engine_admin_result', id: msg.id, ok: true, result });
      if (/^models\.(assign|swap|delete|edit)|^engine\./.test(msg.op)) setTimeout(() => modelsFrame().then(send), 1500);
    } catch (e) {
      log(`admin ${msg.op} failed: ${e.message}`);
      send({ t: 'engine_admin_result', id: msg.id, ok: false, error: e.message, code: e.code || null });
    }
  }

  function connect() {
    const url = cfg.core.replace(/^http/, 'ws') + '/node/connect';
    ws = new WebSocket(url, { headers: { authorization: `Bearer ${cfg.token}` }, maxPayload: 64 * 1024 * 1024 });
    ws.on('open', async () => {
      backoff = 1000;
      const models = await localModels();
      setSt({ connected: true, models, lastError: null, since: new Date().toISOString() });
      log(`connected to ${cfg.core} as "${cfg.name}", models: ${models.join(', ') || '(none yet: is llama-swap running?)'}`);
      // An update that was just swapped in becomes "healthy" now that this version reached Core; report the outcome.
      let upd = null; try { upd = require('./engine/update').markConnected(VERSION); } catch { /* no update module */ }
      if (upd) { capabilities.update = { phase: upd.phase, from: upd.from, to: upd.to, error: upd.error || null, at: upd.finished_at || upd.at || null, kind: upd.kind || 'engine' }; if (upd.phase === 'healthy' || upd.phase === 'rolled_back') log(`update ${upd.from} -> ${upd.to}: ${upd.phase}${upd.error ? ` (${upd.error})` : ''}`); }
      if (cfg.tools) capabilities.roots = files.roots();
      capabilities.sessions = sessions.capability();
      lastModels = models; refreshHands();
      capabilities.installed = await installedInfo();
      send({ t: 'hello', name: cfg.name, version: VERSION, models, capabilities });
      // The teknik and OpenCode versions take a moment to look up; hello again once they are known (section 36).
      sessions.refresh().then((ses) => { if (JSON.stringify(ses) !== JSON.stringify(capabilities.sessions)) { capabilities.sessions = ses; send({ t: 'hello', name: cfg.name, version: VERSION, models, capabilities }); } }).catch(() => {});
      clearInterval(modelTimer);
      modelTimer = setInterval(async () => {
        send(await modelsFrame());
        // A folder added or removed on this computer: announce the new list (hello again replaces the old one).
        // So does turning coding sessions on or off here (section 36).
        if (cfg.tools) {
          const now = files.roots(); const ses = await sessions.refresh(); const hands = refreshHands();
          if (hands || JSON.stringify(now) !== JSON.stringify(capabilities.roots) || JSON.stringify(ses) !== JSON.stringify(capabilities.sessions)) { capabilities.roots = now; capabilities.sessions = ses; lastModels = await localModels(); send({ t: 'hello', name: cfg.name, version: VERSION, models: lastModels, capabilities }); }
        }
      }, 30000);
    });
    ws.on('message', (raw) => {
      let msg; try { msg = JSON.parse(raw); } catch { return; }
      if (msg.t === 'req') handleReq(msg);
      else if (msg.t === 'tool') handleTool(msg);
      else if (msg.t === 'tool_cancel') { const ac = toolAborts.get(msg.id); if (ac) ac.abort(); }
      else if (msg.t === 'browser_admin') handleBrowserAdmin(msg);
      else if (msg.t === 'cancel') { const ac = active.get(msg.id); if (ac) ac.abort(); }
      else if (msg.t === 'mcp_start') { if (cfg.mcp) mcpHost.start(msg); else send({ t: 'mcp_exit', id: msg.id, code: null, error: 'MCP is turned off on this PC' }); }
      else if (msg.t === 'mcp_msg') mcpHost.message(msg);
      else if (msg.t === 'mcp_stop') mcpHost.stop(msg.id);
      else if (msg.t === 'engine_admin') handleAdmin(msg);
      else if (msg.t === 'files') handleFiles(msg);
      else if (msg.t === 'session_start' || msg.t === 'session_stop') sessions.onFrame(msg); // section 36
    });
    ws.on('unexpected-response', (req, res) => {
      const why = `core refused the connection: HTTP ${res.statusCode}${res.statusCode === 401 ? ' (bad or revoked node token)' : ''}`;
      log(why); setSt({ lastError: why });
    });
    ws.on('close', (code) => {
      clearInterval(modelTimer);
      for (const ac of active.values()) ac.abort();
      active.clear();
      mcpHost.stopAll(); // Core starts them again on the next use
      for (const ac of toolAborts.values()) ac.abort(); // nobody is watching: browser and computer actions end
      computer.stop('lost the link to Teknik Core');
      setSt({ connected: false });
      if (stopped) return;
      log(`disconnected (${code}), retrying in ${Math.round(backoff / 1000)}s`);
      reconnectTimer = setTimeout(connect, backoff);
      backoff = Math.min(backoff * 2, 60000);
    });
    ws.on('error', (e) => { log('socket error:', e.message); setSt({ lastError: e.message }); });
  }

  connect();
  return {
    status: () => ({ ...st, sandbox: capabilities.sandbox, workspace: wsReal }),
    refreshModels: async () => { const f = await modelsFrame(); setSt({ models: f.models }); send(f); return f.models; },
    // The folders list changed on this computer: announce the new roots now (hello again replaces the old list).
    refreshRoots: async () => {
      if (!cfg.tools) return [];
      const now = files.roots();
      if (JSON.stringify(now) !== JSON.stringify(capabilities.roots)) { capabilities.roots = now; if (st.connected) send({ t: 'hello', name: cfg.name, version: VERSION, models: await localModels(), capabilities }); }
      return now;
    },
    // Desktop control at this computer (the desktop app's This computer page): status, turn on (installs or opens
    // the permission panes), turn off, install again, check again, open a macOS pane.
    computerUse: cuSetup,
    stop() {
      stopped = true; clearTimeout(reconnectTimer); clearInterval(modelTimer);
      for (const kill of state.running) kill();
      mcpHost.stopAll();
      sessions.stopAll();
      browser.stopAll(); browser.close().catch(() => {}); computer.close(); clearTimeout(helloTimer);
      if (ws) { try { ws.close(1000); } catch { /* closed */ } }
    },
  };
}

function adminOps() { try { return require('./engine/admin').listOps().map((o) => o.name); } catch { return []; } }

function main(argv = process.argv.slice(2)) {
  // `teknik-core <command>` runs a command; no command (or `run`) starts the Engine.
  if (argv.length && argv[0] !== 'run') return require('./engine/cli').main(argv);
  // No arguments in a terminal (not under systemd or another service manager): open the dashboard.
  if (!argv.length && process.stdout.isTTY && !process.env.INVOCATION_ID && !process.env.TEKNIK_NO_TUI) {
    let ok = false; try { ok = require('./engine/common').requireTui().canTui(); } catch { /* old install */ }
    if (ok) return require('./engine/cli').main(['ui']);
  }
  const cfg = loadConfig();
  if (!cfg.core || !cfg.token) return standalone(cfg);
  const node = startNode(cfg);
  process.on('SIGTERM', () => { node.stop(); process.exit(0); });
}

// Not joined to a Teknik Core: dial nothing. The models keep running on this computer (the model server is its own
// service); this process waits and starts the link once a pairing writes an address and a token.
function standalone(cfg) {
  log(`This computer has not joined a Teknik Core, so it runs on its own: models stay on this computer (${cfg.backend}) and nothing connects out.`);
  log(`To join one: teknik-core pair <code> --core https://your-core (make the code in Teknik: Settings > Install), or put "core" and "token" in ${cfg.cfgFile}.`);
  let node = null;
  const timer = setInterval(() => {
    let next; try { next = loadConfig(); } catch { return; }
    if (!next.core || !next.token) return;
    clearInterval(timer);
    log(`Joined ${next.core}; connecting.`);
    node = startNode(next);
  }, Number(process.env.TEKNIK_STANDALONE_POLL_MS || 30000));
  const onTerm = () => { clearInterval(timer); if (node) node.stop(); process.exit(0); };
  process.once('SIGTERM', onTerm);
  return { standalone: true, joined: () => !!node, stop() { clearInterval(timer); process.removeListener('SIGTERM', onTerm); if (node) node.stop(); } };
}

if (require.main === module) main();
module.exports = { safeComputerName, main, standalone, startNode, startEngine: startNode, loadConfig, liveSwitches, BROWSER_TOOLS, COMPUTER_TOOLS, resolveInside, bwrapArgs, detectSandbox, runTool, looksBinary, createMcpHost, mcpSpawnArgs, ALLOWED, VERSION };
