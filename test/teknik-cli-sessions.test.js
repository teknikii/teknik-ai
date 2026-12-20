'use strict';
// `teknik code --headless` and `teknik computers session` (docs/contracts.md section 36, WP-R6) against a real Teknik
// Core on in-memory PGlite. --headless runs a fake OpenCode (test/fixtures/fake-opencode-serve.js) that shares itself
// like the plugin; `computers session` talks to a fake computer on /node/connect that shares the session with the key
// Core minted for it. The live .env is never read.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { PassThrough } = require('stream');
process.env.TEKNIK_DB = 'pglite'; process.env.TEKNIK_PGLITE_DIR = 'memory://'; process.env.NODE_ENV = 'test';
process.env.TEKNIK_FILES_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-files-cli-ses-'));
process.env.TEKNIK_SECRET_KEY = crypto.randomBytes(32).toString('base64');
process.env.TEKNIK_ENV_FILE = path.join(os.tmpdir(), `teknik-cli-ses-no-env-${process.pid}`);
process.env.TEKNIK_SESSION_WATCH_MS = '100';
delete process.env.TEKNIK_OWNER; delete process.env.TEKNIK_PUBLIC_URL;

const WebSocket = require('ws');
const db = require('../core/db');
const auth = require('../core/auth');
const nodes = require('../core/nodes');
const { createServer } = require('../core/server');
const { main } = require('../packages/cli/router');

const BIN = path.join(__dirname, '..', 'packages', 'cli', 'bin', 'teknik.js');
const FAKE_OC = path.join(__dirname, 'fixtures', 'fake-opencode-serve.js');
fs.chmodSync(FAKE_OC, 0o755);
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-cli-ses-')));
const proj = path.join(tmp, 'proj'); fs.mkdirSync(proj);
const OC_LOG = path.join(tmp, 'oc.log');
const ocLines = () => (fs.existsSync(OC_LOG) ? fs.readFileSync(OC_LOG, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const waitFor = async (fn, ms = 10000) => { const end = Date.now() + ms; while (Date.now() < end) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 25)); } throw new Error('timed out waiting'); };

let core; let base; let key; let pc;
async function call(method, p, body, k = key) {
  const r = await fetch(base + p, { method, headers: { authorization: `Bearer ${k}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: r.status, json, text };
}
function cliEnv(extra = {}) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^(TEKNIK_|OPENCODE_)/.test(k) && k !== 'NO_COLOR') env[k] = v;
  return { ...env, HOME: path.join(tmp, 'home'), TEKNIK_CONFIG_DIR: path.join(tmp, 'config'), TEKNIK_HOME: path.join(tmp, 'thome'), NO_COLOR: '1',
    TEKNIK_OPENCODE_BIN: FAKE_OC, TEKNIK_PLUGIN: path.join(tmp, 'plugin'), FAKE_OC_LOG: OC_LOG, TEKNIK_HEADLESS_POLL_MS: '100', ...extra };
}
// teknik code --headless as its own process (it handles SIGTERM): resolves {code, out, err}; liveId() waits for line 1.
const children = new Set(); // killed after the tests, in case one failed before its run ended
function headless(args, extra) {
  const child = spawn(process.execPath, [BIN, 'code', '--headless', ...args], { cwd: proj, env: cliEnv(extra), stdio: ['ignore', 'pipe', 'pipe'] });
  let out = ''; let err = '';
  children.add(child); child.on('exit', () => children.delete(child));
  child.stdout.on('data', (d) => { out += d; }); child.stderr.on('data', (d) => { err += d; });
  const done = new Promise((r) => child.on('exit', (code) => r({ code, out, err })));
  return { child, done, liveId: () => waitFor(() => { const l = out.split('\n')[0]; try { return out.includes('\n') && JSON.parse(l).live_id; } catch { return null; } }), out: () => out, err: () => err };
}
function sink() { const s = { text: '', write(c) { s.text += c; return true; }, isTTY: false }; return s; }
async function run(argv, extra = {}) {
  const stdout = sink(); const stderr = sink();
  const code = await main(argv, { env: { ...cliEnv(), TEKNIK_CORE: base, TEKNIK_API_KEY: key, ...extra }, stdout, stderr, interactive: false, stdin: new PassThrough().end() });
  let json = null; try { json = JSON.parse(stdout.text); } catch { /* not json */ }
  return { code, out: stdout.text, err: stderr.text, json };
}

test.before(async () => {
  await db.migrate();
  key = await auth.createApiKey('owner', 'cli sessions test');
  core = createServer();
  await new Promise((r) => core.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${core.address().port}`;
  // A fake computer with sessions on: shares each session it is asked to start with the key Core minted for it.
  pc = new WebSocket(`${base.replace('http', 'ws')}/node/connect`, { headers: { authorization: `Bearer ${await auth.createNodeToken('vps')}` } });
  pc.frames = [];
  pc.on('message', async (raw) => {
    const m = JSON.parse(raw); pc.frames.push(m);
    if (m.t !== 'session_start') return;
    const r = await fetch(`${base}/api/live`, { method: 'POST', headers: { authorization: `Bearer ${m.key}`, 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'code', folder: `/srv/${m.path}`, agent: { name: 'opencode' } }) });
    const j = await r.json();
    pc.send(JSON.stringify({ t: 'session_started', id: m.id, live_id: j.id }));
  });
  await new Promise((r) => pc.on('open', r));
  pc.send(JSON.stringify({ t: 'hello', name: 'vps', version: '0.9.0', models: [], capabilities: { tools: ['pc_shell'], files: true, roots: [{ id: 'workspace', label: 'Workspace', write: true }], sessions: { on: true, opencode: '2.6.4', teknik: '0.9.0' } } }));
  await waitFor(() => nodes.list().some((n) => n.name === 'vps' && n.capabilities.sessions));
});
test.after(async () => {
  for (const c of children) c.kill('SIGTERM');
  pc.close(); nodes.closeAll(); core.closeAllConnections?.(); core.close();
  await auth.stopRevokeListener().catch(() => {}); await db.pool.end();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('--headless --probe prints the teknik and OpenCode versions', async () => {
  const r = await run(['code', '--headless', '--probe']);
  assert.equal(r.code, 0, r.err);
  const j = JSON.parse(r.out.trim());
  assert.equal(j.opencode, '2.6.4'); assert.match(j.teknik, /^\d+\.\d+\.\d+/);
  const none = await run(['code', '--headless', '--probe'], { TEKNIK_OPENCODE_BIN: path.join(tmp, 'nope') });
  assert.equal(JSON.parse(none.out.trim()).opencode, null);
});

test('--headless refuses what it cannot do', async () => {
  for (const argv of [['code', '--headless', '--ssh', 'me@vps'], ['code', '--headless', '--share=view'], ['code', '--probe'], ['code', '--headless', proj, '--model', 'x']]) {
    assert.equal((await run(argv)).code, 2, argv.join(' '));
  }
  const own = await run(['code', '--headless', proj], { TEKNIK_CORE: '', TEKNIK_API_KEY: '' });
  assert.equal(own.code, 4, own.err);
  const noOc = await run(['code', '--headless', proj], { TEKNIK_OPENCODE_BIN: path.join(tmp, 'nope') });
  assert.equal(noOc.code, 1); assert.match(noOc.err, /OpenCode is not installed/);
});

test('--headless: OpenCode serve with the plugin sharing, the live id on stdout, the first message, ends with the live session', async () => {
  fs.rmSync(OC_LOG, { force: true });
  // TEKNIK_PLUGIN_OPTIONS is how the computer hands over the owner's instructions (node/engine/sessions.js).
  const h = headless([proj], { TEKNIK_CORE: base, TEKNIK_API_KEY: key, TEKNIK_SESSION_PROMPT: 'add a README', TEKNIK_PLUGIN_OPTIONS: JSON.stringify({ instructions: 'Use tabs.' }) });
  const id = await h.liveId();
  const s = (await call('GET', `/api/live/${id}`)).json;
  assert.equal(s.folder, proj); assert.notEqual(s.state, 'ended');
  // What OpenCode was started with.
  const start = ocLines().find((l) => l.argv);
  assert.deepEqual(start.argv, ['serve', '--stdio', '--hostname', '127.0.0.1', '--port', '0']);
  assert.equal(start.cwd, proj);
  assert.equal(start.has_password, true);
  assert.equal(start.key_env, key); assert.equal(start.core_env, base);
  assert.equal(start.config.providers.teknik.settings.apiKey, '{env:TEKNIK_API_KEY}');
  assert.equal(start.config.model, 'teknik/coder');
  const plugin = start.config.plugins.find((p) => p && p.package === path.join(tmp, 'plugin'));
  assert.deepEqual(plugin.options.share, { mode: 'full' });
  assert.equal(plugin.options.core, base); assert.equal(plugin.options.keyEnv, 'TEKNIK_API_KEY');
  assert.equal(plugin.options.instructions, 'Use tabs.', 'the owner\'s instructions reach the plugin');
  assert.ok(start.config.plugins.indexOf('-teknik') < start.config.plugins.indexOf(plugin), 'a Teknik plugin from opencode.json is dropped first');
  assert.ok(!JSON.stringify(start.config).includes(key), 'the key is not in the config');
  // The first message went in as an app message.
  await waitFor(async () => ((await call('GET', `/api/live/${id}`)).json.events || []).length >= 1);
  await waitFor(() => ocLines().some((l) => l.host && l.host.includes('add a README')));
  // The live session ends (stopped in the app): the headless run ends and OpenCode's stdin is closed.
  assert.equal((await call('DELETE', `/api/live/${id}`)).status, 200);
  const r = await h.done;
  assert.equal(r.code, 0, r.err);
  assert.ok(ocLines().some((l) => l.stdin_closed || l.signal));
});

test('--headless ends on SIGTERM and stops OpenCode', async () => {
  fs.rmSync(OC_LOG, { force: true });
  const h = headless([], { TEKNIK_CORE: base, TEKNIK_API_KEY: key });
  const id = await h.liveId();
  h.child.kill('SIGTERM');
  const r = await h.done;
  assert.equal(r.code, 0, r.err);
  await waitFor(() => ocLines().some((l) => l.stdin_closed || l.signal));
  assert.ok(id);
});

test('teknik computers session: start, list, stop (the key is revoked)', async () => {
  const off = await run(['computers', 'session', 'vps', 'workspace:app']);
  assert.equal(off.code, 2, 'asks first: --yes without a terminal'); assert.match(off.err, /--yes/);
  assert.equal((await call('PATCH', '/api/settings', { instructions: 'Use tabs.', auto_approve: ['pc_shell'] })).status, 200);
  const r = await run(['computers', 'session', 'vps', 'workspace:app', '--prompt', 'hi there', '--yes', '--json']);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json.computer, 'vps'); assert.equal(r.json.folder, 'Workspace/app');
  assert.equal(r.json.url, `${base}/live/${r.json.live_id}`);
  const startFrame = pc.frames.find((f) => f.t === 'session_start');
  assert.deepEqual([startFrame.root, startFrame.path, startFrame.prompt, startFrame.mode], ['workspace', 'app', 'hi there', 'full']);
  // The session key has no admin scope, so the owner's instructions come in the frame; no other setting does
  // (auto_approve was set too).
  assert.equal(startFrame.instructions, 'Use tabs.');
  assert.deepEqual(Object.keys(startFrame).sort(), ['core', 'id', 'instructions', 'key', 'mode', 'path', 'prompt', 'root', 't']);
  const human = await run(['computers', 'session', 'vps', '--list']);
  assert.match(human.out, new RegExp(`${r.json.id}\\s+Workspace/app`));
  const keys = async () => (await call('GET', '/api/keys')).json.data.filter((k) => /^Session on vps/.test(k.name));
  assert.equal((await keys()).length, 1);
  const stop = await run(['computers', 'session', 'vps', '--stop', r.json.id]);
  assert.equal(stop.code, 0, stop.err); assert.match(stop.out, /Its key no longer works/);
  assert.equal((await keys()).length, 0);
  await waitFor(() => pc.frames.some((f) => f.t === 'session_stop' && f.id === r.json.id));
  const none = await run(['computers', 'session', 'vps']);
  assert.equal(none.code, 2); assert.match(none.err, /Say which folder/);
});
