'use strict';
// Remote folders in the Code view (contract section 33, WP-R3b).
// 1. adapter-remote.js has every function adapter-tauri.js has, and sends files, search, git and language servers
//    to the helper (remote_call) and the terminal to remote_pty_spawn, never to the local commands.
// 2. The Code view in Chromium against test/fixtures/fake-remote-helper.js (a stand-in for `ssh <target> teknik
//    remote --stdio`): tree, open, save, search, git status, a language-server message, the terminal call, the
//    missing-helper screen, and a traffic capture that shows no AI key and no prompt going to ssh.
// Tauri is replaced by a small bridge: window.__TAURI__.core.invoke posts to the test server, which does what
// src-tauri/src/remote does (spawn the "ssh" with the same argv shape, skip to the sentinel, NDJSON JSON-RPC).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn, execFileSync } = require('child_process');
const { pathToFileURL } = require('url');

const ROOT = path.join(__dirname, '..');
const ED = path.join(ROOT, 'desktop');
const SRC = path.join(ED, 'code', 'src');
const HELPER = path.join(__dirname, 'fixtures', 'fake-remote-helper.js');
const FAKE_SSH = path.join(__dirname, 'fixtures', 'fake-ssh.js');
const FAKE_ASKPASS = path.join(__dirname, 'fixtures', 'fake-askpass.js');
const FAKE_KEYGEN = path.join(__dirname, 'fixtures', 'fake-ssh-keygen.js');
const net = require('net');
const crypto = require('crypto');
const cliSsh = require('../packages/cli/ssh/ssh');
const cliKeys = require('../packages/cli/ssh/keys');
const ESBUILD = path.join(ED, 'node_modules', 'esbuild');
const PW = process.env.PLAYWRIGHT_CORE || '/tmp/claude-1001/-srv/3a895e85-f957-5a6e-a91d-0afd13916c91/scratchpad/appvendor/node_modules/playwright-core';
const CHROME = process.env.CHROMIUM || '/usr/bin/chromium';
const skipBuild = !fs.existsSync(ESBUILD) && 'desktop/node_modules/esbuild is missing';
const skipBrowser = skipBuild || ((!fs.existsSync(PW) || !fs.existsSync(CHROME)) && 'playwright-core or Chromium is missing');

let M = null; let bundleDir = null;
async function modules() {
  if (M) return M;
  const esbuild = require(ESBUILD);
  bundleDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-remote-adapter-'));
  await esbuild.build({
    entryPoints: { tauri: path.join(SRC, 'adapter-tauri.js'), remote: path.join(SRC, 'adapter-remote.js'), dialog: path.join(SRC, 'remote-dialog.js'), history: path.join(SRC, 'history.js') },
    bundle: true, format: 'esm', platform: 'neutral', outdir: bundleDir, outExtension: { '.js': '.mjs' }, splitting: true, logLevel: 'error',
  });
  const load = (n) => import(pathToFileURL(path.join(bundleDir, `${n}.mjs`)).href);
  M = { tauri: await load('tauri'), remote: await load('remote'), dialog: await load('dialog'), history: await load('history') };
  return M;
}

function fakeTauri() {
  const calls = [];
  const listeners = [];
  return {
    calls, listeners,
    T: {
      core: { invoke: async (cmd, args) => { calls.push({ cmd, args }); if (cmd === 'remote_connect') return { hello: { protocol: 1, home: '/home/me', features: { lsp: true } }, target: 'me@vps', host: 'vps' }; if (cmd === 'git_run' || cmd === 'remote_call' && args.method === 'git.run') return { code: 0, stdout: 'true\n', stderr: '' }; return []; } },
      event: { listen: async (event) => { listeners.push(event); return () => {}; } },
    },
  };
}

// Every function in an adapter, as dotted paths (terminal.spawn, git.status, ...).
function shape(o, prefix = '') {
  const out = [];
  for (const k of Object.keys(o)) {
    const v = o[k];
    if (typeof v === 'function') out.push(prefix + k);
    else if (v && typeof v === 'object' && !Array.isArray(v)) out.push(...shape(v, `${prefix}${k}.`));
  }
  return out.sort();
}

test('adapter-remote has every function adapter-tauri has', { skip: skipBuild }, async () => {
  const { tauri, remote } = await modules();
  const saved = globalThis.window; globalThis.window = { __TAURI__: fakeTauri().T };
  try {
    const local = shape(tauri.createTauriAdapter());
    const far = shape(remote.createRemoteAdapter({ T: fakeTauri().T, target: 'me@vps' }));
    const missing = local.filter((k) => !far.includes(k));
    assert.deepEqual(missing, [], 'adapter-remote.js lacks these adapter-tauri.js functions');
    assert.ok(local.length > 30, `${local.length} functions compared`);
  } finally { globalThis.window = saved; }
});

test('files, search, git and language servers go to the helper; the terminal to remote_pty_spawn', { skip: skipBuild }, async () => {
  const { remote } = await modules();
  const f = fakeTauri();
  const a = remote.createRemoteAdapter({ T: f.T, target: 'me@vps' });
  assert.equal(a.lsp.available, false, 'not before hello');
  await a.connect();
  assert.equal(a.lsp.available, true, 'hello.features.lsp');
  assert.equal(a.host, 'vps');
  f.calls.length = 0;
  await a.listDir('/srv'); await a.readFile('/srv/a'); await a.writeFile('/srv/a', 'x'); await a.createFile('/srv', 'b'); await a.createDir('/srv', 'c');
  await a.rename('/srv/a', 'd'); await a.remove('/srv/d'); await a.search('/srv', 'q', { caseSensitive: true, max: 5 });
  await a.git.isRepo('/srv'); await a.lsp.start('tsserver', ['--stdio'], '/srv'); await a.lsp.send(1, '{}'); await a.lsp.stop(1);
  const methods = f.calls.map((c) => (c.cmd === 'remote_call' ? c.args.method : c.cmd));
  assert.deepEqual(methods, ['fs.listDir', 'fs.readFile', 'fs.writeFile', 'fs.createFile', 'fs.createDir', 'fs.rename', 'fs.remove', 'search', 'git.run', 'lsp.start', 'lsp.send', 'lsp.stop']);
  // Parameters keep the camelCase adapter-tauri.js sends (contract section 33).
  assert.deepEqual(f.calls[5].args.params, { path: '/srv/a', newName: 'd' });
  assert.deepEqual(f.calls[7].args.params, { root: '/srv', query: 'q', caseSensitive: true, max: 5 });
  assert.deepEqual(f.calls[8].args.params, { cwd: '/srv', args: ['rev-parse', '--is-inside-work-tree'] });
  assert.deepEqual(f.calls[9].args.params, { command: 'tsserver', args: ['--stdio'], cwd: '/srv' });
  f.calls.length = 0;
  await a.terminal.spawn('/srv', 100, 30); await a.terminal.write(1, 'ls\r'); await a.terminal.resize(1, 90, 20); await a.terminal.kill(1);
  assert.deepEqual(f.calls.map((c) => c.cmd), ['remote_pty_spawn', 'pty_write', 'pty_resize', 'pty_kill']);
  assert.deepEqual(f.calls[0].args, { cwd: '/srv', cols: 100, rows: 30 });
  // Sign-in, host name and updates stay local.
  f.calls.length = 0;
  await a.credentials.get(); await a.hostName(); await a.checkUpdates();
  assert.deepEqual(f.calls.map((c) => c.cmd), ['code_credentials_get', 'code_host_name', 'check_updates']);
  const LOCAL = new Set(['list_dir', 'read_file', 'write_file', 'create_file', 'create_dir', 'rename_path', 'remove_path', 'search', 'git_run', 'lsp_start', 'lsp_send', 'lsp_stop', 'pty_spawn']);
  assert.ok(!f.calls.some((c) => LOCAL.has(c.cmd)));
  a.lsp.onMessage(() => {});
  assert.ok(f.listeners.includes('remote-lsp-message') && f.listeners.includes('remote-closed'));
  assert.ok(!f.listeners.includes('lsp-message'), 'local language-server events are not mixed in');
  assert.equal(a.fileUri('/srv/my app/x.ts'), 'file:///srv/my%20app/x.ts', 'the server runs on the remote: plain remote path');
  assert.equal(remote.expandHome('~/site', '/home/me/'), '/home/me/site');
  assert.equal(remote.expandHome('~', '/home/me'), '/home/me');
  assert.equal(remote.expandHome('/srv', '/home/me'), '/srv');
});

test('dialog helpers: target and folder checks match the Rust rules', { skip: skipBuild }, async () => {
  const { dialog } = await modules();
  for (const bad of ['-oProxyCommand=x', 'host;rm', 'a b', "o'k", 'h`id`', 'h$x', 'h|x', 'h&', '']) assert.ok(dialog.targetProblem(bad), bad);
  for (const ok of ['me@vps', 'vps', 'me@vps:2222', 'ssh://me@vps', 'me@[::1]:22']) assert.equal(dialog.targetProblem(ok), null, ok);
  assert.deepEqual(dialog.splitTarget('me@vps:/srv/app'), { target: 'me@vps', folder: '/srv/app' });
  assert.deepEqual(dialog.splitTarget('me@vps:2222:~/site'), { target: 'me@vps:2222', folder: '~/site' });
  assert.deepEqual(dialog.splitTarget('me@[::1]:22:/x'), { target: 'me@[::1]:22', folder: '/x' });
  assert.deepEqual(dialog.splitTarget('ssh://me@vps:2222/srv/app'), { target: 'ssh://me@vps:2222', folder: '/srv/app' });
  assert.deepEqual(dialog.splitTarget('vps'), { target: 'vps', folder: '' });
  for (const ok of ['/', '~', '~/x', '/srv/my app']) assert.equal(dialog.folderProblem(ok), null, ok);
  for (const bad of ['', 'srv', '~me', '/a\nb']) assert.ok(dialog.folderProblem(bad), bad);
});

test('history: a remote folder adds meta.remote next to meta.folder', { skip: skipBuild }, async () => {
  const { history } = await modules();
  const store = { convs: new Map(), msgs: [], async getConversation(id) { return this.convs.get(id) || null; }, async putConversation(c) { this.convs.set(c.id, c); }, async addMessage(m) { this.msgs.push(m); } };
  const h = new history.CodeHistory({ target: () => ({ mode: 'own', modelRef: 'p::m' }), folder: () => '/srv/app', remote: () => 'me@vps', store });
  await h.sync([{ role: 'user', content: 'hi' }]);
  assert.deepEqual(store.convs.get(h.id).meta, { folder: '/srv/app', remote: 'me@vps' });
  const sent = [];
  const core = new history.CodeHistory({ target: () => ({ mode: 'core', core: 'http://core.test', key: 'tk_x', model: 'm' }), folder: () => '/srv/app', remote: () => 'me@vps',
    fetchImpl: async (url, o) => { sent.push({ url, body: JSON.parse(o.body) }); return { ok: true, json: async () => ({ id: 'c1' }) }; } });
  await core.sync([{ role: 'user', content: 'hi' }]);
  assert.deepEqual(sent[0].body.meta, { folder: '/srv/app', remote: 'me@vps' });
  assert.equal(history.remoteMeta('x'.repeat(256)), null);
  assert.equal(history.remoteMeta('a\nb'), null);
  const local = new history.CodeHistory({ target: () => ({ mode: 'own' }), folder: () => '/srv/app', store });
  await local.sync([{ role: 'user', content: 'hi' }]);
  assert.deepEqual(store.convs.get(local.id).meta, { folder: '/srv/app' }, 'a local folder has no meta.remote');
});

test.after(() => { if (bundleDir) fs.rmSync(bundleDir, { recursive: true, force: true }); });

/* ------------------------------------------------------------------------------------------------------------ */
/* The Code view in Chromium against the fake helper                                                              */
/* ------------------------------------------------------------------------------------------------------------ */

// What src-tauri/src/remote/ssh.rs builds (argv after the program), kept here to drive the fake the same way.
const shq = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;
const remoteCmd = (args) => `sh -lc ${shq(`T=$(command -v teknik || echo "$HOME/.local/bin/teknik"); exec "$T" ${args.map(shq).join(' ')}`)}`;
// No BatchMode: ssh's questions come to the window through askpass (src-tauri/src/remote/askpass.rs).
const rpcArgv = (target) => ['-T', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3', '--', target, remoteCmd(['remote', '--stdio'])];

// What src-tauri/src/remote/askpass.rs does: a 127.0.0.1 listener with a random token per ssh run; each question
// becomes a remote-askpass event, answered by remote_askpass_answer. The fake askpass program speaks the same wire.
function askServer(emit) {
  const pending = new Map(); let next = 0; const asked = [];
  const token = crypto.randomBytes(32).toString('hex');
  const kindOf = (p, hint) => (/authenticity of host|continue connecting/i.test(p) ? 'hostkey' : hint === 'confirm' ? 'confirm' : /passphrase/i.test(p) ? 'passphrase' : /password/i.test(p) ? 'password' : 'text');
  const srv = net.createServer((sock) => {
    let buf = '';
    sock.on('error', () => {});
    sock.on('data', (d) => {
      buf += d; const i = buf.indexOf('\n'); if (i < 0) return;
      const r = JSON.parse(buf.slice(0, i));
      if (r.v !== 1 || r.token !== token) { sock.end('{"ok":false}\n'); return; }
      const id = ++next; const kind = kindOf(r.prompt, r.hint);
      asked.push({ id, kind, prompt: r.prompt });
      pending.set(id, (answer) => {
        const a = answer === null || answer === undefined ? null : kind === 'hostkey' ? (String(answer).trim().toLowerCase() === 'yes' ? 'yes' : 'no') : String(answer);
        sock.end(JSON.stringify(a === null ? { ok: false } : { ok: true, answer: a }) + '\n');
      });
      emit('remote-askpass', { id, kind, prompt: r.prompt, host: 'me@vps' });
    });
  });
  srv.listen(0, '127.0.0.1');
  return {
    asked,
    answer(id, a) { const f = pending.get(id); if (!f) throw 'this question is no longer open'; pending.delete(id); f(a); emit('remote-askpass-done', { id }); },
    env: () => ({ SSH_ASKPASS: FAKE_ASKPASS, SSH_ASKPASS_REQUIRE: 'force', TEKNIK_ASKPASS_PORT: String(srv.address().port), TEKNIK_ASKPASS_TOKEN: token }),
    close() { srv.close(); },
  };
}

// conn_err in mod.rs: kind ssh carries reason and key_help (explain.rs, the same rules as the CLI's explainSsh).
function sshError(target, log) {
  const host = target.replace(/^.*@/, '');
  const known = cliSsh.explainSsh(log.join('\n'), host, target);
  return { kind: 'ssh', message: known ? known.message : `ssh could not connect to ${host}`, host, target, log, reason: known ? known.reason : null,
    key_help: !!known && ['auth', 'auth_key', 'askpass'].includes(known.reason), can_install: true, install_command: `teknik remote install ${target}` };
}

// The bridge: Tauri commands of one remote window, served over HTTP to the page.
function bridge({ env, sshDir = null }) {
  let conn = null; const events = new Set(); const invoked = []; const children = new Set();
  const emit = (event, payload) => { for (const res of events) res.write(`data: ${JSON.stringify({ event, payload })}\n\n`); };
  const ask = askServer(emit);
  function connect(target) {
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [HELPER, ...rpcArgv(target)], { env: { ...process.env, ...env(), ...ask.env() }, stdio: ['pipe', 'pipe', 'pipe'] });
      children.add(child); child.on('exit', () => children.delete(child));
      const c = { child, next: 0, pending: new Map(), started: false, buf: '', log: [] };
      child.stderr.on('data', (d) => c.log.push(...String(d).split('\n').filter(Boolean)));
      child.stdout.on('data', (d) => {
        c.buf += d.toString('utf8');
        if (!c.started) { const i = c.buf.indexOf('\x1eTEKNIK RPC 1\n'); if (i < 0) return; c.buf = c.buf.slice(i + 14); c.started = true; }
        let n;
        while ((n = c.buf.indexOf('\n')) >= 0) {
          const line = c.buf.slice(0, n); c.buf = c.buf.slice(n + 1); if (!line.trim()) continue;
          const m = JSON.parse(line);
          if (m.method === 'lsp.message') emit('remote-lsp-message', m.params);
          else if (m.method === 'lsp.exit') emit('remote-lsp-exit', m.params);
          else if (c.pending.has(m.id)) { const p = c.pending.get(m.id); c.pending.delete(m.id); if (m.error) p.reject(m.error.message); else p.resolve(m.result); }
        }
      });
      c.call = (method, params) => new Promise((res, rej) => { const id = ++c.next; c.pending.set(id, { resolve: res, reject: rej }); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); });
      child.on('exit', (code) => {
        for (const p of c.pending.values()) p.reject('closed');
        if (!c.started) reject(code === 255 ? sshError(target, c.log) : { kind: 'missing_helper', message: `Teknik is not installed on ${target}, or it is too old for remote folders.`, host: target, log: c.log, can_install: true, install_command: `teknik remote install ${target}` });
      });
      const timer = setInterval(() => { if (c.started) { clearInterval(timer); c.call('hello', { client: 'teknik-desktop', version: 'test', protocol: 1 }).then((h) => { conn = c; resolve({ hello: h, target, host: target.replace(/^.*@/, '') }); }, reject); } }, 10);
      child.on('exit', () => clearInterval(timer));
    });
  }
  async function invoke(cmd, args) {
    invoked.push({ cmd, args });
    switch (cmd) {
      case 'remote_connect': return connect(args.target);
      case 'remote_call': if (!conn) throw 'not connected to the remote; reopen the folder'; return conn.call(args.method, args.params);
      case 'remote_disconnect': if (conn) conn.child.stdin.end(); conn = null; return null;
      case 'remote_recent': return [{ target: 'me@vps', path: '/srv/other', opened_at: '2026-12-20T10:00:00Z' }];
      case 'remote_pty_spawn': return 7;
      case 'remote_install': return { installed: true, version: 'test', host: 'vps', path: '~/.local/bin/teknik' };
      case 'remote_askpass_answer': return ask.answer(args.id, args.answer);
      // remote_key_* as in mod.rs, with the fake ssh-keygen and the fake ssh (stdout must end; stderr is kept).
      case 'remote_key_status': return { keys: cliKeys.findKeys(sshDir), default_path: path.join(sshDir, 'id_ed25519'), can_create: !fs.existsSync(path.join(sshDir, 'id_ed25519')), askpass: true };
      case 'remote_key_create': {
        fs.mkdirSync(sshDir, { recursive: true, mode: 0o700 });
        const r = require('child_process').spawnSync(process.execPath, [FAKE_KEYGEN, ...cliKeys.keygenArgs(path.join(sshDir, 'id_ed25519'), 'me@laptop', { emptyPassphrase: !args.passphrase })], { encoding: 'utf8' });
        if (r.status !== 0) throw r.stderr;
        return cliKeys.findKeys(sshDir)[0];
      }
      case 'remote_key_install': {
        const key = cliKeys.findKeys(sshDir).find((k) => k.pub_path === args.pubPath);
        if (!key) throw 'Pick one of the public keys in ~/.ssh.';
        const r = await cliSsh.captureProgram(process.execPath, [FAKE_SSH, '-T', '-o', 'ServerAliveInterval=15', '--', args.target, cliSsh.shCommand(cliKeys.installScript(key.public_key))], { env: { ...process.env, ...env(), ...ask.env() } });
        if (r.code !== 0) { const k = cliSsh.explainSsh(r.stderr, args.target.replace(/^.*@/, ''), args.target); throw k ? k.message : r.stderr; }
        const already = r.stdout.includes(cliKeys.PRESENT);
        return { added: !already, already, method: 'ssh', key: key.pub_path };
      }
      case 'code_credentials_get': return null;
      case 'code_host_name': return 'laptop';
      case 'get_auto_updates': return true;
      default: return null;
    }
  }
  return {
    invoked, emit, asked: ask.asked, stop() { for (const c of children) c.kill(); for (const r of events) r.end(); ask.close(); },
    handle(req, res) {
      if (req.url === '/__events') { res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' }); res.write(': hi\n\n'); events.add(res); req.on('close', () => events.delete(res)); return true; }
      if (req.url === '/__invoke' && req.method === 'POST') {
        let body = ''; req.on('data', (d) => { body += d; });
        req.on('end', async () => {
          const { cmd, args } = JSON.parse(body);
          try { const r = await invoke(cmd, args || {}); res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: r === undefined ? null : r })); }
          catch (e) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ err: e })); }
        });
        return true;
      }
      return false;
    },
  };
}

// Injected before the page's own scripts: window.__TAURI__ backed by the bridge.
function tauriShim() {
  const handlers = new Map();
  const es = new EventSource('/__events');
  es.onmessage = (m) => { const { event, payload } = JSON.parse(m.data); for (const h of handlers.get(event) || []) h({ payload }); };
  window.__TAURI__ = {
    core: { invoke: async (cmd, args) => { const r = await fetch('/__invoke', { method: 'POST', body: JSON.stringify({ cmd, args }) }); const j = await r.json(); if ('err' in j) throw j.err; return j.ok; } },
    event: { listen: async (event, cb) => { if (!handlers.has(event)) handlers.set(event, new Set()); handlers.get(event).add(cb); return () => handlers.get(event).delete(cb); } },
  };
}

// A model that answers anything (OpenAI-compatible streaming, CORS open).
const SECRET = 'sk-test-remote-secret-0123456789';
const PROMPT = 'PROMPT-MARKER explain this file';
const seenByModel = [];
function provider() {
  const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': 'GET, POST, OPTIONS' };
  return http.createServer((req, res) => {
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
    if (req.url.endsWith('/models')) { res.writeHead(200, { ...cors, 'content-type': 'application/json' }); return res.end(JSON.stringify({ data: [{ id: 'm' }] })); }
    let body = ''; req.on('data', (c) => { body += c; });
    req.on('end', () => {
      seenByModel.push({ auth: req.headers.authorization, body });
      res.writeHead(200, { ...cors, 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'It starts a server.' } }] })}\n\n`);
      res.end('data: [DONE]\n\n');
    });
  });
}

const listenOn = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));

test('the Code view on a remote folder through the fake helper', { skip: skipBrowser }, async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-remote-view-'));
  const out = path.join(tmp, 'dist');
  const home = path.join(tmp, 'home');
  const app = path.join(home, 'app');
  const traffic = path.join(tmp, 'traffic.ndjson');
  const argvLog = path.join(tmp, 'argv.ndjson');
  fs.mkdirSync(path.join(app, 'src'), { recursive: true });
  fs.mkdirSync(path.join(app, '.hidden'));
  fs.writeFileSync(path.join(app, 'src', 'server.js'), "const port = 3000;\nexport function slugify(s) { return s; }\n");
  fs.writeFileSync(path.join(app, 'README.md'), '# app\n');
  fs.writeFileSync(path.join(app, '.hidden', 'x.js'), 'slugify\n');
  const git = (...a) => execFileSync('git', a, { cwd: app, stdio: 'pipe', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
  git('init', '-q'); git('add', '.'); git('commit', '-qm', 'init');
  // A tiny language server on the "remote": answers initialize and publishes one diagnostic message.
  const lspPath = path.join(tmp, 'fake-lsp.js');
  fs.writeFileSync(lspPath, `let b=Buffer.alloc(0);const w=(o)=>{const s=JSON.stringify(o);process.stdout.write('Content-Length: '+Buffer.byteLength(s)+'\\r\\n\\r\\n'+s);};
process.stdin.on('data',(c)=>{b=Buffer.concat([b,c]);for(;;){const h=b.indexOf('\\r\\n\\r\\n');if(h<0)return;const n=+/Content-Length: (\\d+)/.exec(b.slice(0,h))[1];if(b.length<h+4+n)return;const m=JSON.parse(b.slice(h+4,h+4+n));b=b.slice(h+4+n);
require('fs').appendFileSync(${JSON.stringify(path.join(tmp, 'lsp-seen.ndjson'))},JSON.stringify(m)+'\\n');
if(m.method==='initialize')w({jsonrpc:'2.0',id:m.id,result:{capabilities:{textDocumentSync:1}}});
else if(m.method==='textDocument/didOpen')w({jsonrpc:'2.0',method:'textDocument/publishDiagnostics',params:{uri:m.params.textDocument.uri,diagnostics:[{range:{start:{line:0,character:6},end:{line:0,character:10}},severity:2,message:'REMOTE-LSP-HELLO'}]}});
else if(m.id!==undefined)w({jsonrpc:'2.0',id:m.id,result:null});}});`);

  execFileSync(process.execPath, [path.join(ED, 'scripts', 'build-code.mjs'), out], { cwd: ED });
  let mode = 'ok';
  const br = bridge({ env: () => ({ FAKE_REMOTE_MODE: mode, FAKE_REMOTE_HOME: home, FAKE_REMOTE_LOG: traffic, FAKE_REMOTE_ARGV_LOG: argvLog }) });
  const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };
  const web = http.createServer((req, res) => {
    if (br.handle(req, res)) return;
    const p = path.normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname)).replace(/^[/\\]+/, '');
    const file = path.join(out, p || 'index.html');
    if (!file.startsWith(out)) { res.writeHead(403); return res.end(); }
    fs.readFile(file, (err, body) => { if (err) { res.writeHead(404); return res.end(); } res.writeHead(200, { 'content-type': types[path.extname(file)] || 'application/octet-stream' }); res.end(body); });
  });
  const prov = provider();
  const webUrl = `http://127.0.0.1:${await listenOn(web)}`;
  const provUrl = `http://127.0.0.1:${await listenOn(prov)}`;
  const { chromium } = require(PW);
  const browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
  t.after(async () => { await browser.close(); br.stop(); web.closeAllConnections(); web.close(); prov.closeAllConnections(); prov.close(); fs.rmSync(tmp, { recursive: true, force: true }); });
  const errors = [];
  const page = await (await browser.newContext({ viewport: { width: 1400, height: 880 } })).newPage();
  page.on('pageerror', (e) => errors.push(e.message));
  await page.addInitScript(tauriShim);
  // The language server command (node + the fake server) goes in through settings, as a user would set it.
  await page.addInitScript(({ url, key, node, lsp }) => {
    localStorage.setItem('teknik.code.settings', JSON.stringify({ lsp: true, servers: { javascript: { command: node, args: [lsp] } },
      ai: { mode: 'own', preset: 'custom', kind: 'openai', baseUrl: `${url}/v1`, apiKey: key, model: 'm' } }));
  }, { url: provUrl, key: SECRET, node: process.execPath, lsp: lspPath });

  const q = new URLSearchParams({ remote: 'me@vps', folder: '~/app' });
  await page.goto(`${webUrl}/index.html?${q}`);

  // Connected: the folder opened at hello.home + /app, with the remote in the title and status bar.
  await page.waitForSelector(`.tree-row[data-path="${path.join(app, 'src')}"]`);
  // RD3: the project sidebar names the folder and where it is; the title bar chip has the path on that server.
  assert.equal(await page.textContent('#folder-name'), 'app');
  assert.equal(await page.textContent('#ps-where'), 'vps');
  assert.match(await page.textContent('#chip-folder'), / on vps$/);
  assert.match(await page.title(), /^app on vps - Teknik Code$/);
  assert.equal(await page.getAttribute('#st-remote', 'data-state'), 'ready');
  const argv = JSON.parse(fs.readFileSync(argvLog, 'utf8').trim().split('\n')[0]);
  assert.ok(!argv.includes('BatchMode=yes') && argv[argv.indexOf('--') + 1] === 'me@vps', 'questions go to the window, so no BatchMode');
  assert.ok(!argv.some((a) => /StrictHostKeyChecking/.test(a)));

  // Open, edit, save: the file on the "remote" changes.
  await page.click(`.tree-row[data-path="${path.join(app, 'src')}"]`);
  await page.click(`.tree-row[data-path="${path.join(app, 'src', 'server.js')}"]`);
  await page.waitForSelector('.tab.active:has-text("server.js")');
  await page.click('.cm-content');
  await page.keyboard.press('Control+End');
  await page.keyboard.type('// saved over ssh\n');
  await page.keyboard.press('Control+s');
  await page.waitForFunction(() => !document.querySelector('.tab.active.dirty'));
  assert.match(fs.readFileSync(path.join(app, 'src', 'server.js'), 'utf8'), /\/\/ saved over ssh/);

  // The language server ran on the remote side, and its diagnostic came back as a remote-lsp-message.
  await page.waitForFunction(() => document.querySelector('.cm-lintRange, .cm-lintRange-warning, .cm-lint-marker'), null, { timeout: 15000 });
  const lspSeen = fs.readFileSync(path.join(tmp, 'lsp-seen.ndjson'), 'utf8');
  assert.match(lspSeen, /"rootUri":"file:\/\/[^"]*\/home\/app"/, 'rootUri is the remote path');

  // Search: hits from the remote folder, hidden folders skipped.
  await page.keyboard.press('Control+Shift+F');
  await page.fill('.search-input', 'slugify');
  await page.waitForSelector('.sr-hit');
  assert.match(await page.textContent('.search-summary'), /1 results in 1 files/);

  // Git status of the remote repository.
  await page.click('.side-tab[data-side="git"]');
  await page.waitForSelector('#git-count:not([hidden])');
  assert.equal(await page.textContent('#git-count'), '1');
  assert.match(await page.textContent('#st-branch'), /\(1 changed\)/);

  // The terminal is a local PTY running ssh -t: the window asks remote_pty_spawn for the open folder.
  await page.keyboard.press('Control+`');
  await page.waitForFunction(() => true);
  await new Promise((r) => setTimeout(r, 200));
  const pty = br.invoked.find((c) => c.cmd === 'remote_pty_spawn');
  assert.ok(pty, 'remote_pty_spawn called'); assert.equal(pty.args.cwd, app);
  assert.ok(!br.invoked.some((c) => c.cmd === 'pty_spawn' || c.cmd === 'list_dir' || c.cmd === 'read_file' || c.cmd === 'git_run' || c.cmd === 'search' || c.cmd === 'lsp_start'), 'no local file, git, search or language-server command from a remote window');

  // Ask the AI about the file: the prompt and the key go to the model only, never over ssh.
  await page.keyboard.press('Control+l');
  await page.click('.seg:has-text("Ask")');
  await page.fill('.ai-input', PROMPT);
  await page.keyboard.press('Enter');
  await page.waitForSelector('.ai-msg:has-text("It starts a server.")');
  assert.ok(seenByModel.some((r) => r.auth === `Bearer ${SECRET}` && r.body.includes('PROMPT-MARKER')), 'the model got the prompt with the key');
  const wire = fs.readFileSync(traffic, 'utf8') + fs.readFileSync(argvLog, 'utf8');
  assert.ok(wire.includes('fs.readFile') && wire.includes('git.run'), 'the capture has the window traffic');
  assert.ok(!wire.includes(SECRET), 'no AI key over ssh');
  assert.ok(!wire.includes('PROMPT-MARKER'), 'no prompt over ssh');
  assert.ok(!wire.includes('It starts a server.'), 'no AI answer over ssh');

  // Recent remotes on the welcome list come from Rust.
  assert.deepEqual(errors, []);

  // A missing helper: the window explains it and offers the install, and installs only on the click.
  mode = 'missing';
  const page2 = await (await browser.newContext({ viewport: { width: 1200, height: 800 } })).newPage();
  page2.on('pageerror', (e) => errors.push(e.message));
  await page2.addInitScript(tauriShim);
  await page2.goto(`${webUrl}/index.html?${new URLSearchParams({ remote: 'me@other', folder: '/srv/app' })}`);
  await page2.waitForSelector('.remote-problem');
  assert.match(await page2.textContent('.remote-problem h1'), /Teknik is not on other yet|not on me@other yet/);
  assert.ok(await page2.isVisible('#remote-install'));
  assert.ok(!br.invoked.some((c) => c.cmd === 'remote_install'), 'nothing installed before the click');
  mode = 'ok';
  await page2.click('#remote-install');
  await page2.waitForSelector('#st-remote[data-state="ready"]');
  assert.ok(await page2.evaluate(() => document.getElementById('remote-problem').hidden));
  assert.ok(br.invoked.some((c) => c.cmd === 'remote_install' && c.args.target === 'me@other'));

  // A local window: the welcome page offers "Open remote folder" and lists recent remotes.
  const page3 = await (await browser.newContext()).newPage();
  await page3.addInitScript(tauriShim);
  await page3.goto(`${webUrl}/index.html`);
  await page3.waitForSelector('#welcome-remotes:not([hidden]) .recent');
  assert.match(await page3.textContent('#welcome-remotes'), /Recent remotes.*other on me@vps/s);
  await page3.click('#welcome-remote');
  await page3.fill('.dlg-remote input >> nth=0', 'me@vps:/srv/site');
  await page3.click('.dlg-remote .btn.primary');
  await page3.waitForFunction(() => !document.querySelector('.dlg-remote'));
  const open = br.invoked.filter((c) => c.cmd === 'code_open_remote').pop();
  assert.deepEqual(open.args, { target: 'me@vps', folder: '/srv/site' });
  await page3.click('#welcome-remote');
  await page3.fill('.dlg-remote input >> nth=0', '-oProxyCommand=x');
  await page3.click('.dlg-remote .btn.primary');
  assert.match(await page3.textContent('.dlg-remote .dlg-error'), /not a valid ssh target/);
  assert.deepEqual(errors, []);
});

// WP-U4: ssh's questions in the window (fake ssh asks through SSH_ASKPASS -> fake askpass -> the bridge's askpass
// listener -> remote-askpass event -> the dialog -> remote_askpass_answer), plain errors, and the key setup.
test('password and host key questions appear in the window; a changed host key is refused; key setup', { skip: skipBrowser }, async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-remote-ask-'));
  const out = path.join(tmp, 'dist');
  const home = path.join(tmp, 'home');
  const state = path.join(tmp, 'state');
  const sshDir = path.join(tmp, 'local-ssh');
  fs.mkdirSync(path.join(home, 'app'), { recursive: true }); fs.mkdirSync(state);
  fs.writeFileSync(path.join(home, 'app', 'README.md'), '# app\n');
  execFileSync(process.execPath, [path.join(ED, 'scripts', 'build-code.mjs'), out], { cwd: ED });
  let prompts = 'hostkey,password';
  const br = bridge({ sshDir, env: () => ({ FAKE_REMOTE_HOME: home, FAKE_SSH_STATE: state, FAKE_SSH_PROMPTS: prompts, FAKE_SSH_PASSWORD: 'hunter2', FAKE_SSH_CLIENT_PUB: path.join(sshDir, 'id_ed25519.pub') }) });
  const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };
  const web = http.createServer((req, res) => {
    if (br.handle(req, res)) return;
    const p = path.normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname)).replace(/^[/\\]+/, '');
    const file = path.join(out, p || 'index.html');
    if (!file.startsWith(out)) { res.writeHead(403); return res.end(); }
    fs.readFile(file, (err, body) => { if (err) { res.writeHead(404); return res.end(); } res.writeHead(200, { 'content-type': types[path.extname(file)] || 'application/octet-stream' }); res.end(body); });
  });
  const webUrl = `http://127.0.0.1:${await listenOn(web)}`;
  const { chromium } = require(PW);
  const browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
  t.after(async () => { await browser.close(); br.stop(); web.closeAllConnections(); web.close(); fs.rmSync(tmp, { recursive: true, force: true }); });
  const errors = [];
  const open = async () => {
    const page = await (await browser.newContext({ viewport: { width: 1200, height: 800 } })).newPage();
    page.on('pageerror', (e) => errors.push(e.message));
    await page.addInitScript(tauriShim);
    await page.goto(`${webUrl}/index.html?${new URLSearchParams({ remote: 'me@vps', folder: '~/app' })}`);
    return page;
  };

  // 1. Unknown host: ssh's fingerprint question, never answered for the user; then the password.
  const page = await open();
  await page.waitForSelector('.askpass #askpass-yes');
  assert.match(await page.textContent('.askpass h3'), /Check the identity of me@vps/);
  assert.match(await page.textContent('.askpass .askpass-prompt'), /SHA256:FAKEfakeFAKEfake/);
  assert.equal(await page.evaluate(() => document.activeElement && document.activeElement.id), 'askpass-no', '"Do not connect" has the focus');
  await page.click('#askpass-yes');
  await page.waitForSelector('.askpass #askpass-input');
  assert.equal(await page.textContent('.askpass h3'), 'Password for me@vps');
  assert.equal(await page.getAttribute('#askpass-input', 'type'), 'password');
  await page.fill('#askpass-input', 'hunter2');
  await page.keyboard.press('Enter');
  await page.waitForSelector('#st-remote[data-state="ready"]');
  assert.deepEqual(br.asked.map((a) => a.kind), ['hostkey', 'password']);
  assert.ok(!(await page.$('.askpass')), 'no dialog left open');

  // 2. A wrong password, then Cancel: the window explains it and offers a key (and the host key is not asked again).
  br.asked.length = 0;
  const page2 = await open();
  await page2.waitForSelector('#askpass-input');
  await page2.fill('#askpass-input', 'nope'); await page2.keyboard.press('Enter');
  await page2.waitForFunction(() => document.querySelector('#askpass-input') && document.querySelector('#askpass-input').value === '');
  await page2.click('#askpass-cancel');
  await page2.waitForSelector('.remote-problem');
  assert.equal(await page2.textContent('.remote-problem h1'), 'Could not sign in to vps');
  assert.match(await page2.textContent('.remote-problem .rp-message'), /did not accept the sign-in/);
  assert.deepEqual(br.asked.map((a) => a.kind), ['password', 'password']);

  // 3. Key setup from there: make a key (ssh-keygen), see the public key, add it (one password question), retry.
  await page2.click('#remote-key-setup');
  await page2.waitForSelector('#keysetup-create');
  await page2.click('#keysetup-create');
  await page2.waitForSelector('#keysetup-pub');
  const pub = fs.readFileSync(path.join(sshDir, 'id_ed25519.pub'), 'utf8').trim();
  assert.equal(await page2.inputValue('#keysetup-pub'), pub);
  assert.equal(await page2.inputValue('.keysetup input[aria-label="Computer (ssh target)"]'), 'me@vps');
  await page2.click('#keysetup-install');
  await page2.waitForSelector('#askpass-input');
  await page2.fill('#askpass-input', 'hunter2'); await page2.keyboard.press('Enter');
  await page2.waitForFunction(() => /accepts this key now/.test(document.querySelector('.keysetup .dlg-error').textContent));
  assert.equal(fs.readFileSync(path.join(home, '.ssh', 'authorized_keys'), 'utf8'), `${pub}\n`);
  assert.ok(!fs.readFileSync(path.join(home, '.ssh', 'authorized_keys'), 'utf8').includes('PRIVATE'));
  br.asked.length = 0;
  await page2.click('#keysetup-close');
  await page2.waitForSelector('#st-remote[data-state="ready"]');
  assert.deepEqual(br.asked, [], 'signed in with the key: no question');

  // 4. A changed host key: refused, no question, no key offer, no way around it in the window.
  prompts = 'hostkey-changed';
  const page3 = await open();
  await page3.waitForSelector('.remote-problem');
  assert.equal(await page3.textContent('.remote-problem h1'), 'The identity of vps has changed');
  assert.match(await page3.textContent('.remote-problem .rp-message'), /ssh-keygen -R vps/);
  assert.ok(!(await page3.$('#remote-key-setup')) && !(await page3.$('.askpass')));
  assert.deepEqual(br.asked, []);

  // 5. "Open remote folder" offers the key setup too.
  const page4 = await (await browser.newContext()).newPage();
  await page4.addInitScript(tauriShim);
  await page4.goto(`${webUrl}/index.html`);
  await page4.click('#welcome-remote');
  await page4.fill('.dlg-remote input >> nth=0', 'me@vps:/srv/site');
  await page4.click('#remote-use-key');
  await page4.waitForSelector('#keysetup-pub');
  assert.equal(await page4.inputValue('.keysetup input[aria-label="Computer (ssh target)"]'), 'me@vps');
  assert.deepEqual(errors, []);
});
