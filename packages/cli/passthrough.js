'use strict';
// Shared parts of the passthrough commands (`teknik core`, `teknik server`): find a program on the PATH or in a
// folder, then run it with the same arguments, the same terminal (stdio inherited) and hand back its exit code.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { CliError, EXIT } = require('./errors');

const WIN = process.platform === 'win32';

function isFile(f) { try { return fs.statSync(f).isFile(); } catch { return false; } }

function executable(f) {
  if (!isFile(f)) return false;
  if (WIN) return true;
  try { fs.accessSync(f, fs.constants.X_OK); return true; } catch { return false; }
}

// The first `name` on env.PATH (with PATHEXT on Windows), or null.
function which(name, env = process.env) {
  const exts = WIN ? ['', ...String(env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean).map((e) => e.toLowerCase())] : [''];
  for (const dir of String(env.PATH || env.Path || '').split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const f = path.join(dir, name + ext);
      if (executable(f)) return f;
    }
  }
  return null;
}

// `start` and each folder above it, nearest first.
function upwards(start) {
  const out = [];
  let d = path.resolve(start);
  for (;;) { out.push(d); const up = path.dirname(d); if (up === d) break; d = up; }
  return out;
}

// The folders a passthrough looks in for a Teknik checkout: where you are (and above), then the checkout this copy
// of `teknik` runs from (packages/cli -> repo root), without repeats.
function checkoutRoots(cwd = process.cwd()) {
  const own = path.resolve(__dirname, '..', '..');
  return [...new Set([...upwards(cwd), own])];
}

// The exit code a parent shell would show for a child that ended by a signal.
function signalCode(signal) {
  const n = os.constants.signals[signal];
  return n ? 128 + n : EXIT.failed;
}

// Runs `file args` with this terminal. Resolves to the exit code; a program that cannot start is a CliError.
function run(file, args, { env = process.env, cwd, label = file } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    // .cmd/.bat shims need a shell on Windows.
    const shell = WIN && /\.(cmd|bat)$/i.test(file);
    try { child = spawn(file, args, { stdio: 'inherit', env, cwd, shell }); }
    catch (e) { reject(new CliError(`Could not start ${label}: ${e.message}`)); return; }
    child.on('error', (e) => reject(new CliError(`Could not start ${label}: ${e.code === 'ENOENT' ? 'not found' : e.message}`)));
    child.on('exit', (code, signal) => resolve(code === null ? signalCode(signal) : code));
  });
}

// Runs a command and captures its output (for probes like `docker compose ps`). Never throws.
function capture(file, args, { env = process.env, cwd, timeoutMs = 15000 } = {}) {
  return new Promise((resolve) => {
    let out = ''; let err = ''; let child;
    try { child = spawn(file, args, { env, cwd, stdio: ['ignore', 'pipe', 'pipe'] }); }
    catch (e) { resolve({ code: -1, stdout: '', stderr: e.message }); return; }
    const t = setTimeout(() => { try { child.kill(); } catch { /* gone */ } }, timeoutMs);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => { clearTimeout(t); resolve({ code: -1, stdout: out, stderr: e.code === 'ENOENT' ? 'not found' : e.message }); });
    child.on('close', (code) => { clearTimeout(t); resolve({ code: code === null ? -1 : code, stdout: out, stderr: err }); });
  });
}

// The env a passthrough child gets: everything we have, plus a marker so a `teknik-core` alias that calls back into
// `teknik core` is not looked up again (no loop).
function childEnv(env, which) {
  const seen = String(env.TEKNIK_PASSTHROUGH || '').split(',').filter(Boolean);
  return { ...env, TEKNIK_PASSTHROUGH: [...new Set([...seen, which])].join(',') };
}
const alreadyIn = (env, which) => String(env.TEKNIK_PASSTHROUGH || '').split(',').includes(which);

function missing(message, type) { return new CliError(message, { type, exit: EXIT.failed }); }

// Help text for a list of [name, description] subcommands.
function subcommandLines(prog, list) {
  const w = Math.max(...list.map(([n]) => n.length));
  return list.map(([n, d]) => `  ${prog} ${n.padEnd(w)}  ${d}`).join('\n');
}

module.exports = { which, upwards, checkoutRoots, run, capture, childEnv, alreadyIn, missing, signalCode, subcommandLines, isFile, executable };
