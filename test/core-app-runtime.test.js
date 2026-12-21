'use strict';
// Teknik Core desktop app runtime, end to end with a fake engine (test/fixtures/core-app-bin):
// first run, local Core on PGlite, the node link, the local AI endpoint, one-time desktop sign-in,
// and pairing a second app with this Core by code (attach mode).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const { ROOT, BIN, HW, dataDir, waitFor, workspace } = require('./core-app-helpers');

// The control API, the Core and the local endpoint all run in this test's own process. A long synchronous stretch
// (PGlite migrations and queries, seconds on a loaded machine) can run past the server's 5 s keep-alive while a reply
// waits to be read; the global fetch then sends the next call on that pooled socket just as the server closes it
// ("fetch failed", cause "other side closed"). So every request here opens its own connection.
function fetch(url, opts = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method: opts.method || 'GET', headers: opts.headers || {}, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c)); res.on('error', reject);
      res.on('end', () => {
        const headers = new Headers();
        for (let i = 0; i < res.rawHeaders.length; i += 2) headers.append(res.rawHeaders[i], res.rawHeaders[i + 1]);
        resolve(new Response([204, 304].includes(res.statusCode) ? null : Buffer.concat(chunks), { status: res.statusCode, headers }));
      });
    });
    req.on('error', reject);
    req.end(opts.body);
  });
}

const { App } = require(path.join(ROOT, 'packages/core-runtime/main.js'));
const { createControl } = require(path.join(ROOT, 'packages/core-runtime/control.js'));

const noReleases = { llamaCpp: () => { throw new Error('engine is preinstalled in tests'); }, llamaSwap: () => { throw new Error('no'); }, hfFile: () => { throw new Error('no'); } };
let app1; let app2; let ctl; let ctlUrl;

async function api(method, p, body) {
  const r = await fetch(ctlUrl + p, { method, headers: { 'x-teknik-control': ctl.token, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json(); if (!r.ok) throw Object.assign(new Error(j.error), { status: r.status }); return j;
}
async function signIn(app) {
  const url = await app.openUrl();
  const r = await fetch(url, { redirect: 'manual' });
  assert.equal(r.status, 302);
  return (r.headers.get('set-cookie') || '').split(';')[0];
}

test.before(async () => {
  app1 = new App({ data: await dataDir({ models: ['qwen3-4b', 'qwen3-8b'] }), resources: ROOT, hw: HW, binDir: BIN, releases: noReleases, workspace: workspace() });
  ctl = createControl(app1);
  ctlUrl = `http://127.0.0.1:${await ctl.listen(0)}`;
  await app1.init();
});
test.after(async () => {
  if (app2) await app2.shutdown();
  await app1.shutdown(); ctl.server.close();
});

test('first run: no mode yet, the catalog says what fits this computer', async () => {
  assert.equal((await fetch(`${ctlUrl}/state`)).status, 401, 'control API needs the token');
  const s = await api('GET', '/state');
  assert.equal(s.mode, null); assert.equal(s.engine.status, 'stopped');
  assert.deepEqual(s.models.installed.sort(), ['qwen3-4b', 'qwen3-8b']);
  const m = await api('GET', '/models');
  assert.equal(m.recommended, 'qwen3-vl-8b', 'the 30B would spill into RAM on this card: never the default');
  assert.equal(m.data.find((x) => x.id === 'gpt-oss-20b').fits, 'easy');
  assert.equal(m.data.find((x) => x.id === 'qwen3-vl-30b').fits, 'tight');
  assert.ok(m.memory && m.memory.reserve > 0 && m.memory.loading === 'one-at-a-time', 'the budget the sheet shows');
  assert.equal(m.data.find((x) => x.id === 'qwen3-8b').installed, true);
});

test('local mode: Core runs on PGlite, the engine starts, this computer is its node', async () => {
  const s = await api('POST', '/setup/local');
  assert.equal(s.mode, 'local'); assert.equal(s.core.running, true);
  const st = await api('POST', '/engine/start');
  assert.equal(st.engine.status, 'running');
  const node = await waitFor(async () => { const x = await api('GET', '/state'); return x.node && x.node.connected && x.node.models.includes('teknik') ? x.node : null; });
  assert.ok(node.models.includes('qwen3-8b'));
  assert.ok(fs.existsSync(path.join(app1.data, 'db')), 'database lives in the data folder');
  assert.equal(fs.statSync(path.join(app1.data, 'settings.json')).mode & 0o777, 0o600);
});

test('shared folders: the This computer list reaches the node\'s hello roots; nothing from the Core can add one', async () => {
  const os = require('os');
  const cookie = await signIn(app1);
  const name = require('../core/computer-name').safeComputerName(os.hostname()); // never "<host> (this computer)": the API refuses that name
  const roots = async () => { const r = await fetch(`${app1.coreUrl}/api/computers/${encodeURIComponent(name)}/roots`, { headers: { cookie, 'x-teknik-app': '1' } }); assert.equal(r.status, 200); return (await r.json()).data; };
  assert.deepEqual(await roots(), [{ id: 'workspace', label: 'Workspace', write: true }]);
  const empty = await api('GET', '/shared-folders');
  assert.equal(empty.workspace, app1.workspace); assert.deepEqual(empty.folders, []);

  const app = workspace(); const docs = workspace();
  await api('POST', '/shared-folders/add', { path: app, label: 'app' });
  const after = await api('POST', '/shared-folders/add', { path: docs, label: 'docs', readOnly: true });
  assert.deepEqual(after.folders.map((f) => [f.label, f.write]), [['app', true], ['docs', false]]);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(app1.data, 'settings.json'), 'utf8')).sharedFolders.map((f) => f.path), [app, docs], 'kept in the local settings file');
  // Announced at once (a second hello), not at the next 30 s check.
  const want = [{ id: 'workspace', label: 'Workspace', write: true }, { id: 'f1', label: 'app', write: true }, { id: 'f2', label: 'docs', write: false }];
  await waitFor(async () => JSON.stringify(await roots()) === JSON.stringify(want), 5000);

  // The disk root and the home folder are refused, like `teknik-core settings folders add`.
  await assert.rejects(api('POST', '/shared-folders/add', { path: '/' }), (e) => e.status === 400 && /whole disk/.test(e.message));
  await assert.rejects(api('POST', '/shared-folders/add', { path: os.homedir() }), (e) => e.status === 400 && /home folder/.test(e.message));
  await assert.rejects(api('POST', '/shared-folders/add', { path: path.join(app, 'missing') }), (e) => e.status === 400);

  // Nothing the Core sends can add a root: no engine_admin op is about shared folders, and the ones that take
  // settings or folders leave the list alone.
  const admin = app1.adminOps();
  assert.deepEqual(admin.list().map((o) => o.name).filter((n) => /shared|root|^files/.test(n)), []);
  const evil = workspace();
  await assert.rejects(admin.run('settings.set', { sharedFolders: [{ path: evil }], folders: [{ path: evil }], confirm: true }), /nothing to change/);
  await admin.run('models.folders', { action: 'add', path: evil, confirm: true }).catch(() => {});
  assert.deepEqual(require(path.join(ROOT, 'node/engine/files.js')).OPS.filter((o) => !['roots', 'list', 'read', 'write', 'search', 'git_status', 'git_diff', 'run'].includes(o)), [], 'no files op edits the roots');
  assert.deepEqual((await api('GET', '/shared-folders')).folders.map((f) => f.path), [app, docs]);
  await app1.node.refreshRoots();
  assert.deepEqual(await roots(), want);

  const left = await api('POST', '/shared-folders/remove', { path: app });
  assert.deepEqual(left.folders.map((f) => f.path), [docs]);
  await waitFor(async () => JSON.stringify((await roots()).map((r) => r.id)) === JSON.stringify(['workspace', 'f1']), 5000);
  await api('POST', '/shared-folders/remove', { path: docs });
  await assert.rejects(api('POST', '/shared-folders/remove', { path: docs }), (e) => e.status === 400);
});

test('Teknik web app: one-time sign-in link, then a chat answered by this computer', async () => {
  const url = await app1.openUrl();
  const first = await fetch(url, { redirect: 'manual' });
  assert.equal(first.status, 302);
  const cookie = (first.headers.get('set-cookie') || '').split(';')[0];
  assert.match(cookie, /^tk_session=/);
  assert.equal((await fetch(url, { redirect: 'manual' })).status, 401, 'the same link does not work twice');
  const base = app1.coreUrl;
  const H = { cookie, 'content-type': 'application/json', 'x-teknik-app': '1' };
  const conv = await (await fetch(`${base}/api/conversations`, { method: 'POST', headers: H, body: '{}' })).json();
  const r = await (await fetch(`${base}/api/conversations/${conv.id}/messages`, { method: 'POST', headers: H, body: JSON.stringify({ content: 'hi', stream: false }) })).json();
  assert.equal(r.content, 'fake reply from qwen3-8b', 'teknik maps to the default model (first installed: qwen3-8b)');
  assert.equal(r.via, require('../core/computer-name').safeComputerName(require('os').hostname()), 'this computer, by the name every route accepts');
  const s = await api('GET', '/state');
  assert.equal(s.speed.lastTps, 42.4); assert.ok(s.speed.requests >= 1);
});

test('local AI endpoint: role names, CORS, optional key, clear message when stopped', async () => {
  let s = await api('GET', '/state');
  const ep = s.endpoint.url;
  const models = (await (await fetch(`${ep}/models`)).json()).data.map((m) => m.id);
  for (const id of ['teknik', 'teknik-code', 'teknik-fast', 'qwen3-4b']) assert.ok(models.includes(id), id);
  let r = await fetch(`${ep}/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://chat.teknik.sh' }, body: JSON.stringify({ model: 'teknik-fast', messages: [{ role: 'user', content: 'x' }] }) });
  assert.equal(r.headers.get('access-control-allow-origin'), '*');
  assert.equal((await r.json()).choices[0].message.content, 'fake reply from qwen3-4b', 'fast role picks the small model');
  s = await api('POST', '/settings', { endpoint: { requireKey: true } });
  r = await fetch(`${s.endpoint.url}/models`);
  assert.equal(r.status, 401);
  r = await fetch(`${s.endpoint.url}/models`, { headers: { authorization: `Bearer ${s.endpoint.key}` } });
  assert.equal(r.status, 200);
  await api('POST', '/settings', { endpoint: { requireKey: false } });
  await api('POST', '/engine/stop');
  r = await fetch(`${s.endpoint.url}/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'teknik', messages: [] }) });
  assert.equal(r.status, 503); assert.match((await r.json()).error.message, /stopped/);
  await api('POST', '/engine/start');
});

test('pairing: a code from this Core lets a second computer join as its GPU, once', async () => {
  const cookie = await signIn(app1);
  const H = { cookie, 'content-type': 'application/json', 'x-teknik-app': '1' };
  const pc = await (await fetch(`${app1.coreUrl}/api/nodes/pair-codes`, { method: 'POST', headers: H, body: '{}' })).json();
  assert.match(pc.code, /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
  app2 = new App({ data: await dataDir({ models: ['qwen3-4b'] }), resources: ROOT, hw: HW, binDir: BIN, releases: noReleases, workspace: workspace() });
  await app2.init();
  // typed in lowercase without the dash still works
  const s2 = await app2.setupAttach({ core: app1.coreUrl, code: pc.code.toLowerCase().replace('-', ''), name: 'gaming-pc' });
  assert.equal(s2.mode, 'attach'); assert.equal(s2.attach.name, 'gaming-pc');
  await app2.engine.start();
  const status = await waitFor(async () => {
    const st = await (await fetch(`${app1.coreUrl}/api/status`, { headers: { cookie } })).json();
    return st.nodes.find((n) => n.name === 'gaming-pc' && n.models.includes('qwen3-4b')) ? st : null;
  });
  assert.ok(status.nodes.length >= 2, 'this computer and the paired one');
  await assert.rejects(app2.setupAttach({ core: app1.coreUrl, code: pc.code }), /wrong, used or expired/);
  await assert.rejects(app2.setupAttach({ core: app1.coreUrl, code: 'ZZZZ-ZZZZ' }), /wrong, used or expired/);
  await assert.rejects(app2.setupAttach({ core: app1.coreUrl, code: '12' }), /8 letters/);
});

test('pairing: codes expire, and guessing is rate limited', async () => {
  const cookie = await signIn(app1);
  const H = { cookie, 'content-type': 'application/json', 'x-teknik-app': '1' };
  const pc = await (await fetch(`${app1.coreUrl}/api/nodes/pair-codes`, { method: 'POST', headers: H, body: '{}' })).json();
  await app1.core.db.query(`UPDATE node_pair_codes SET expires_at = now() - interval '1 minute' WHERE used_at IS NULL`);
  let r = await fetch(`${app1.coreUrl}/api/nodes/pair`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': '198.51.100.7' }, body: JSON.stringify({ code: pc.code }) });
  assert.equal(r.status, 401, 'expired');
  for (let i = 0; i < 9; i++) await fetch(`${app1.coreUrl}/api/nodes/pair`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': '198.51.100.7' }, body: JSON.stringify({ code: 'AAAA-AAAA' }) });
  r = await fetch(`${app1.coreUrl}/api/nodes/pair`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': '198.51.100.7' }, body: JSON.stringify({ code: 'AAAA-AAAA' }) });
  assert.equal(r.status, 429);
  r = await fetch(`${app1.coreUrl}/api/nodes/pair-codes`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(r.status, 401, 'only the signed-in owner makes codes');
});

test('models: changing the default restarts the engine on it; deleting a model updates the store', async () => {
  await api('POST', '/models/qwen3-4b/default');
  const s = await waitFor(async () => { const x = await api('GET', '/state'); return x.engine.status === 'running' && x.models.roles.main === 'qwen3-4b' ? x : null; });
  assert.equal(s.models.default, 'qwen3-4b');
  await api('DELETE', '/models/qwen3-8b');
  const after = await waitFor(async () => { const x = await api('GET', '/state'); return x.engine.status === 'running' ? x : null; });
  assert.deepEqual(after.models.installed, ['qwen3-4b']);
  await assert.rejects(api('POST', '/models/qwen3-8b/default'), /download it first/);
});
