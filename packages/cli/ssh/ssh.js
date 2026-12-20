'use strict';
// Running the system ssh (docs/plans/remote.md 3.5, docs/contracts.md section 32). Teknik has no ssh client of its
// own: the user's ~/.ssh/config, keys, agent, ProxyJump and known_hosts all apply. Never reads, copies or stores keys,
// never passes -i or StrictHostKeyChecking=no, never edits ~/.ssh. TEKNIK_SSH_BIN replaces `ssh` (tests, unusual
// installs; a .js file there is run with this Node).
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { dirs } = require('../config');
const pt = require('../passthrough');
const { CliError, EXIT } = require('../errors');

const SENTINEL = (kind) => `\x1eTEKNIK ${String(kind).toUpperCase()} 1\n`;
// A Unix socket path is at most ~104 bytes (macOS); ssh adds %C (40) plus a temporary suffix while it creates it.
const CONTROL_DIR_MAX = 50;

// POSIX sh single quoting: ' -> '\''.
const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

// {file, pre}: the program and arguments that come before ours.
function sshBin(env = process.env) {
  const b = env.TEKNIK_SSH_BIN;
  if (b) return /\.c?js$/i.test(b) ? { file: process.execPath, pre: [b] } : { file: b, pre: [] };
  const found = pt.which('ssh', env);
  if (!found) {
    throw new CliError(process.platform === 'win32'
      ? 'ssh was not found. Turn on the OpenSSH client (Settings, System, Optional features) or set TEKNIK_SSH_BIN.'
      : 'ssh was not found. Install the OpenSSH client (for example: sudo apt install openssh-client) or set TEKNIK_SSH_BIN.', { type: 'ssh_missing' });
  }
  return { file: found, pre: [] };
}

// The folder for ControlMaster sockets ($TEKNIK_HOME/run/ssh, mode 0700), or null when it cannot be used.
function controlDir(env = process.env) {
  const d = path.join(dirs(env).data, 'run', 'ssh');
  if (d.length > CONTROL_DIR_MAX) return null;
  try {
    fs.mkdirSync(d, { recursive: true, mode: 0o700 });
    fs.chmodSync(d, 0o700);
    return d;
  } catch { return null; }
}

// Options every ssh run gets. batch: no password or host key prompt (the probe; section 33 too).
function baseOptions({ env = process.env, platform = process.platform, batch = false, control } = {}) {
  const o = ['-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3'];
  if (batch) o.push('-o', 'BatchMode=yes');
  if (platform !== 'win32') {
    const dir = control === undefined ? controlDir(env) : control;
    if (dir) o.push('-o', 'ControlMaster=auto', '-o', `ControlPath=${path.posix.join(dir.split(path.sep).join('/'), '%C')}`, '-o', 'ControlPersist=60');
  }
  return o;
}

// The ssh argument list (without the program). opts: {tty, batch, forward:{remote, local}, command, platform, env, control}.
// The target always comes after `--`; the remote command is one string the remote shell runs.
function sshArgv(target, { tty = false, batch = false, forward = null, command, platform = process.platform, env = process.env, control } = {}) {
  const a = [];
  if (tty) a.push('-t'); else a.push('-T');
  if (forward) a.push('-o', 'ExitOnForwardFailure=yes', '-R', `127.0.0.1:${forward.remote}:127.0.0.1:${forward.local}`);
  a.push(...baseOptions({ env, platform, batch, control }));
  if (target.port) a.push('-p', String(target.port));
  a.push('--', target.destination);
  if (command !== undefined) a.push(command);
  return a;
}

// The command that runs `teknik <args>` on the remote: a login shell (so PATH from ~/.profile applies), then the
// installed teknik or ~/.local/bin/teknik.
function teknikCommand(args) {
  const script = `T=$(command -v teknik || echo "$HOME/.local/bin/teknik"); exec "$T" ${args.map(shq).join(' ')}`;
  return `sh -lc ${shq(script)}`;
}

// A plain script for the remote's sh (umask and paths are set inside it).
const shCommand = (script, { login = false } = {}) => `sh ${login ? '-lc' : '-c'} ${shq(script)}`;

// Everything after the first sentinel of this kind, or null when there is none (no teknik, an old one, a banner only).
function afterSentinel(text, kind) {
  const s = SENTINEL(kind);
  const i = String(text).indexOf(s);
  return i < 0 ? null : String(text).slice(i + s.length);
}

// Runs ssh with captured output. input: a Buffer or string for stdin. Never throws for a failed command.
function capture(target, { command, batch = true, input, env = process.env, timeoutMs = 120000, stderrTo = null } = {}) {
  const bin = sshBin(env);
  const argv = [...bin.pre, ...sshArgv(target, { batch, command, env })];
  return new Promise((resolve) => {
    let child;
    try { child = spawn(bin.file, argv, { env, stdio: ['pipe', 'pipe', 'pipe'] }); } catch (e) { resolve({ code: -1, stdout: '', stderr: e.message }); return; }
    const out = []; let err = '';
    const t = setTimeout(() => { try { child.kill(); } catch { /* gone */ } }, timeoutMs);
    child.stdout.on('data', (d) => out.push(d));
    child.stderr.on('data', (d) => { err += d; if (stderrTo) stderrTo.write(d); });
    child.on('error', (e) => { clearTimeout(t); resolve({ code: -1, stdout: '', stderr: e.code === 'ENOENT' ? `${bin.file}: not found` : e.message }); });
    child.on('close', (code) => { clearTimeout(t); resolve({ code: code === null ? -1 : code, stdout: Buffer.concat(out).toString('utf8'), stderr: err }); });
    child.stdin.on('error', () => { /* the remote closed early; its exit code says why */ });
    if (input !== undefined) child.stdin.end(input); else child.stdin.end();
  });
}

// Runs ssh on this terminal (stdin and stdout inherited) and watches stderr while still showing it.
// Resolves {code, stderr} (stderr: the last 8 KB, for the forward-failure check).
function interactive(target, { command, forward, env = process.env, stderr = process.stderr } = {}) {
  const bin = sshBin(env);
  const argv = [...bin.pre, ...sshArgv(target, { tty: true, forward, command, env })];
  return new Promise((resolve, reject) => {
    let child;
    try { child = spawn(bin.file, argv, { env, stdio: ['inherit', 'inherit', 'pipe'] }); } catch (e) { reject(new CliError(`Could not start ssh: ${e.message}`)); return; }
    let tail = '';
    child.stderr.on('data', (d) => { stderr.write(d); tail = (tail + d).slice(-8192); });
    child.on('error', (e) => reject(new CliError(`Could not start ssh: ${e.code === 'ENOENT' ? `${bin.file} not found` : e.message}`)));
    child.on('close', (code, signal) => resolve({ code: code === null ? pt.signalCode(signal) : code, stderr: tail }));
  });
}

// The last meaningful line ssh printed on stderr, for error messages.
function lastLine(stderr) {
  const lines = String(stderr || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return lines.length ? lines[lines.length - 1].slice(0, 300) : '';
}

function sshFailed(target, r, what) {
  const line = lastLine(r.stderr);
  const hint = /Permission denied|Host key verification failed|BatchMode|passphrase/i.test(line)
    ? ` Run \`ssh ${target.display}\` once in a terminal to accept the host key, and use a key or an ssh agent.` : '';
  return new CliError(`${what} on ${target.display} failed${line ? `: ${line}` : ` (ssh exit ${r.code})`}.${hint}`, { type: 'ssh_failed', exit: EXIT.failed });
}

module.exports = { SENTINEL, shq, sshBin, controlDir, baseOptions, sshArgv, teknikCommand, shCommand, afterSentinel, capture, interactive, lastLine, sshFailed, CONTROL_DIR_MAX };
