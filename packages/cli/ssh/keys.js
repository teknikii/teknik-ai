'use strict';
// `teknik remote key-setup <target>`: sign in to another computer with an SSH key instead of a password
// (docs/contracts.md section 32, "Key setup"; the desktop does the same in desktop/src-tauri/src/remote/keys.rs).
//
// 1. Look for a key in ~/.ssh (only the .pub files are read). None: offer to make one with the system ssh-keygen
//    (ed25519, ~/.ssh/id_ed25519, never over an existing file). ssh-keygen asks for the optional passphrase itself,
//    on this terminal; Teknik never sees it.
// 2. Show the public key, so it can be copied elsewhere too.
// 3. Offer to put it on the target: ssh-copy-id when it is here (and the system ssh is used), else one `sh -c` over
//    ssh that creates ~/.ssh (700) and authorized_keys (600) there, skips a key that is already in it and appends it
//    otherwise. ssh asks for the password there once (on this terminal, or through the app's askpass).
// Private keys are never read, copied or stored; passwords never pass through Teknik.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { CliError, EXIT, usage } = require('../errors');
const pt = require('../passthrough');
const ssh = require('./ssh');

const KEY_NAMES = ['id_ed25519', 'id_ecdsa', 'id_ed25519_sk', 'id_ecdsa_sk', 'id_rsa'];
const DEFAULT_KEY = 'id_ed25519';
const ADDED = 'TEKNIK-KEY-ADDED';
const PRESENT = 'TEKNIK-KEY-PRESENT';
const MAX_PUB = 16 * 1024;

function sshDir(env = process.env) {
  if (env.TEKNIK_SSH_DIR) return path.resolve(env.TEKNIK_SSH_DIR);
  const home = process.platform === 'win32' ? (env.USERPROFILE || env.HOME) : env.HOME;
  return path.join(home || os.homedir(), '.ssh');
}

// A public key line safe for authorized_keys (the rules of keys.rs public_key): {kind, line} or null.
function publicKey(text) {
  const line = String(text || '').trim();
  // eslint-disable-next-line no-control-regex
  if (!line || line.length > MAX_PUB || /[\u0000-\u001f\u007f]/.test(line)) return null;
  const [kind, data] = line.split(' ');
  if (!kind || !data) return null;
  const known = /^(ssh-|ecdsa-sha2-|sk-)/.test(kind) && /^[A-Za-z0-9@.-]+$/.test(kind);
  if (!known || data.length < 16 || !/^[A-Za-z0-9+/=]+$/.test(data)) return null;
  return { kind, line };
}

function findKeys(dir) {
  const out = [];
  for (const n of KEY_NAMES) {
    const pub = path.join(dir, `${n}.pub`);
    let st; try { st = fs.statSync(pub); } catch { continue; }
    if (!st.isFile() || st.size > MAX_PUB) continue;
    const k = publicKey(fs.readFileSync(pub, 'utf8'));
    if (k) out.push({ path: path.join(dir, n), pub_path: pub, kind: k.kind, public_key: k.line });
  }
  return out;
}

// {file, pre}: TEKNIK_SSH_KEYGEN_BIN (tests; a .js file there is run with this Node) or the system ssh-keygen.
function keygenBin(env = process.env) {
  const b = env.TEKNIK_SSH_KEYGEN_BIN;
  if (b) return /\.c?js$/i.test(b) ? { file: process.execPath, pre: [b] } : { file: b, pre: [] };
  return { file: 'ssh-keygen', pre: [] };
}

// ssh-keygen's argv. No -N unless there is no terminal (then: no passphrase, said out loud first).
function keygenArgs(file, comment, { emptyPassphrase = false } = {}) {
  const a = ['-t', 'ed25519', '-f', file, '-C', comment];
  if (emptyPassphrase) a.push('-N', '');
  return a;
}

// The script that adds `key` to ~/.ssh/authorized_keys on the remote (the same as keys.rs install_script).
function installScript(key) {
  return [
    'umask 077',
    'D="$HOME/.ssh"; F="$D/authorized_keys"',
    'mkdir -p "$D" && chmod 700 "$D" && touch "$F" && chmod 600 "$F" || exit 3',
    `K=${ssh.shq(key)}`,
    `if grep -qxF "$K" "$F"; then echo ${PRESENT}; exit 0; fi`,
    'if [ -s "$F" ] && [ -n "$(tail -c 1 "$F")" ]; then echo >> "$F"; fi',
    `printf '%s\\n' "$K" >> "$F" && echo ${ADDED}`,
  ].join('\n');
}

// ssh-copy-id, when it can be used: POSIX, the system ssh (it runs `ssh` itself, so not with TEKNIK_SSH_BIN).
function copyIdBin(env = process.env, platform = process.platform) {
  if (env.TEKNIK_SSH_COPY_ID_BIN) return env.TEKNIK_SSH_COPY_ID_BIN;
  if (platform === 'win32' || env.TEKNIK_SSH_BIN) return null;
  return pt.which('ssh-copy-id', env);
}

function copyIdArgs(target, pubPath, { env = process.env } = {}) {
  const a = ['-i', pubPath];
  if (target.port) a.push('-p', String(target.port));
  a.push(...ssh.baseOptions({ env, batch: false }), '--', target.destination);
  return a;
}

const comment = (env = process.env) => {
  const clean = (s) => String(s || '').trim().replace(/[^A-Za-z0-9._-]/g, '').slice(0, 60);
  const user = clean(env.USER || env.USERNAME || (() => { try { return os.userInfo().username; } catch { return ''; } })());
  const host = clean(os.hostname());
  return user && host ? `${user}@${host}` : user || (host ? `teknik@${host}` : 'teknik');
};

// Runs a program on this terminal (stdio inherited). Resolves its exit code.
function runHere(file, argv, { env, stdin = 'inherit' }) {
  return new Promise((resolve, reject) => {
    let child;
    try { child = spawn(file, argv, { env, stdio: [stdin, 'inherit', 'inherit'] }); } catch (e) { reject(e); return; }
    child.on('error', (e) => reject(new CliError(e.code === 'ENOENT' ? `${file} was not found. Install the OpenSSH client.` : `Could not run ${file}: ${e.message}`, { type: 'ssh_missing' })));
    child.on('exit', (code, signal) => resolve(code === null ? pt.signalCode(signal) : code));
  });
}

async function ask(ctx, question, yes, flag = '--yes') {
  if (yes) return true;
  if (!ctx.prompt.interactive) throw usage(`${question} There is no terminal to ask in: pass ${flag} to say yes.`);
  return ctx.prompt.confirm(question, { def: true });
}

// Make ~/.ssh/id_ed25519. Resolves the new key's entry.
async function createKey(ctx, dir, { yes }) {
  const file = path.join(dir, DEFAULT_KEY);
  if (fs.existsSync(file) || fs.existsSync(`${file}.pub`)) {
    throw new CliError(`${file} already exists. Teknik never replaces a key; use it, or make its .pub again with \`ssh-keygen -y -f ${file}\`.`, { type: 'key_exists' });
  }
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tty = !!ctx.prompt.interactive;
  if (!tty) ctx.note('There is no terminal to type a passphrase in, so the new key has none. Add one later with `ssh-keygen -p`.');
  else ctx.note('ssh-keygen asks for a passphrase next. It protects the key file; press Enter twice for none.');
  const bin = keygenBin(ctx.env);
  const code = await runHere(bin.file, [...bin.pre, ...keygenArgs(file, comment(ctx.env), { emptyPassphrase: !tty })], { env: ctx.env, stdin: tty ? 'inherit' : 'ignore' });
  if (code !== 0) throw new CliError(`ssh-keygen could not make the key (exit ${code}).`, { type: 'keygen_failed' });
  const k = findKeys(dir).find((x) => x.path === file);
  if (!k) throw new CliError(`ssh-keygen finished, but ${file}.pub is not there.`, { type: 'keygen_failed' });
  return k;
}

// Put `key` on `target`. Resolves {added, already, method}.
async function installKey(ctx, target, key) {
  const env = ctx.env;
  const copyId = copyIdBin(env);
  if (copyId) {
    const code = await runHere(copyId, copyIdArgs(target, key.pub_path, { env }), { env, stdin: ctx.prompt.interactive ? 'inherit' : 'ignore' });
    if (code !== 0) throw new CliError(`ssh-copy-id could not add the key on ${target.display} (exit ${code}).`, { type: 'ssh_failed' });
    return { added: true, already: false, method: 'ssh-copy-id' };
  }
  // The password prompt comes from ssh itself (this terminal, or the app's askpass): no BatchMode here.
  const r = await ssh.capture(target, { command: ssh.shCommand(installScript(key.public_key)), batch: false, env, timeoutMs: 600000, stderrTo: ctx.stderr });
  if (r.code !== 0 || !(r.stdout.includes(ADDED) || r.stdout.includes(PRESENT))) throw ssh.sshFailed(target, r, 'Adding the key');
  const already = r.stdout.includes(PRESENT);
  return { added: !already, already, method: 'ssh' };
}

// opts: {yes}. Resolves {key, created, public_key, host, added, already, method}.
async function keySetup(ctx, target, opts = {}) {
  const dir = sshDir(ctx.env);
  let keys = findKeys(dir);
  let created = false;
  if (!keys.length) {
    const ok = await ask(ctx, `There is no SSH key on this computer yet. Make one at ${path.join(dir, DEFAULT_KEY)} with ssh-keygen?`, opts.yes);
    if (!ok) throw new CliError('No key was made. Nothing changed.', { type: 'declined', exit: EXIT.failed });
    keys = [await createKey(ctx, dir, opts)];
    created = true;
  }
  const key = keys[0];
  ctx.note(`Your public key (${key.pub_path}). It is safe to share; you can paste it anywhere a public key is asked for:`);
  ctx.note(`  ${key.public_key}`);
  const ok = await ask(ctx, `Add this public key to ~/.ssh/authorized_keys on ${target.display}? ssh may ask for your password there once.`, opts.yes);
  if (!ok) return { key: key.pub_path, created, public_key: key.public_key, host: target.display, added: false, already: false, method: null };
  const r = await installKey(ctx, target, key);
  return { key: key.pub_path, created, public_key: key.public_key, host: target.display, ...r };
}

module.exports = { keySetup, findKeys, publicKey, installScript, keygenArgs, copyIdBin, copyIdArgs, sshDir, KEY_NAMES, ADDED, PRESENT };
