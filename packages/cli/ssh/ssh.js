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

// The Teknik app runs `teknik remote install` with SSH_ASKPASS set and SSH_ASKPASS_REQUIRE=force: ssh's questions
// (password, host key) then go to the app's window, so there is no reason to forbid them (contract section 33).
const askpassActive = (env = process.env) => !!(env.SSH_ASKPASS && /^force$/i.test(String(env.SSH_ASKPASS_REQUIRE || '')));

// Options every ssh run gets. batch: no password or host key prompt (the probe; section 33 too), unless an askpass
// program answers them.
function baseOptions({ env = process.env, platform = process.platform, batch = false, control } = {}) {
  const o = ['-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3'];
  if (batch && !askpassActive(env)) o.push('-o', 'BatchMode=yes');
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

// Runs a program with captured output; done once it exited and its stdout closed. Not on stderr's end: ssh's
// ControlPersist master keeps the stderr pipe open in the background until it exits (up to a minute later).
function captureProgram(file, argv, { input, env = process.env, timeoutMs = 120000, stderrTo = null } = {}) {
  return new Promise((resolve) => {
    let child;
    try { child = spawn(file, argv, { env, stdio: ['pipe', 'pipe', 'pipe'] }); } catch (e) { resolve({ code: -1, stdout: '', stderr: e.message }); return; }
    const out = []; let err = ''; let exit = null; let outDone = false; let done = false;
    const t = setTimeout(() => { try { child.kill(); } catch { /* gone */ } }, timeoutMs);
    const finish = () => {
      if (done || exit === null || !outDone) return;
      done = true; clearTimeout(t);
      // The last stderr bytes arrive with or just after the exit.
      setTimeout(() => { child.stderr.removeAllListeners('data'); child.stderr.destroy(); resolve({ code: exit, stdout: Buffer.concat(out).toString('utf8'), stderr: err }); }, 30);
    };
    child.stdout.on('data', (d) => out.push(d));
    child.stdout.on('end', () => { outDone = true; finish(); });
    child.stdout.on('error', () => { outDone = true; finish(); });
    child.stderr.on('data', (d) => { err += d; if (stderrTo) stderrTo.write(d); });
    child.stderr.on('error', () => { /* closed early */ });
    child.on('error', (e) => { if (done) return; done = true; clearTimeout(t); resolve({ code: -1, stdout: '', stderr: e.code === 'ENOENT' ? `${file}: not found` : e.message }); });
    child.on('exit', (code, signal) => { exit = code === null ? (signal ? pt.signalCode(signal) : -1) : code; finish(); });
    child.stdin.on('error', () => { /* the remote closed early; its exit code says why */ });
    if (input !== undefined) child.stdin.end(input); else child.stdin.end();
  });
}

// Runs ssh with captured output. input: a Buffer or string for stdin. Never throws for a failed command.
function capture(target, { command, batch = true, input, env = process.env, timeoutMs = 120000, stderrTo = null } = {}) {
  const bin = sshBin(env);
  return captureProgram(bin.file, [...bin.pre, ...sshArgv(target, { batch, command, env })], { input, env, timeoutMs, stderrTo });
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

// Plain words for what ssh said (the same reasons and wording as desktop/src-tauri/src/remote/explain.rs).
// Returns {reason, message} or null. reason: host_key_changed, host_key, auth_key, auth, unreachable, askpass.
function explainSsh(stderr, host, display = host) {
  const all = String(stderr || '');
  const low = all.toLowerCase();
  if (low.includes('remote host identification has changed') || (low.includes('host key for') && low.includes('has changed'))) {
    return { reason: 'host_key_changed', message: `The identity (host key) of ${host} has changed since you last connected, so Teknik did not connect. This happens when that computer was reinstalled, and also when someone is intercepting the connection. Ask whoever runs ${host} whether its key changed. Only if it did, remove the old key with \`ssh-keygen -R ${host}\` in a terminal, then try again and check the new fingerprint.` };
  }
  if (low.includes('host key verification failed') || low.includes('no matching host key')) {
    return { reason: 'host_key', message: `The identity of ${host} was not confirmed, so Teknik did not connect. Try again and check the fingerprint ssh shows before you trust it.` };
  }
  if (low.includes('teknik-askpass') || (low.includes('ssh_askpass') && (low.includes('no such file') || low.includes('exec')))) {
    return { reason: 'askpass', message: `ssh could not ask for your password through Teknik. Run \`ssh ${display}\` once in a terminal, or set up an SSH key for this computer.` };
  }
  const denied = all.split(/\r?\n/).reverse().find((l) => l.includes('Permission denied ('));
  if (denied) {
    const methods = denied.split('Permission denied (')[1].toLowerCase();
    if (!methods.includes('password') && !methods.includes('keyboard-interactive')) {
      return { reason: 'auth_key', message: `${host} only signs in with SSH keys, and none of the keys on this computer is allowed there. Run \`teknik remote key-setup ${display}\` to set one up, or add your public key to ~/.ssh/authorized_keys on ${host} another way.` };
    }
    return { reason: 'auth', message: `${host} did not accept the sign-in. Check the user name and password (or key passphrase) and try again, or run \`teknik remote key-setup ${display}\` to sign in with a key.` };
  }
  if (low.includes('too many authentication failures')) {
    return { reason: 'auth', message: `${host} stopped the sign-in after too many tries (ssh offered too many keys). Set up one SSH key for this computer, or set IdentitiesOnly in your ssh config.` };
  }
  if (low.includes('could not resolve hostname') || low.includes('name or service not known') || low.includes('nodename nor servname')) {
    return { reason: 'unreachable', message: `Could not find a computer called ${host}. Check the name, or add it to your ssh config.` };
  }
  if (low.includes('connection refused')) {
    return { reason: 'unreachable', message: `${host} is reachable but does not accept ssh on that port. Check that its ssh server runs, and the port.` };
  }
  if (/timed out|no route to host|network is unreachable|connection reset|kex_exchange_identification/.test(low)) {
    return { reason: 'unreachable', message: `Could not reach ${host}. Check that it is on and that this computer can reach it (network, VPN, firewall).` };
  }
  return null;
}

function sshFailed(target, r, what) {
  const known = r.code === 255 ? explainSsh(r.stderr, target.host || target.display, target.display) : null;
  if (known) { const e = new CliError(`${what} on ${target.display} failed. ${known.message}`, { type: 'ssh_failed', exit: EXIT.failed }); e.reason = known.reason; return e; }
  const line = lastLine(r.stderr);
  return new CliError(`${what} on ${target.display} failed${line ? `: ${line}` : ` (ssh exit ${r.code})`}.`, { type: 'ssh_failed', exit: EXIT.failed });
}

module.exports = { SENTINEL, shq, sshBin, controlDir, baseOptions, sshArgv, teknikCommand, shCommand, afterSentinel, capture, captureProgram, interactive, lastLine, sshFailed, explainSsh, askpassActive, CONTROL_DIR_MAX };
