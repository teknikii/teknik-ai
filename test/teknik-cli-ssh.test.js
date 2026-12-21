'use strict';
// `teknik code --ssh` and `teknik remote install` (packages/cli/ssh/*, docs/contracts.md section 32).
// Unit parts (every OS, also the Windows CI job): the target parser, the ssh argv per platform, remote command
// quoting, the ustar writer, the proxy (token, allowlist, streaming, limits, own AI) and the ticket rules.
// End to end (POSIX): the real `teknik` against test/fixtures/fake-ssh.js, a fake Core, a fake provider and a fake
// OpenCode on the "remote" (a temporary HOME with a clean environment). The essential check: the AI key (Core key or
// provider key) and the Core or provider address appear nowhere on the remote: not in its files, the ssh argv or the
// environment the remote gets.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn, spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const BIN = path.join(ROOT, 'packages', 'cli', 'bin', 'teknik.js');
const FAKE_SSH = path.join(__dirname, 'fixtures', 'fake-ssh.js');
const { parseTarget } = require('../packages/cli/ssh/target');
const ssh = require('../packages/cli/ssh/ssh');
const tar = require('../packages/cli/ssh/tar');
const proxy = require('../packages/cli/ssh/proxy');
const run = require('../packages/cli/ssh/run');
const inst = require('../packages/cli/ssh/install');
const keys = require('../packages/cli/ssh/keys');
const code = require('../packages/cli/commands/code');
const { Config } = require('../packages/cli/config');
const { CliError, EXIT } = require('../packages/cli/errors');

const WIN = process.platform === 'win32';
const CORE_KEY = 'tk_secret_core_key_5f2c9a';
const PROVIDER_KEY = 'sk-secret-provider-key-81d3e';

// ---------- small helpers ----------

function listen(handler) {
  return new Promise((resolve) => {
    const s = http.createServer(handler);
    s.listen(0, '127.0.0.1', () => resolve({ server: s, url: `http://127.0.0.1:${s.address().port}`, port: s.address().port }));
  });
}
const close = (s) => new Promise((r) => { s.close(() => r()); if (s.closeAllConnections) s.closeAllConnections(); });

function request(url, { method = 'GET', headers = {}, body } = {}) {
  const data = body === undefined ? undefined : (Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body)));
  return new Promise((resolve, reject) => {
    // content-length always: Node sends DELETE bodies without one otherwise.
    const req = http.request(url, { method, headers: { ...(data ? { 'content-type': 'application/json', 'content-length': data.length } : {}), ...headers } }, (res) => {
      const parts = [];
      res.on('data', (d) => parts.push(d));
      res.on('end', () => { const text = Buffer.concat(parts).toString('utf8'); let json = null; try { json = JSON.parse(text); } catch { /* text */ } resolve({ status: res.statusCode, headers: res.headers, text, json }); });
    });
    req.on('error', reject);
    // The proxy answers 413 before reading a too-large body. On macOS the rest of the upload then fails on the socket
    // (EPIPE or ECONNRESET) after the answer has arrived and Node has detached the request from it; without a listener
    // that error is uncaught and fails the whole file. Once per socket, as the keep-alive agent reuses them.
    req.on('socket', (s) => { if (!s[QUIET]) { s[QUIET] = true; s.on('error', () => {}); } });
    req.end(data);
  });
}
const QUIET = Symbol('quiet socket');

// A fake Core: records every request (method, url, authorization, body); answers chat as SSE in two parts.
async function fakeCore() {
  const seen = [];
  const s = await listen(async (req, res) => {
    const parts = []; for await (const c of req) parts.push(c);
    const body = Buffer.concat(parts).toString('utf8');
    seen.push({ method: req.method, url: req.url, auth: req.headers.authorization || null, xkey: req.headers['x-api-key'] || null, body });
    if (req.headers.authorization !== `Bearer ${CORE_KEY}`) { res.writeHead(401); res.end('{}'); return; }
    if (req.url === '/v1/chat/completions') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"choices":[{"delta":{"content":"hel"}}]}\n\n');
      setTimeout(() => { res.write('data: {"choices":[{"delta":{"content":"lo"}}]}\n\ndata: [DONE]\n\n'); res.end(); }, 150);
      return;
    }
    if (req.url.startsWith('/api/conversations/external/')) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ id: 'c1', echo: JSON.parse(body || '{}') })); return; }
    res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, url: req.url }));
  });
  return { ...s, seen };
}

// A fake OpenAI-compatible provider at <url>/v1 that wants PROVIDER_KEY.
async function fakeProvider() {
  const seen = [];
  const s = await listen(async (req, res) => {
    const parts = []; for await (const c of req) parts.push(c);
    seen.push({ method: req.method, url: req.url, auth: req.headers.authorization || null });
    if (req.headers.authorization !== `Bearer ${PROVIDER_KEY}`) { res.writeHead(401); res.end('{}'); return; }
    if (req.url === '/v1/models') { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"data":[{"id":"m1"}]}'); return; }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('data: {"choices":[{"delta":{"content":"own"}}]}\n\ndata: [DONE]\n\n');
  });
  return { ...s, seen };
}

const coreProfile = (core) => ({ name: 'home', kind: 'core', core, api_key: CORE_KEY });
const ownProfile = (base, kind = 'openai') => ({ name: 'mine', kind: 'local', provider: { preset: 'custom', kind, base_url: `${base}/v1`, model: 'm1' }, provider_key: PROVIDER_KEY });

// ---------- targets ----------

test('target parser: the forms people type', () => {
  const t = (s) => { const r = parseTarget(s); return [r.destination, r.port, r.path, r.display]; };
  assert.deepEqual(t('vps'), ['vps', null, null, 'vps']);
  assert.deepEqual(t('me@vps'), ['me@vps', null, null, 'me@vps']);
  assert.deepEqual(t('me@vps:/srv/app'), ['me@vps', null, '/srv/app', 'me@vps']);
  assert.deepEqual(t('me@vps:2222'), ['me@vps', 2222, null, 'me@vps:2222']);
  assert.deepEqual(t('me@vps:2222:~/src/app/'), ['me@vps', 2222, '~/src/app', 'me@vps:2222']);
  assert.deepEqual(t('me@vps.example.net:~'), ['me@vps.example.net', null, '~', 'me@vps.example.net']);
  assert.deepEqual(t('ssh://me@vps:2200/srv/app'), ['me@vps', 2200, '/srv/app', 'me@vps:2200']);
  assert.deepEqual(t('ssh://vps/~/x'), ['vps', null, '~/x', 'vps']);
  assert.deepEqual(t('me@[2001:db8::1]:22:/srv'), ['me@2001:db8::1', 22, '/srv', 'me@[2001:db8::1]:22']);
  assert.deepEqual(t('ssh://[::1]:2022'), ['::1', 2022, null, '[::1]:2022']);
});

test('target parser: refuses anything unsafe (exit 2, "not a valid ssh target")', () => {
  const bad = ['', '-oProxyCommand=x', '-p', 'host;rm -rf ~', 'host;rm', 'me@host:/a b', 'ho st', "me@h'x", 'me@"h"', 'h`id`', 'h$(id)', '$HOME',
    'a|b', 'a&b', 'a<b', 'a>b', 'h\nx', 'h\tx', 'h\x00', `h${'x'.repeat(260)}`, 'me@host:relative/path', 'me@host:', 'me@:22', 'me@host:99999',
    'me@-oProxyCommand=x', 'host:0', '[::1', 'user name@host', '@host'];
  for (const s of bad) {
    assert.throws(() => parseTarget(s), (e) => e instanceof CliError && e.exit === EXIT.usage && /not a valid ssh target/.test(e.message), JSON.stringify(s));
  }
});

// ---------- ssh argv ----------

test('ssh argv: ControlMaster only on POSIX, -- always before the target, ExitOnForwardFailure with -R, never risky options', () => {
  const t = parseTarget('me@vps:2222:/srv/app');
  const posix = ssh.sshArgv(t, { tty: true, forward: { remote: 50001, local: 40000 }, command: 'X', platform: 'linux', control: '/home/me/.local/share/teknik/run/ssh' });
  assert.deepEqual(posix, ['-t', '-o', 'ExitOnForwardFailure=yes', '-R', '127.0.0.1:50001:127.0.0.1:40000',
    '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3',
    '-o', 'ControlMaster=auto', '-o', 'ControlPath=/home/me/.local/share/teknik/run/ssh/%C', '-o', 'ControlPersist=60',
    '-p', '2222', '--', 'me@vps', 'X']);
  const win = ssh.sshArgv(t, { batch: true, command: 'X', platform: 'win32' });
  assert.deepEqual(win, ['-T', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3', '-o', 'BatchMode=yes', '-p', '2222', '--', 'me@vps', 'X']);
  assert.ok(!win.some((a) => /Control/.test(a)));
  for (const a of [posix, win]) {
    assert.equal(a[a.indexOf('--') + 1], 'me@vps');
    assert.ok(!a.some((x) => /StrictHostKeyChecking|UserKnownHostsFile|ProxyCommand/i.test(x)));
    assert.ok(!a.includes('-i'));
  }
  // A long TEKNIK_HOME (socket path too long) leaves ControlMaster out instead of breaking ssh.
  const long = ssh.baseOptions({ platform: 'linux', env: { TEKNIK_HOME: path.join(os.tmpdir(), 'x'.repeat(60)) } });
  assert.ok(!long.some((a) => /Control/.test(a)));
});

test('remote command: sh -lc, teknik or ~/.local/bin/teknik, every word quoted for POSIX sh', () => {
  const c = ssh.teknikCommand(['code', '--tunnel', '0123456789abcdef', "~/it's here", '--', 'run', 'fix $(rm -rf ~)']);
  assert.match(c, /^sh -lc '/);
  // A real sh runs it: the remote's teknik (here a script printing its words) gets every word back exactly.
  if (!WIN) {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-q-'));
    fs.writeFileSync(path.join(d, 'teknik'), '#!/bin/sh\nfor a in "$@"; do printf "%s\\n" "$a"; done\n', { mode: 0o755 });
    fakeSh(d);
    const r = spawnSync('/bin/sh', ['-c', c], { env: { PATH: `${d}:/usr/bin:/bin`, HOME: d }, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.stdout.split('\n').slice(0, -1), ['code', '--tunnel', '0123456789abcdef', "~/it's here", '--', 'run', 'fix $(rm -rf ~)']);
    // Without teknik on the PATH, ~/.local/bin/teknik is used.
    fs.mkdirSync(path.join(d, '.local', 'bin'), { recursive: true });
    fs.renameSync(path.join(d, 'teknik'), path.join(d, '.local', 'bin', 'teknik'));
    const r2 = spawnSync('/bin/sh', ['-c', c], { env: { PATH: `${d}:/usr/bin:/bin`, HOME: d }, encoding: 'utf8' });
    assert.equal(r2.stdout.split('\n')[0], 'code');
  }
  assert.equal(ssh.afterSentinel('motd banner\n\x1eTEKNIK VERSION 1\n{"a":1}\n', 'VERSION'), '{"a":1}\n');
  assert.equal(ssh.afterSentinel('no sentinel here', 'VERSION'), null);
});

// ---------- tar ----------

test('ustar: round trip, long names, modes; the CLI file set matches the install manifest', () => {
  const long = `${'d'.repeat(90)}/${'e'.repeat(60)}/file.js`;
  const buf = tar.ustar([{ name: 'bin/teknik.js', data: '#!/usr/bin/env node\n', mode: 0o755 }, { name: long, data: Buffer.alloc(1000, 65) }, { name: 'empty.js', data: '' }]);
  assert.equal(buf.length % 512, 0);
  const back = tar.untar(buf);
  assert.deepEqual(back.map((e) => [e.name, e.mode, e.data.length]), [['bin/teknik.js', 0o755, 20], [long, 0o644, 1000], ['empty.js', 0o644, 0]]);
  assert.throws(() => tar.ustar([{ name: '../x', data: '' }]));
  assert.throws(() => tar.ustar([{ name: '/abs', data: '' }]));
  const files = tar.cliFiles();
  const dests = files.map((f) => f.dest);
  assert.ok(dests.includes('bin/teknik.js') && dests.includes('ssh/proxy.js') && dests.includes('vendor/providers/index.js') && dests.includes('vendor/local-store/index.js'));
  assert.ok(!dests.some((d) => d.endsWith('.test.js') || d.includes('node_modules')));
  // The same vendor list as the install manifest (CLI_VENDOR in core/api/system.js, read as text: no Core deps here)
  // and install/teknik.sh copy_cli_from_checkout.
  const sys = fs.readFileSync(path.join(ROOT, 'core', 'api', 'system.js'), 'utf8');
  const block = sys.slice(sys.indexOf('const CLI_VENDOR'), sys.indexOf('function cliFiles'));
  const manifest = [...block.matchAll(/\['([\w-]+)', \[([^\]]*)\]\]/g)].map((m) => [m[1], [...m[2].matchAll(/'([^']+)'/g)].map((x) => x[1])]);
  assert.deepEqual(manifest, tar.VENDOR, 'same vendor files as /install/cli-manifest.json');
  const sh = fs.readFileSync(path.join(ROOT, 'install', 'teknik.sh'), 'utf8');
  for (const [pkg, names] of tar.VENDOR) for (const n of names) assert.ok(sh.includes(`${pkg}/${n}`), `teknik.sh copies ${pkg}/${n}`);
  if (!WIN) { // the system tar reads it
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-tar-'));
    fs.writeFileSync(path.join(d, 'a.tar'), buf);
    const r = spawnSync('tar', ['-xf', 'a.tar'], { cwd: d, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(fs.statSync(path.join(d, 'bin', 'teknik.js')).mode & 0o777, 0o755);
    assert.equal(fs.readFileSync(path.join(d, long)).length, 1000);
  }
});

// ---------- proxy ----------

test('proxy, Core profile: 401 without the token, allowlist, the real key put back on, SSE streams through', async () => {
  const core = await fakeCore();
  const T = proxy.token();
  const px = await proxy.startProxy({ profile: coreProfile(core.url), token: T, remote: 'me@vps' });
  try {
    const H = { authorization: `Bearer ${T}` };
    assert.equal((await request(`${px.url}/v1/models`)).status, 401);
    assert.equal((await request(`${px.url}/v1/models`, { headers: { authorization: `Bearer ${CORE_KEY}` } })).status, 401, 'the real key is not a tunnel token');
    const wrong = await request(`${px.url}/v1/models`, { headers: { authorization: `Bearer ${T.slice(0, -1)}x` } });
    assert.equal(wrong.status, 401); assert.equal(wrong.json.error.type, 'unauthorized');
    assert.equal((await request(`${px.url}/v1/models`, { headers: { 'x-api-key': T } })).status, 200, 'x-api-key is accepted the same way');
    for (const [method, p] of [['GET', '/api/keys'], ['POST', '/api/keys'], ['GET', '/api/engines'], ['POST', '/api/tools/pc_shell/run'], ['POST', '/api/tools/pc_write_file/run'],
      ['PATCH', '/api/settings'], ['DELETE', '/api/conversations/1'], ['GET', '/api/computers'], ['GET', '/api/device/x'], ['GET', '/api/security'], ['GET', '/api/admin/users'],
      ['GET', '/api/providers'], ['GET', '/api/conversations/../keys'], ['GET', '/api/conversations/%2e%2e/keys'], ['GET', '/api//keys'], ['GET', '/v1/embeddings'], ['GET', '/']]) {
      const r = await request(`${px.url}${p}`, { method, headers: H, body: method === 'GET' ? undefined : {} });
      assert.equal(r.status, 403, `${method} ${p}`);
      assert.equal(r.json.error.type, 'not_through_tunnel');
    }
    for (const [method, p] of [['GET', '/api/status'], ['GET', '/api/me'], ['GET', '/api/settings'], ['GET', '/api/memories'], ['GET', '/api/files/7'],
      ['GET', '/api/projects'], ['GET', '/api/projects/3'], ['POST', '/api/conversations/x/import'], ['GET', '/api/conversations?limit=2'],
      ['POST', '/api/tools/web_search/run'], ['POST', '/api/tools/remember/run'], ['DELETE', '/api/schedules/1'], ['GET', '/api/crew'], ['POST', '/api/approvals/1'], ['GET', '/api/live']]) {
      const r = await request(`${px.url}${p}`, { method, headers: H, body: method === 'GET' ? undefined : {} });
      assert.equal(r.status, 200, `${method} ${p}`);
    }
    for (const s of core.seen) { assert.equal(s.auth, `Bearer ${CORE_KEY}`); assert.equal(s.xkey, null); }
    assert.ok(!core.seen.some((s) => /keys|engines|pc_shell|computers|admin/.test(s.url)), 'refused paths never reach the Core');
    // meta.remote rides along with the plugin's conversation PUT.
    const put = await request(`${px.url}/api/conversations/external/oc-1`, { method: 'PUT', headers: H, body: { title: 't', meta: { folder: '/srv/app' } } });
    assert.deepEqual(put.json.echo.meta, { folder: '/srv/app', remote: 'me@vps' });
    // SSE: the first part arrives before the stream ends.
    const t0 = Date.now(); let firstAt = 0;
    const text = await new Promise((resolve, reject) => {
      const req = http.request(`${px.url}/v1/chat/completions`, { method: 'POST', headers: { ...H, 'content-type': 'application/json' } }, (res) => {
        let s = ''; res.on('data', (d) => { if (!firstAt) firstAt = Date.now(); s += d; }); res.on('end', () => resolve({ s, end: Date.now() }));
      });
      req.on('error', reject); req.end('{"model":"coder","stream":true,"messages":[]}');
    });
    assert.match(text.s, /hel[\s\S]*lo[\s\S]*\[DONE\]/);
    assert.ok(text.end - firstAt >= 100, `the first chunk was not held back (${firstAt - t0} ms, then ${text.end - firstAt} ms)`);
    // 25 MB in at most.
    const big = await request(`${px.url}/api/conversations/x/import`, { method: 'POST', headers: H, body: Buffer.alloc(proxy.MAX_BODY + 10, 32) }).catch((e) => ({ status: 413, e }));
    assert.equal(big.status, 413);
  } finally { await px.close(); await close(core.server); }
});

test('proxy, own AI: chat goes to the provider with its key, the plugin /api subset comes from the local store', async () => {
  const prov = await fakeProvider();
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-px-'));
  const { createStore } = require('../packages/local-store');
  const store = await createStore({ dir: path.join(d, 'local') });
  const T = proxy.token();
  const px = await proxy.startProxy({ profile: ownProfile(prov.url), token: T, remote: 'me@vps', models: { m1: { name: 'm1' } }, store });
  try {
    const H = { authorization: `Bearer ${T}` };
    const chat = await request(`${px.url}/v1/chat/completions`, { method: 'POST', headers: H, body: { model: 'm1', stream: true, messages: [{ role: 'user', content: 'hi' }] } });
    assert.equal(chat.status, 200); assert.match(chat.text, /own/);
    assert.equal((await request(`${px.url}/v1/models`, { headers: H })).json.data[0].id, 'm1');
    assert.deepEqual(prov.seen.map((s) => [s.url, s.auth]), [['/v1/chat/completions', `Bearer ${PROVIDER_KEY}`], ['/v1/models', `Bearer ${PROVIDER_KEY}`]]);
    const conv = await request(`${px.url}/api/conversations/external/oc-sess-1`, { method: 'PUT', headers: H, body: { title: 'Fix tests', meta: { folder: '/srv/app' } } });
    assert.equal(conv.status, 200);
    assert.equal(conv.json.source, 'cli');
    assert.deepEqual(conv.json.meta, { folder: '/srv/app', remote: 'me@vps' });
    const imp = await request(`${px.url}/api/conversations/${conv.json.id}/import`, { method: 'POST', headers: H, body: { messages: [{ external_id: 'm-1', role: 'user', content: 'hi' }] } });
    assert.equal(imp.status, 200);
    const got = await request(`${px.url}/api/conversations/external/oc-sess-1?messages=1`, { headers: H });
    assert.equal(got.json.messages.length, 1);
    assert.equal((await request(`${px.url}/api/status`, { headers: H })).json.mode, 'local');
    assert.equal((await request(`${px.url}/api/settings`, { headers: H })).status, 200);
    assert.equal((await request(`${px.url}/api/tools/remember/run`, { method: 'POST', headers: H, body: { args: { text: 'likes tabs' } } })).status, 200);
    assert.equal((await request(`${px.url}/api/memories`, { headers: H })).json.data.length, 1);
    for (const p of ['/api/keys', '/api/crew', '/api/tools/web_search/run', '/api/tools/pc_shell/run', '/api/engines']) {
      const r = await request(`${px.url}${p}`, { method: p.endsWith('/run') ? 'POST' : 'GET', headers: H, body: p.endsWith('/run') ? {} : undefined });
      assert.equal(r.status, 403, p); assert.equal(r.json.error.type, 'not_through_tunnel');
    }
    assert.equal((await request(`${px.url}/api/status`)).status, 401);
    // Stored in this computer's own-AI history, with meta.remote.
    const ix = JSON.parse(fs.readFileSync(path.join(d, 'local', 'index.json'), 'utf8'));
    assert.deepEqual(ix.conversations.map((c) => [c.external_id, c.source, c.meta.remote, c.meta.folder]), [['oc-sess-1', 'cli', 'me@vps', '/srv/app']]);
  } finally { await px.close(); await close(prov.server); }
});

test('proxy, own AI with an Anthropic provider: OpenAI chat in, /v1/messages with x-api-key out, OpenAI stream back', async () => {
  const seen = [];
  const anth = await listen(async (req, res) => {
    const parts = []; for await (const c of req) parts.push(c);
    seen.push({ url: req.url, key: req.headers['x-api-key'], auth: req.headers.authorization || null, body: JSON.parse(Buffer.concat(parts).toString('utf8')) });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const ev = (o) => res.write(`event: ${o.type}\ndata: ${JSON.stringify(o)}\n\n`);
    ev({ type: 'message_start', message: { usage: { input_tokens: 3 } } });
    ev({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
    ev({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'from claude' } });
    ev({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } });
    ev({ type: 'message_stop' });
    res.end();
  });
  const T = proxy.token();
  const providers = await require('../packages/cli/providers').loadProviders();
  const px = await proxy.startProxy({ profile: ownProfile(anth.url, 'anthropic'), token: T, models: { m1: {} }, providers });
  try {
    const r = await request(`${px.url}/v1/chat/completions`, { method: 'POST', headers: { authorization: `Bearer ${T}` }, body: { model: 'm1', stream: true, messages: [{ role: 'system', content: 'be brief' }, { role: 'user', content: 'hi' }] } });
    assert.equal(r.status, 200);
    assert.match(r.text, /"content":"from claude"/); assert.match(r.text, /\[DONE\]/);
    assert.equal(seen[0].url, '/v1/messages'); assert.equal(seen[0].key, PROVIDER_KEY); assert.equal(seen[0].auth, null);
    assert.equal(seen[0].body.system, 'be brief');
    const models = await request(`${px.url}/v1/models`, { headers: { authorization: `Bearer ${T}` } });
    assert.deepEqual(models.json.data.map((m) => m.id), ['m1']);
  } finally { await px.close(); await close(anth.server); }
});

test('the proxy answers the plugin the same way clientFromStore does (STORE_METHODS)', async () => {
  const lib = await import(require('url').pathToFileURL(path.join(ROOT, 'packages', 'opencode-plugin', 'lib.js')).href);
  const calls = [];
  const store = {};
  for (const m of [...lib.STORE_METHODS, 'listConversations']) store[m] = async (...a) => { calls.push([m, a]); return m === 'getConversation' ? { id: 'x' } : m === 'listMemories' ? [] : m === 'listConversations' ? [] : { ok: true }; };
  const plugin = lib.clientFromStore(store);
  const cases = [['PUT', '/api/conversations/external/e1', { title: 'a' }], ['GET', '/api/conversations/external/e1?messages=1'], ['POST', '/api/conversations/c1/import', { messages: [{ role: 'user', content: 'x' }] }],
    ['GET', '/api/settings'], ['GET', '/api/memories'], ['GET', '/api/conversations?limit=5&q=z'], ['GET', '/api/status'], ['POST', '/api/tools/recall/run', { args: { q: 'a' } }]];
  for (const [m, p, b] of cases) {
    calls.length = 0;
    const want = await plugin.call(m, p, b);
    const wantCalls = JSON.stringify(calls); calls.length = 0;
    const [pp, q] = p.split('?');
    const got = await proxy.storeAnswer(store, m, pp, q ? `?${q}` : '', Buffer.from(b ? JSON.stringify(b) : ''), null);
    assert.deepEqual(got, want, `${m} ${p}`);
    assert.equal(JSON.stringify(calls), wantCalls, `${m} ${p} store calls`);
  }
  assert.equal(await proxy.storeAnswer(store, 'GET', '/api/keys', '', Buffer.alloc(0), null), null);
});

// ---------- tickets ----------

test('ticket: read and deleted at once; refused when missing, expired, unknown, or readable by others', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-ticket-'));
  const env = { TEKNIK_CONFIG_DIR: d };
  const write = (id, t, mode = 0o600) => { fs.mkdirSync(path.join(d, 'tunnels'), { recursive: true }); const f = path.join(d, 'tunnels', `${id}.json`); fs.writeFileSync(f, JSON.stringify(t), { mode }); fs.chmodSync(f, mode); return f; };
  const good = run.ticket({ port: 50000, token: 'x'.repeat(43), kind: 'core', models: { coder: { name: 'C' } } });
  assert.equal(good.url, 'http://127.0.0.1:50000'); assert.equal(good.v, 1);
  assert.ok(Date.parse(good.expires_at) - Date.now() <= run.TICKET_TTL_MS);
  const id = run.newId(); assert.match(id, run.ID);
  const f = write(id, good);
  assert.deepEqual(run.takeTicket(id, env).token, good.token);
  assert.ok(!fs.existsSync(f), 'deleted after read');
  const refused = (why, fn) => assert.throws(fn, (e) => e instanceof CliError && e.exit === 1 && /this ssh ticket is not usable/.test(e.message), why);
  refused('again', () => run.takeTicket(id, env));
  refused('bad id', () => run.takeTicket('../../etc/passwd', env));
  const f2 = write('aaaaaaaaaaaaaaaa', { ...good, expires_at: new Date(Date.now() - 1000).toISOString() });
  refused('expired', () => run.takeTicket('aaaaaaaaaaaaaaaa', env));
  assert.ok(!fs.existsSync(f2), 'an expired ticket is deleted too');
  write('bbbbbbbbbbbbbbbb', { ...good, v: 2 }); refused('version', () => run.takeTicket('bbbbbbbbbbbbbbbb', env));
  write('cccccccccccccccc', { ...good, url: 'https://core.example.net' }); refused('address', () => run.takeTicket('cccccccccccccccc', env));
  if (!WIN) {
    write('dddddddddddddddd', good, 0o644); refused('mode', () => run.takeTicket('dddddddddddddddd', env));
    assert.ok(!fs.existsSync(path.join(d, 'tunnels', 'dddddddddddddddd.json')));
    fs.symlinkSync('/etc/hostname', path.join(d, 'tunnels', 'eeeeeeeeeeeeeeee.json'));
    refused('symlink', () => run.takeTicket('eeeeeeeeeeeeeeee', env));
  }
  // The config the remote OpenCode gets: provider over the tunnel, key by {env:...}, plugin pointed at the tunnel.
  const cfg = run.tunnelConfig(good, { pluginSpec: 'spec' });
  assert.equal(cfg.providers.teknik.settings.baseURL, 'http://127.0.0.1:50000/v1');
  assert.equal(cfg.providers.teknik.settings.apiKey, '{env:TEKNIK_API_KEY}');
  assert.equal(cfg.model, 'teknik/coder');
  assert.deepEqual([cfg.plugins[0].package, cfg.plugins[0].options.core, cfg.plugins[0].options.keyEnv], ['spec', 'http://127.0.0.1:50000', 'TEKNIK_API_KEY']);
  assert.ok(!JSON.stringify(cfg).includes(good.token), 'the token itself is not in the config');
});

test('code.js: --ssh, --install, --tunnel parse; bad combinations and bad targets are usage errors', () => {
  const o = code.parseArgs(['--ssh', 'me@vps:/srv/app', '--install', '--review', '--', 'run', 'x']);
  assert.deepEqual([o.ssh, o.install, o.review, o.opencode], ['me@vps:/srv/app', true, true, ['run', 'x']]);
  assert.deepEqual(run.tunnelArgs('0123456789abcdef', o, parseTarget(o.ssh)), ['code', '--tunnel', '0123456789abcdef', '--review', '/srv/app', '--', 'run', 'x']);
  assert.equal(code.parseArgs(['--tunnel', '0123456789abcdef', '/srv/app']).tunnel, '0123456789abcdef');
  for (const a of [['--install'], ['--ssh', 'vps', '--setup'], ['--ssh', 'vps', '--desktop'], ['--ssh', '-oProxyCommand=x'], ['--ssh', 'h;rm'], ['--node-from-nodejs-org']]) {
    assert.throws(() => code.parseArgs(a), (e) => e.exit === EXIT.usage, a.join(' '));
  }
});

test('probe output: banners before the sentinel are dropped; missing teknik and old Node are seen', () => {
  const ok = inst.parseProbe('Welcome!\n\x1eTEKNIK VERSION 1\n{"version":"0.7.0","protocol":{"tunnel":1,"rpc":0}}\n\x1eTEKNIK-SYS\nLinux x86_64\nv20.11.0\n/home/me\n');
  assert.equal(ok.teknik.version, '0.7.0'); assert.ok(inst.tunnelReady(ok)); assert.equal(ok.node, 'v20.11.0'); assert.equal(ok.home, '/home/me');
  const none = inst.parseProbe('motd {"version":"9"}\n\x1eTEKNIK-SYS\nLinux x86_64\nnone\n/home/me\n');
  assert.equal(none.teknik, null); assert.ok(!inst.tunnelReady(none)); assert.equal(none.node, null);
  assert.equal(inst.parseProbe('Permission denied').ok, false);
  assert.equal(inst.nodeMajor('v18.20.8'), 18);
});

// ---------- end to end over the fake ssh ----------

// The fake remote's `sh`: its login shells read no system profile (macOS /etc/profile runs path_helper, which would
// put the runner's own Node and tools first on the PATH).
function fakeSh(dir) {
  fs.writeFileSync(path.join(dir, 'sh'), '#!/bin/sh\nif [ "$1" = -lc ]; then shift; exec /bin/sh -c "$@"; fi\nexec /bin/sh "$@"\n', { mode: 0o755 });
}
const TOOLS = ['uname', 'tar', 'mkdir', 'mv', 'rm', 'cat', 'chmod', 'cp', 'ls', 'cut', 'grep', 'head', 'tail', 'touch', 'dirname', 'env', 'sleep', 'gzip'];
function remoteBin(dir, { node = true } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  fakeSh(dir);
  for (const t of TOOLS) {
    const f = ['/bin', '/usr/bin'].map((d) => path.join(d, t)).find((p) => fs.existsSync(p));
    if (f && !fs.existsSync(path.join(dir, t))) fs.symlinkSync(f, path.join(dir, t));
  }
  // Node 20 on the remote (this test's Node may be older): a shim that reports v20 and runs this Node.
  if (node) fs.writeFileSync(path.join(dir, 'node'), `#!/bin/sh\nif [ "$1" = -v ]; then echo v20.11.0; exit 0; fi\nexec "${process.execPath}" "$@"\n`, { mode: 0o755 });
  return dir;
}

// Fake OpenCode on the remote: records its args, cwd and whole environment, then talks to the tunnel like OpenCode
// and the Teknik plugin would, and records what came back.
const FAKE_OC = `#!${process.execPath}
const fs = require('fs');
const a = process.argv.slice(2);
if (a[0] === '--version') { console.log('2.6.4'); process.exit(0); }
(async () => {
  const cfg = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT);
  const base = cfg.providers.teknik.settings.baseURL;
  const core = process.env.TEKNIK_CORE;
  const H = { authorization: 'Bearer ' + process.env.TEKNIK_API_KEY, 'content-type': 'application/json' };
  const out = { args: a, cwd: process.cwd(), env: process.env, model: cfg.model, plugin: cfg.plugins[0].options };
  const r = await fetch(base + '/chat/completions', { method: 'POST', headers: H, body: JSON.stringify({ model: Object.keys(cfg.providers.teknik.models)[0], stream: true, messages: [{ role: 'user', content: 'hi' }] }) });
  out.chat = { status: r.status, text: await r.text() };
  const p = await fetch(core + '/api/conversations/external/oc-remote-1', { method: 'PUT', headers: H, body: JSON.stringify({ title: 'Remote work', meta: { folder: process.cwd() } }) });
  out.put = { status: p.status, json: await p.json() };
  out.keys = (await fetch(core + '/api/keys', { headers: H })).status;
  out.shell = (await fetch(core + '/api/tools/pc_shell/run', { method: 'POST', headers: H, body: '{}' })).status;
  out.noToken = (await fetch(core + '/api/status')).status;
  fs.appendFileSync(process.env.FAKE_OC_OUT, JSON.stringify(out) + '\\n');
  process.exit(Number(process.env.FAKE_OC_EXIT || 0));
})().catch((e) => { fs.appendFileSync(process.env.FAKE_OC_OUT, JSON.stringify({ error: String(e && e.stack) }) + '\\n'); process.exit(9); });
`;

function world({ node = true } = {}) {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tk-ssh-'))); // macOS: /var is /private/var
  const w = {
    root: d, local: path.join(d, 'local'), remote: path.join(d, 'remote'), state: path.join(d, 'state'),
    log: path.join(d, 'ssh.jsonl'), ocOut: path.join(d, 'oc.jsonl'), oc: path.join(d, 'remote-oc', 'opencode'),
  };
  for (const k of ['local', 'remote', 'state']) fs.mkdirSync(w[k], { recursive: true });
  fs.mkdirSync(path.dirname(w.oc), { recursive: true });
  fs.writeFileSync(w.oc, FAKE_OC, { mode: 0o755 });
  w.bin = remoteBin(path.join(d, 'remote-bin'), { node });
  fs.mkdirSync(path.join(w.remote, 'proj'), { recursive: true });
  return w;
}

function envFor(w, extra = {}) {
  const base = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^(TEKNIK_|FAKE_|OPENCODE_|XDG_)/.test(k) && k !== 'HOME') base[k] = v;
  return {
    ...base, HOME: w.local, NO_COLOR: '1',
    TEKNIK_HOME: path.join(w.local, 'data'), TEKNIK_CONFIG_DIR: path.join(w.local, 'cfg'),
    TEKNIK_SSH_BIN: FAKE_SSH, FAKE_SSH_LOG: w.log, FAKE_SSH_STATE: w.state, FAKE_REMOTE_HOME: w.remote, FAKE_REMOTE_PATH: w.bin,
    FAKE_REMOTE_ENV: JSON.stringify({ TEKNIK_OPENCODE_BIN: w.oc, FAKE_OC_OUT: w.ocOut, TEKNIK_PLUGIN: '/nowhere/plugin' }),
    ...extra,
  };
}

function cli(argv, env, input = '') {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...argv], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    child.on('close', (status) => { let json = null; try { json = JSON.parse(stdout.trim().split('\n').pop()); } catch { /* text */ } resolve({ code: status, stdout, stderr, json }); });
    child.stdin.end(input);
  });
}

const sshCalls = (w) => { try { return fs.readFileSync(w.log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const ocRuns = (w) => { try { return fs.readFileSync(w.ocOut, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
function* walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) yield* walk(p); else if (e.isFile()) yield p;
  }
}
// Every place the remote could hold a secret: its files, the ssh argv and the environment it was given, and the
// environment its OpenCode ran with.
function remoteLeaks(w, secrets) {
  const hits = [];
  for (const f of walk(w.remote)) { const s = fs.readFileSync(f, 'latin1'); for (const x of secrets) if (s.includes(x)) hits.push(`${f}: ${x}`); }
  const logs = [fs.existsSync(w.log) ? fs.readFileSync(w.log, 'utf8') : '', JSON.stringify(ocRuns(w).map((r) => ({ env: r.env, args: r.args })))].join('\n');
  for (const x of secrets) if (logs.includes(x)) hits.push(`argv or environment: ${x}`);
  return hits;
}

const E2E = { skip: WIN ? 'the fake remote needs a POSIX sh' : false };

test('install: asks first (no terminal: exit 2 naming the flag), --yes unpacks it, Node is a separate question', E2E, async () => {
  const w = world();
  const env = envFor(w);
  let r = await cli(['remote', 'install', 'me@vps'], env);
  assert.equal(r.code, 2, r.stderr); assert.match(r.stderr, /--yes/);
  assert.ok(!fs.existsSync(path.join(w.remote, '.local')), 'nothing installed without a yes');
  r = await cli(['code', '--ssh', 'me@vps:~/proj'], env);
  assert.equal(r.code, 3, 'no profile here yet: exit 3'); assert.match(r.stderr, /teknik setup|teknik login/);
  new Config(env).setProfile('home', { kind: 'core', core: 'http://127.0.0.1:9' }, { api_key: CORE_KEY });
  r = await cli(['code', '--ssh', 'me@vps:~/proj'], env);
  assert.equal(r.code, 2, r.stderr); assert.match(r.stderr, /--install/);
  r = await cli(['remote', 'install', 'me@vps', '--yes', '--json'], env);
  assert.equal(r.code, 0, r.stderr + r.stdout);
  assert.deepEqual([r.json.installed, r.json.host, r.json.path], [true, 'me@vps', '~/.local/bin/teknik']);
  assert.ok(fs.existsSync(path.join(w.remote, '.local', 'share', 'teknik', 'cli', 'bin', 'teknik.js')));
  assert.ok(fs.existsSync(path.join(w.remote, '.local', 'share', 'teknik', 'cli', 'vendor', 'providers', 'index.js')));
  const src = JSON.parse(fs.readFileSync(path.join(w.remote, '.local', 'share', 'teknik', 'cli', 'source.json'), 'utf8'));
  assert.deepEqual([src.url, src.from], [null, 'ssh']);
  const wrapper = fs.readFileSync(path.join(w.remote, '.local', 'bin', 'teknik'), 'utf8');
  assert.match(wrapper, new RegExp(`exec "\\$N" "${w.remote}/.local/share/teknik/cli/bin/teknik.js" "\\$@"`));
  const v = spawnSync(path.join(w.remote, '.local', 'bin', 'teknik'), ['remote', '--version', '--json'], { env: { HOME: w.remote, PATH: w.bin }, encoding: 'utf8' });
  assert.equal(v.status, 0, v.stderr);
  assert.ok(v.stdout.startsWith('\x1eTEKNIK VERSION 1\n'));
  assert.equal(JSON.parse(ssh.afterSentinel(v.stdout, 'VERSION')).protocol.tunnel, 1);
  for (const c of sshCalls(w)) { assert.equal(c.argv[c.argv.indexOf('--') + 1], 'me@vps'); assert.ok(c.argv.includes('BatchMode=yes')); }
  // No Node on the remote: a separate question, answered by --node-from-nodejs-org (never asked without a terminal).
  const w2 = world({ node: false });
  r = await cli(['remote', 'install', 'me@vps', '--yes'], envFor(w2));
  assert.equal(r.code, 2, r.stderr); assert.match(r.stderr, /Node/); assert.match(r.stderr, /--node-from-nodejs-org/);
  assert.ok(!fs.existsSync(path.join(w2.remote, '.local', 'share', 'teknik', 'cli')));
  // With it, the Node step goes to nodejs.org on the remote (here it has no curl or wget, so it stops with a message).
  r = await cli(['remote', 'install', 'me@vps', '--yes', '--node-from-nodejs-org'], envFor(w2));
  assert.equal(r.code, 1); assert.match(r.stderr, /neither curl nor wget/);
  assert.ok(sshCalls(w2).some((c) => /nodejs\.org\/dist/.test(c.command) && !/teknik\.sh/.test(c.command)));
});

async function installed() {
  const w = world();
  const r = await cli(['remote', 'install', 'me@vps', '--yes'], envFor(w));
  assert.equal(r.code, 0, r.stderr);
  fs.writeFileSync(w.log, '');
  return w;
}

test('code --ssh with a Core profile: OpenCode runs on the remote with AI from here, and no secret is there', E2E, async () => {
  const w = await installed();
  const core = await fakeCore();
  try {
    const env = envFor(w);
    new Config(env).setProfile('home', { kind: 'core', core: core.url }, { api_key: CORE_KEY });
    const r = await cli(['code', '--ssh', 'me@vps:~/proj', '--', 'run', 'fix it'], { ...env, FAKE_OC_EXIT: '0' });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stderr, /AI from .* through ssh/);
    const [oc] = ocRuns(w);
    assert.ok(oc && !oc.error, JSON.stringify(oc));
    assert.deepEqual(oc.args, [path.join(w.remote, 'proj'), 'run', 'fix it']);
    assert.equal(oc.model, 'teknik/coder');
    assert.equal(oc.chat.status, 200); assert.match(oc.chat.text, /hel[\s\S]*lo/);
    assert.equal(oc.put.status, 200); assert.deepEqual(oc.put.json.echo.meta, { folder: path.join(w.remote, 'proj'), remote: 'me@vps' });
    assert.deepEqual([oc.keys, oc.shell, oc.noToken], [403, 403, 401]);
    assert.match(oc.env.TEKNIK_CORE, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.ok(Number(oc.env.TEKNIK_CORE.split(':').pop()) >= 49152);
    assert.ok(core.seen.length >= 2 && core.seen.every((s) => s.auth === `Bearer ${CORE_KEY}`));
    const tickets = sshCalls(w).filter((c) => c.stdin && c.stdin.includes('"v":1'));
    assert.equal(tickets.length, 1, 'the ticket as written on the remote is in the scan');
    assert.deepEqual(Object.keys(JSON.parse(tickets[0].stdin)).sort(), ['expires_at', 'from', 'kind', 'models', 'token', 'url', 'v']);
    assert.deepEqual(remoteLeaks(w, [CORE_KEY, core.url, `127.0.0.1:${core.port}`]), []);
    // The session ssh: -t, the forward, ExitOnForwardFailure; the ticket is gone afterwards.
    const session = sshCalls(w).find((c) => c.argv.includes('-R'));
    assert.ok(session.argv.includes('-t') && session.argv.includes('ExitOnForwardFailure=yes'));
    assert.match(session.command, /^sh -lc '/);
    assert.deepEqual(fs.readdirSync(path.join(w.remote, '.config', 'teknik', 'tunnels')), []);
    // The remote user's own config files are not written.
    assert.ok(!fs.existsSync(path.join(w.remote, '.config', 'opencode')));
    assert.ok(!fs.existsSync(path.join(w.remote, '.config', 'teknik', 'cli.json')));
  } finally { await close(core.server); }
});

test('code --ssh with an own-AI profile: the provider key stays here and the session lands in the local history', E2E, async () => {
  const w = await installed();
  const prov = await fakeProvider();
  try {
    const env = envFor(w);
    new Config(env).setProfile('mine', { kind: 'local', provider: { preset: 'custom', kind: 'openai', base_url: `${prov.url}/v1`, model: 'm1' } }, { provider_key: PROVIDER_KEY });
    const r = await cli(['code', '--ssh', 'ssh://me@vps/~/proj'], env);
    assert.equal(r.code, 0, r.stderr);
    const [oc] = ocRuns(w);
    assert.ok(oc && !oc.error, JSON.stringify(oc));
    assert.equal(oc.model, 'teknik/m1');
    assert.equal(oc.chat.status, 200); assert.match(oc.chat.text, /own/);
    assert.deepEqual([oc.keys, oc.shell, oc.noToken], [403, 403, 401]);
    assert.ok(prov.seen.every((s) => s.auth === `Bearer ${PROVIDER_KEY}`));
    const ix = JSON.parse(fs.readFileSync(path.join(env.TEKNIK_HOME, 'local', 'index.json'), 'utf8'));
    const c = ix.conversations.find((x) => x.external_id === 'oc-remote-1');
    assert.deepEqual([c.source, c.meta.remote, c.meta.folder, c.title], ['cli', 'me@vps', path.join(w.remote, 'proj'), 'Remote work']);
    assert.deepEqual(remoteLeaks(w, [PROVIDER_KEY, prov.url, `127.0.0.1:${prov.port}`]), []);
  } finally { await close(prov.server); }
});

test('code --ssh: a busy remote port gets a new port and ticket (at most 5 tries); ssh exit codes pass through', E2E, async () => {
  const w = await installed();
  const core = await fakeCore();
  try {
    const env = envFor(w, { FAKE_SSH_FAIL_FORWARDS: '2' });
    new Config(env).setProfile('home', { kind: 'core', core: core.url }, { api_key: CORE_KEY });
    let r = await cli(['code', '--ssh', 'me@vps:~/proj'], env);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stderr, /busy/);
    const sessions = sshCalls(w).filter((c) => c.argv.includes('-R'));
    assert.equal(sessions.length, 3);
    const ports = sessions.map((c) => c.argv[c.argv.indexOf('-R') + 1].split(':')[1]);
    assert.equal(new Set(ports).size, 3, 'a new port each try');
    const ids = sessions.map((c) => c.command.match(/--tunnel'\\'' '\\''([0-9a-f]{16})/)[1]);
    assert.equal(new Set(ids).size, 3, 'a new ticket each try');
    assert.deepEqual(fs.readdirSync(path.join(w.remote, '.config', 'teknik', 'tunnels')), [], 'unused tickets are removed');
    assert.equal(ocRuns(w).length, 1);
    // Always busy: stops after 5 tries.
    fs.writeFileSync(w.log, ''); fs.rmSync(path.join(w.state, 'forwards'), { force: true });
    r = await cli(['code', '--ssh', 'me@vps:~/proj'], { ...env, FAKE_SSH_FAIL_FORWARDS: '99' });
    assert.equal(r.code, 1); assert.match(r.stderr, /after 5 tries/);
    assert.equal(sshCalls(w).filter((c) => c.argv.includes('-R')).length, 5);
    // OpenCode's exit code comes back through ssh.
    fs.rmSync(path.join(w.state, 'forwards'), { force: true });
    r = await cli(['code', '--ssh', 'me@vps:~/proj'], { ...env, FAKE_SSH_FAIL_FORWARDS: '0', FAKE_REMOTE_ENV: JSON.stringify({ TEKNIK_OPENCODE_BIN: w.oc, FAKE_OC_OUT: w.ocOut, FAKE_OC_EXIT: '7' }) });
    assert.equal(r.code, 7);
    // A missing folder on the remote is said plainly.
    r = await cli(['code', '--ssh', 'me@vps:/no/such/folder'], { ...env, FAKE_SSH_FAIL_FORWARDS: '0' });
    assert.equal(r.code, 1); assert.match(r.stderr, /There is no folder \/no\/such\/folder/);
  } finally { await close(core.server); }
});

test('remote --version: the sentinel comes first, then one JSON value', async () => {
  const r = await cli(['remote', '--version', '--json'], { ...process.env, TEKNIK_CONFIG_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'tk-v-')), TEKNIK_OPENCODE_BIN: '/nonexistent' });
  assert.equal(r.code, 0, r.stderr);
  assert.ok(r.stdout.startsWith('\x1eTEKNIK VERSION 1\n'));
  const v = JSON.parse(ssh.afterSentinel(r.stdout, 'VERSION'));
  assert.equal(v.protocol.tunnel, 1);
  assert.equal(v.version, require('../packages/cli/package.json').version);
  assert.equal(v.opencode, null);
  const bad = await cli(['remote', 'install', '-oProxyCommand=x'], process.env);
  assert.equal(bad.code, 2);
});

// ---------- sign-in: askpass, plain errors, key setup (WP-U4) ----------

const FAKE_ASKPASS = path.join(__dirname, 'fixtures', 'fake-askpass.js');
const FAKE_KEYGEN = path.join(__dirname, 'fixtures', 'fake-ssh-keygen.js');
const lines = (f) => { try { return fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };

test('ssh errors in plain words (the same reasons as the desktop explain.rs)', () => {
  const r = (s) => (ssh.explainSsh(s, 'vps', 'me@vps') || {}).reason || null;
  assert.equal(r('me@vps: Permission denied (publickey).'), 'auth_key');
  assert.equal(r('me@vps: Permission denied (publickey,password).'), 'auth');
  assert.equal(r('Permission denied, please try again.\nme@vps: Permission denied (publickey,keyboard-interactive).'), 'auth');
  assert.equal(r('ssh: Could not resolve hostname vps: Name or service not known'), 'unreachable');
  assert.equal(r('ssh: connect to host vps port 22: Connection refused'), 'unreachable');
  assert.equal(r('ssh: connect to host vps port 22: Operation timed out'), 'unreachable');
  assert.equal(r('Host key verification failed.'), 'host_key');
  assert.equal(r('sh: teknik: not found'), null);
  const changed = ssh.explainSsh('@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @\nHost key verification failed.', 'vps', 'me@vps');
  assert.equal(changed.reason, 'host_key_changed');
  assert.match(changed.message, /ssh-keygen -R vps/);
  assert.match(ssh.explainSsh('me@vps: Permission denied (publickey).', 'vps', 'me@vps').message, /teknik remote key-setup me@vps/);
  const e = ssh.sshFailed({ display: 'me@vps', host: 'vps' }, { code: 255, stderr: 'me@vps: Permission denied (publickey).\n' }, 'Connecting');
  assert.equal(e.reason, 'auth_key'); assert.match(e.message, /^Connecting on me@vps failed\. vps only signs in with SSH keys/);
});

test('askpass: BatchMode only when nothing can answer ssh', () => {
  const t = parseTarget('me@vps');
  assert.ok(ssh.sshArgv(t, { batch: true, platform: 'linux', env: {}, control: null }).includes('BatchMode=yes'));
  const env = { SSH_ASKPASS: '/opt/Teknik/teknik-askpass', SSH_ASKPASS_REQUIRE: 'force' };
  assert.ok(!ssh.sshArgv(t, { batch: true, platform: 'linux', env, control: null }).includes('BatchMode=yes'), 'the app answers through askpass');
  assert.ok(ssh.sshArgv(t, { batch: true, platform: 'linux', env: { SSH_ASKPASS: '/x' }, control: null }).includes('BatchMode=yes'), 'askpass alone (no force) is not enough');
});

test('key setup parts: only public keys, ed25519 argv, the authorized_keys script', () => {
  assert.equal(keys.publicKey('ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGq2 me@laptop\n').kind, 'ssh-ed25519');
  for (const bad of ['', '-----BEGIN OPENSSH PRIVATE KEY-----', 'ssh-ed25519 short', 'ssh-ed25519 AAAA$(id)AAAAAAAAAAAAAA', 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGq2 a\nb', 'rsa AAAAB3NzaC1yc2EAAAADAQAB']) assert.equal(keys.publicKey(bad), null, bad);
  assert.deepEqual(keys.keygenArgs('/h/.ssh/id_ed25519', 'me@laptop'), ['-t', 'ed25519', '-f', '/h/.ssh/id_ed25519', '-C', 'me@laptop']);
  assert.deepEqual(keys.keygenArgs('/k', 'c', { emptyPassphrase: true }).slice(-2), ['-N', '']);
  const ci = keys.copyIdArgs(parseTarget('me@vps:2222'), '/h/.ssh/id_ed25519.pub', { env: {} });
  assert.deepEqual(ci.slice(0, 4), ['-i', '/h/.ssh/id_ed25519.pub', '-p', '2222']);
  assert.deepEqual(ci.slice(-2), ['--', 'me@vps']);
  assert.ok(!ci.includes('BatchMode=yes') && !ci.some((a) => /StrictHostKeyChecking/.test(a)));
  assert.equal(keys.copyIdBin({ TEKNIK_SSH_BIN: '/x/ssh' }, 'linux'), null, 'ssh-copy-id runs the system ssh, not TEKNIK_SSH_BIN');
  assert.equal(keys.copyIdBin({}, 'win32'), null);
  if (WIN) return;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-ak-'));
  const key = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGq2 it's me";
  const runIt = () => spawnSync('/bin/sh', ['-c', ssh.shCommand(keys.installScript(key))], { env: { HOME: home, PATH: '/usr/bin:/bin' }, encoding: 'utf8' });
  fs.mkdirSync(path.join(home, '.ssh'));
  fs.writeFileSync(path.join(home, '.ssh', 'authorized_keys'), 'ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAAB old'); // no final newline
  let r = runIt(); assert.equal(r.status, 0, r.stderr); assert.equal(r.stdout.trim(), keys.ADDED);
  r = runIt(); assert.equal(r.stdout.trim(), keys.PRESENT, 'never added twice');
  assert.equal(fs.readFileSync(path.join(home, '.ssh', 'authorized_keys'), 'utf8'), `ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAAB old\n${key}\n`);
  assert.equal(fs.statSync(path.join(home, '.ssh')).mode & 0o777, 0o700);
  assert.equal(fs.statSync(path.join(home, '.ssh', 'authorized_keys')).mode & 0o777, 0o600);
  fs.rmSync(home, { recursive: true, force: true });
});

test('password and host key questions go through SSH_ASKPASS; nothing is accepted on its own', E2E, async () => {
  const w = world();
  const asked = path.join(w.root, 'askpass.jsonl');
  const base = (answers, extra = {}) => envFor(w, { SSH_ASKPASS: FAKE_ASKPASS, SSH_ASKPASS_REQUIRE: 'force', FAKE_ASKPASS_LOG: asked, FAKE_ASKPASS_ANSWERS: JSON.stringify(answers), FAKE_SSH_PROMPTS: 'hostkey,password', ...extra });
  // Host key refused: no connection, and the message says why.
  let r = await cli(['remote', 'install', 'me@vps', '--yes'], base({ hostkey: 'no', password: 'secret' }));
  assert.equal(r.code, 1); assert.match(r.stderr, /identity of vps was not confirmed/);
  assert.deepEqual(lines(asked).map((a) => a.kind), ['hostkey'], 'the password is never asked for a host that was not trusted');
  // Wrong password: three tries, then a plain message.
  fs.writeFileSync(asked, '');
  r = await cli(['remote', 'install', 'me@vps', '--yes'], base({ hostkey: 'yes', password: 'wrong' }));
  assert.equal(r.code, 1); assert.match(r.stderr, /vps did not accept the sign-in/);
  assert.deepEqual(lines(asked).map((a) => a.kind), ['hostkey', 'password', 'password', 'password']);
  assert.match(lines(asked)[0].prompt, /SHA256:FAKE/);
  // Right password: installed, no BatchMode on any ssh run, the host key asked only once (then known).
  fs.writeFileSync(asked, ''); fs.writeFileSync(w.log, '');
  r = await cli(['remote', 'install', 'me@vps', '--yes', '--json'], base({ hostkey: 'yes', password: 'secret' }));
  assert.equal(r.code, 0, r.stderr); assert.equal(r.json.installed, true);
  assert.ok(sshCalls(w).length >= 2 && sshCalls(w).every((c) => !c.argv.includes('BatchMode=yes')));
  assert.equal(lines(asked).filter((a) => a.kind === 'hostkey').length, 0, 'known since the last run');
  assert.ok(lines(asked).every((a) => a.kind === 'password'));
  // Without askpass: BatchMode, and the message points at key-setup.
  r = await cli(['remote', 'install', 'me@vps', '--yes'], envFor(w, { FAKE_SSH_PROMPTS: 'password' }));
  assert.equal(r.code, 1); assert.match(r.stderr, /did not accept the sign-in.*teknik remote key-setup me@vps/s);
  // A changed host key: refused before any question, with how to check it.
  fs.writeFileSync(asked, '');
  r = await cli(['remote', 'install', 'me@vps', '--yes'], base({ hostkey: 'yes', password: 'secret' }, { FAKE_SSH_PROMPTS: 'hostkey-changed,password' }));
  assert.equal(r.code, 1); assert.match(r.stderr, /has changed since you last connected/); assert.match(r.stderr, /ssh-keygen -R vps/);
  assert.deepEqual(lines(asked), []);
});

test('remote key-setup: makes a key with ssh-keygen, shows the public key, adds it once; private keys never move', E2E, async () => {
  const w = world();
  const keygenLog = path.join(w.root, 'keygen.jsonl');
  const sshDir = path.join(w.local, '.ssh');
  const env = envFor(w, { TEKNIK_SSH_KEYGEN_BIN: FAKE_KEYGEN, FAKE_KEYGEN_LOG: keygenLog, SSH_ASKPASS: FAKE_ASKPASS, SSH_ASKPASS_REQUIRE: 'force',
    FAKE_ASKPASS_ANSWERS: JSON.stringify({ password: 'secret' }), FAKE_SSH_PROMPTS: 'password', FAKE_SSH_CLIENT_PUB: path.join(sshDir, 'id_ed25519.pub') });
  // No terminal and no --yes: asks for the flag, changes nothing.
  let r = await cli(['remote', 'key-setup', 'me@vps'], env);
  assert.equal(r.code, 2, r.stderr); assert.match(r.stderr, /--yes/);
  assert.ok(!fs.existsSync(sshDir));
  r = await cli(['remote', 'key-setup', 'me@vps:/srv'], env);
  assert.equal(r.code, 2); assert.match(r.stderr, /not a folder/);
  // --yes: a new ed25519 key (no terminal for a passphrase: said so), then added on the remote.
  r = await cli(['remote', 'key-setup', 'me@vps', '--yes', '--json'], env);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual([r.json.created, r.json.added, r.json.already, r.json.method], [true, true, false, 'ssh']);
  assert.match(r.stderr, /no terminal to type a passphrase/);
  const pub = fs.readFileSync(path.join(sshDir, 'id_ed25519.pub'), 'utf8').trim();
  assert.ok(r.stderr.includes(pub), 'the public key is shown');
  assert.equal(r.json.public_key, pub);
  const kg = lines(keygenLog);
  assert.equal(kg.length, 1);
  assert.deepEqual(kg[0].slice(0, 4), ['-t', 'ed25519', '-f', path.join(sshDir, 'id_ed25519')]);
  assert.deepEqual(kg[0].slice(-2), ['-N', '']);
  const ak = path.join(w.remote, '.ssh', 'authorized_keys');
  assert.equal(fs.readFileSync(ak, 'utf8'), `${pub}\n`);
  assert.equal(fs.statSync(ak).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.join(w.remote, '.ssh')).mode & 0o777, 0o700);
  // The private key never left: not on the remote, not in any ssh argv, stdin or environment.
  assert.deepEqual(remoteLeaks(w, ['FAKE-PRIVATE-KEY-NEVER-COPY']), []);
  // Again: the key exists (no ssh-keygen), it is already there (not added twice), and no password is asked now.
  fs.writeFileSync(w.log, '');
  r = await cli(['remote', 'key-setup', 'me@vps', '--yes', '--json'], { ...env, FAKE_ASKPASS_ANSWERS: '{}' });
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual([r.json.created, r.json.added, r.json.already], [false, false, true]);
  assert.equal(lines(keygenLog).length, 1);
  assert.equal(fs.readFileSync(ak, 'utf8'), `${pub}\n`);
  // With the key in place, the usual BatchMode probe signs in with no askpass at all.
  r = await cli(['remote', 'install', 'me@vps', '--yes'], envFor(w, { FAKE_SSH_PROMPTS: 'password', FAKE_SSH_CLIENT_PUB: path.join(sshDir, 'id_ed25519.pub') }));
  assert.equal(r.code, 0, r.stderr);
  // A private key without its .pub is never replaced.
  const w2 = world();
  fs.mkdirSync(path.join(w2.local, '.ssh'), { mode: 0o700 });
  fs.writeFileSync(path.join(w2.local, '.ssh', 'id_ed25519'), 'PRIVATE', { mode: 0o600 });
  r = await cli(['remote', 'key-setup', 'me@vps', '--yes'], envFor(w2, { TEKNIK_SSH_KEYGEN_BIN: FAKE_KEYGEN, FAKE_KEYGEN_LOG: keygenLog }));
  assert.equal(r.code, 1); assert.match(r.stderr, /never replaces a key/);
  assert.equal(fs.readFileSync(path.join(w2.local, '.ssh', 'id_ed25519'), 'utf8'), 'PRIVATE');
});
