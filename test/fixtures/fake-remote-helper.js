#!/usr/bin/env node
'use strict';
// A stand-in for `ssh <target> teknik remote --stdio` (contract section 33), used through TEKNIK_SSH_BIN by the
// desktop's remote folders until WP-R3a's real helper (packages/cli/remote) lands, and by
// test/code-remote-adapter.test.js. It takes ssh's argv, never connects anywhere, and serves the JSON-RPC methods on
// THIS computer's files (paths are absolute, as on a remote).
//
//   node fake-remote-helper.js -T -o BatchMode=yes ... -- <target> "sh -lc '... remote --stdio'"
//   node fake-remote-helper.js -t ... -- <target> "cd '/srv/app' && exec \"${SHELL:-sh}\" -l"   (terminal: runs it with sh)
//
// Environment:
//   FAKE_REMOTE_MODE      ok (default) | missing (exit 127, no sentinel) | ssh-fail (exit 255) | old (no sentinel, exit 0)
//   FAKE_REMOTE_HOME      what hello.home says (default: os.homedir())
//   FAKE_REMOTE_LOG       append every line received on stdin here (traffic capture for tests)
//   FAKE_REMOTE_ARGV_LOG  append the argv as one JSON line here
//   FAKE_SSH_PROMPTS      host key and password questions first, through SSH_ASKPASS (fake-ssh-auth.js)
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const argv = process.argv.slice(2);
if (process.env.FAKE_REMOTE_ARGV_LOG) fs.appendFileSync(process.env.FAKE_REMOTE_ARGV_LOG, JSON.stringify(argv) + '\n');
const dd = argv.indexOf('--');
const target = dd >= 0 ? argv[dd + 1] : null;
const remoteCmd = dd >= 0 ? argv.slice(dd + 2).join(' ') : '';
const mode = process.env.FAKE_REMOTE_MODE || 'ok';

if (!target) { process.stderr.write('usage: ssh [options] -- destination command\n'); process.exit(255); }
if (mode === 'ssh-fail') { process.stderr.write(`${target}: Permission denied (publickey).\n`); process.exit(255); }
// Sign-in questions (FAKE_SSH_PROMPTS, FAKE_SSH_PASSWORD) through SSH_ASKPASS, as OpenSSH asks them.
require('./fake-ssh-auth').authenticate({ target, batch: argv.includes('BatchMode=yes'), remoteHome: process.env.FAKE_REMOTE_HOME });
if (!/remote[\s\S]*--stdio/.test(remoteCmd)) {
  // The terminal: run the remote command here with sh, stdio inherited (the desktop gives it a PTY).
  const r = spawnSync('/bin/sh', ['-c', remoteCmd || 'exec "${SHELL:-sh}" -l'], { stdio: 'inherit' });
  process.exit(r.status === null ? 1 : r.status);
}
if (mode === 'missing') { process.stderr.write('sh: 1: exec: /home/me/.local/bin/teknik: not found\n'); process.exit(127); }
if (mode === 'old') { process.stdout.write('Usage: teknik <command>\n'); process.exit(0); }

const MAX_READ = 20 * 1024 * 1024;
const GIT_ALLOWED = ['status', 'diff', 'show', 'add', 'restore', 'commit', 'branch', 'switch', 'log', 'rev-parse'];
class RpcErr extends Error { constructor(message, code = -32000) { super(message); this.code = code; } }

const send = (o) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\n');

function checkName(name) {
  const n = String(name || '').trim();
  if (!n || n === '.' || n === '..' || /[/\\]/.test(n)) throw new RpcErr(`"${name}" is not a valid name`);
  return n;
}
const osErr = (e) => new RpcErr(e && e.message ? e.message : String(e));

function listDir({ dir }) {
  let ents;
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { throw osErr(e); }
  const out = ents.map((d) => {
    const p = path.join(dir, d.name);
    let isDir = d.isDirectory();
    if (d.isSymbolicLink()) { try { isDir = fs.statSync(p).isDirectory(); } catch { isDir = false; } }
    return { name: d.name, path: p, dir: isDir };
  });
  out.sort((a, b) => (a.dir === b.dir ? (a.name.toLowerCase() < b.name.toLowerCase() ? -1 : a.name.toLowerCase() > b.name.toLowerCase() ? 1 : 0) : a.dir ? -1 : 1));
  return out;
}

function readFile({ path: p }) {
  let st; try { st = fs.statSync(p); } catch (e) { throw osErr(e); }
  if (st.size > MAX_READ) throw new RpcErr('This file is too large to open in the editor (over 20 MB).');
  const buf = fs.readFileSync(p);
  try { return new TextDecoder('utf-8', { fatal: true }).decode(buf); } catch { throw new RpcErr('This file is not text (or not UTF-8), so it cannot be opened here.'); }
}

function create({ dir, name }, folder) {
  const n = checkName(name); const p = path.join(dir, n);
  try {
    if (folder) fs.mkdirSync(p); else fs.writeFileSync(p, '', { flag: 'wx' });
  } catch (e) { if (e.code === 'EEXIST') throw new RpcErr(`${n} already exists`); throw osErr(e); }
  return p;
}

function rename({ path: p, newName }) {
  const n = checkName(newName); const to = path.join(path.dirname(p), n);
  if (fs.existsSync(to)) throw new RpcErr(`${n} already exists`);
  try { fs.renameSync(p, to); } catch (e) { throw osErr(e); }
  return to;
}

function remove({ path: p }) {
  try {
    const st = fs.lstatSync(p);
    if (st.isDirectory() && !st.isSymbolicLink()) fs.rmSync(p, { recursive: true }); else fs.unlinkSync(p);
  } catch (e) { throw osErr(e); }
  return null;
}

const cancelled = new Set();
async function search({ root, query, caseSensitive, max }, id) {
  if (!query) return [];
  const cap = Math.min(Number(max) || 2000, 10000);
  const hits = []; const q = caseSensitive ? query : query.toLowerCase();
  const walk = async (dir) => {
    let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const d of ents) {
      if (hits.length >= cap || cancelled.has(id)) return;
      if (d.name.startsWith('.')) continue;
      const p = path.join(dir, d.name);
      if (d.isDirectory()) { await walk(p); continue; }
      if (!d.isFile()) continue;
      let buf; try { const st = fs.statSync(p); if (st.size > 2 * 1024 * 1024) continue; buf = fs.readFileSync(p); } catch { continue; }
      if (buf.subarray(0, 8000).includes(0)) continue;
      const lines = buf.toString('utf8').split('\n');
      lines.forEach((line, i) => {
        if (hits.length >= cap) return;
        const at = (caseSensitive ? line : line.toLowerCase()).indexOf(q);
        if (at >= 0) hits.push({ path: p, line: i + 1, col: [...line.slice(0, at)].length + 1, text: [...line].slice(0, 300).join('') });
      });
      await new Promise((r) => setImmediate(r)); // let $/cancel in
    }
  };
  await walk(root);
  cancelled.delete(id);
  return hits;
}

function gitRun({ cwd, args }) {
  if (!Array.isArray(args) || !args.length) throw new RpcErr('no git command');
  if (!GIT_ALLOWED.includes(args[0])) throw new RpcErr(`git ${args[0]} is not allowed here`);
  if (args.some((a) => String(a).includes('\0'))) throw new RpcErr('bad argument');
  if (args[0] === 'switch' && args.slice(1).some((a) => a.startsWith('-') && a !== '--')) throw new RpcErr('bad branch name');
  const r = spawnSync('git', ['-c', 'core.quotepath=off', '-c', 'color.ui=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' } });
  if (r.error) throw osErr(r.error);
  return { code: r.status === null ? -1 : r.status, stdout: r.stdout, stderr: r.stderr };
}

const lsps = new Map(); let nextLsp = 0;
function lspStart({ command, args, cwd }) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args || [], { cwd: cwd || undefined, stdio: ['pipe', 'pipe', 'ignore'] });
    child.once('error', (e) => reject(new RpcErr(`could not start ${command}: ${e.message}`)));
    child.once('spawn', () => {
      const id = ++nextLsp; lsps.set(id, child);
      let buf = Buffer.alloc(0);
      child.stdout.on('data', (c) => {
        buf = Buffer.concat([buf, c]);
        for (;;) {
          const h = buf.indexOf('\r\n\r\n'); if (h < 0) break;
          const m = /Content-Length:\s*(\d+)/i.exec(buf.subarray(0, h).toString());
          if (!m) { buf = buf.subarray(h + 4); continue; }
          const n = Number(m[1]); if (buf.length < h + 4 + n) break;
          send({ method: 'lsp.message', params: { id, message: buf.subarray(h + 4, h + 4 + n).toString('utf8') } });
          buf = buf.subarray(h + 4 + n);
        }
      });
      child.once('exit', () => { lsps.delete(id); send({ method: 'lsp.exit', params: { id } }); });
      resolve(id);
    });
  });
}
function lspSend({ id, message }) {
  const c = lsps.get(id); if (!c) throw new RpcErr('language server is not running');
  c.stdin.write(`Content-Length: ${Buffer.byteLength(message)}\r\n\r\n${message}`); return null;
}
function lspStop({ id }) { const c = lsps.get(id); if (c) { lsps.delete(id); c.kill(); } return null; }
const stopAll = () => { for (const c of lsps.values()) c.kill(); lsps.clear(); };

const METHODS = {
  hello: () => ({ protocol: 1, version: '0.0.0-fake', platform: process.platform === 'darwin' ? 'darwin' : 'linux', hostname: process.env.FAKE_REMOTE_HOSTNAME || 'fakehost',
    home: process.env.FAKE_REMOTE_HOME || os.homedir(), features: { fs: true, search: true, git: true, lsp: true, pty: false } }),
  'fs.listDir': listDir, 'fs.readFile': readFile, 'fs.writeFile': ({ path: p, text }) => { try { fs.writeFileSync(p, text); } catch (e) { throw osErr(e); } return null; },
  'fs.createFile': (p) => create(p, false), 'fs.createDir': (p) => create(p, true), 'fs.rename': rename, 'fs.remove': remove,
  search, 'git.run': gitRun, 'lsp.start': lspStart, 'lsp.send': lspSend, 'lsp.stop': lspStop,
  shutdown: () => { setImmediate(() => { stopAll(); process.exit(0); }); return null; },
};

// A login banner on stdout before the sentinel, as a chatty shell profile would print.
process.stdout.write('Welcome to the fake remote\n\x1eTEKNIK RPC 1\n');
let pending = '';
process.stdin.on('data', (chunk) => {
  pending += chunk.toString('utf8');
  let i;
  while ((i = pending.indexOf('\n')) >= 0) {
    const line = pending.slice(0, i); pending = pending.slice(i + 1);
    if (!line.trim()) continue;
    if (process.env.FAKE_REMOTE_LOG) fs.appendFileSync(process.env.FAKE_REMOTE_LOG, line + '\n');
    let msg; try { msg = JSON.parse(line); } catch { send({ id: null, error: { code: -32700, message: 'Parse error' } }); continue; }
    if (msg.method === '$/cancel') { if (msg.params) cancelled.add(msg.params.id); continue; }
    const fn = METHODS[msg.method];
    if (msg.id === undefined || msg.id === null) continue;
    if (!fn) { send({ id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } }); continue; }
    if (!msg.params || typeof msg.params !== 'object') { send({ id: msg.id, error: { code: -32602, message: 'Invalid params' } }); continue; }
    Promise.resolve().then(() => fn(msg.params, msg.id))
      .then((result) => send({ id: msg.id, result: result === undefined ? null : result }))
      .catch((e) => send({ id: msg.id, error: { code: e.code || -32000, message: e.message } }));
  }
});
process.stdin.on('end', () => { stopAll(); process.exit(0); });
