'use strict';
// Phase 8: per-key scopes, key minting limits, instant revocation of node tokens and keys.
// Own database teknik_ai_test_sec (wiped at start; TEKNIK_TEST_DB names another spare test database).
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const fs = require('fs');
const WebSocket = require('ws');

const envFile = fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8');
process.env.DATABASE_URL = envFile.match(/DATABASE_URL=(.*)/)[1].replace(/\/teknik_ai$/, `/${process.env.TEKNIK_TEST_DB || 'teknik_ai_test_sec'}`);
process.env.NODE_ENV = 'test';
process.env.TEKNIK_FILES_DIR = path.join(require('os').tmpdir(), `teknik-sec-files-${process.pid}`);
process.env.TEKNIK_UPSTREAM_TIMEOUT_MS = '15000';

const db = require('../core/db');
const auth = require('../core/auth');
const nodes = require('../core/nodes');
const tools = require('../core/tools');
const { createServer, _router } = require('../core/server');

// Stand-ins for the remote plan's routes (contracts 31, 34, 35) until WP-R1/R4/R5a register the real ones: the scope
// check under test lives in core/server.js and core/auth.js, not in the handlers.
const okJson = (req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}'); };
_router.add('GET', '/api/computers', okJson, { scope: ['computers', 'conversations'] });
_router.add('GET', '/api/computers/:name/roots', okJson);
_router.add('POST', '/api/computers/:name/run', okJson);
_router.add('GET', '/api/live', okJson);
_router.add('POST', '/api/live/:id/input', okJson);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let core; let base; let full; let chatKey; let convKey; let adminKey;

async function call(method, p, body, k) {
  const h = { 'content-type': 'application/json' };
  if (k) h.authorization = `Bearer ${k}`;
  const r = await fetch(base + p, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: r.status, json };
}

// A fake home PC: answers /v1/chat/completions with a slow endless stream so we can watch it get cut.
function fakePc(token, { sandbox = 'bwrap' } = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(base.replace('http', 'ws') + '/node/connect', { headers: { authorization: `Bearer ${token}` } });
    const timers = new Set();
    ws.on('open', () => {
      ws.send(JSON.stringify({ t: 'hello', name: 'sec-pc', version: 'test', models: ['main'], capabilities: { tools: ['pc_shell'], workspace: '/w', sandbox } }));
      setTimeout(() => resolve(ws), 150);
    });
    ws.on('message', (raw) => {
      const m = JSON.parse(raw);
      if (m.t !== 'req') return;
      ws.send(JSON.stringify({ t: 'head', id: m.id, status: 200, headers: { 'content-type': 'text/event-stream' } }));
      const t = setInterval(() => {
        try { ws.send(JSON.stringify({ t: 'chunk', id: m.id, data: Buffer.from(`data: ${JSON.stringify({ choices: [{ delta: { content: 'x' } }] })}\n\n`).toString('base64') })); } catch { clearInterval(t); }
      }, 50);
      timers.add(t);
    });
    ws.on('close', () => { for (const t of timers) clearInterval(t); });
    ws.on('unexpected-response', (req, res) => reject(new Error(`refused ${res.statusCode}`)));
    ws.on('error', () => {});
  });
}

test.before(async () => {
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await db.migrate();
  tools._setSearchOk(false);
  full = await auth.createApiKey('owner', 'full');
  chatKey = await auth.createApiKey('owner', 'chat-only', ['chat']);
  convKey = await auth.createApiKey('owner', 'conv-only', ['conversations']);
  adminKey = await auth.createApiKey('owner', 'admin-only', ['admin']);
  core = createServer();
  await new Promise((r) => core.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${core.address().port}`;
  await sleep(200); // revoke listener connects
});
test.after(async () => { nodes.closeAll(); core.closeAllConnections?.(); core.close(); await auth.stopRevokeListener(); await db.pool.end(); });

test('scopes are enforced per route family', async () => {
  const want = [
    // [key, method, path, body, expected status]
    [chatKey, 'GET', '/v1/models', undefined, 200],
    [chatKey, 'GET', '/api/conversations', undefined, 403],
    [chatKey, 'GET', '/api/me', undefined, 200],
    [chatKey, 'GET', '/api/status', undefined, 200],
    [chatKey, 'GET', '/api/keys', undefined, 403],
    [chatKey, 'GET', '/api/crew', undefined, 403],
    [chatKey, 'GET', '/api/connectors', undefined, 403],
    [chatKey, 'GET', '/api/mcp/servers', undefined, 403],
    [convKey, 'POST', '/api/conversations', {}, 201],
    [convKey, 'GET', '/api/memories', undefined, 200],
    [convKey, 'GET', '/v1/models', undefined, 403],
    [convKey, 'GET', '/api/settings', undefined, 403],
    [adminKey, 'GET', '/api/settings', undefined, 200],
    [adminKey, 'GET', '/api/providers', undefined, 200],
    [adminKey, 'GET', '/api/conversations', undefined, 403],
    [full, 'GET', '/api/conversations', undefined, 200],
    [full, 'GET', '/api/crew', undefined, 200],
    [full, 'GET', '/v1/models', undefined, 200],
  ];
  for (const [k, m, p, b, code] of want) {
    const r = await call(m, p, b, k);
    assert.equal(r.status, code, `${m} ${p} with ${k.slice(0, 6)}`);
    if (code === 403) assert.equal(r.json.error.type, 'insufficient_scope', p);
  }
  // unmapped API paths default to admin
  assert.equal(auth.scopeFor('/api/some-new-thing'), 'admin');
  assert.equal((await call('GET', '/api/admin/health', undefined, chatKey)).status, 403);
  assert.equal((await call('GET', '/api/admin/health', undefined, adminKey)).status, 200);
});

test('remote plan scopes: /api/computers needs computers, /api/live needs conversations (contract 17)', async () => {
  assert.ok(auth.SCOPES.computers, 'the computers scope exists');
  assert.equal(auth.scopeFor('/api/computers'), 'computers');
  assert.equal(auth.scopeFor('/api/computers/vps/file'), 'computers');
  assert.equal(auth.scopeFor('/api/computers/vps/sessions'), 'computers');
  assert.equal(auth.scopeFor('/api/computersx'), 'admin', 'only the /api/computers family');
  assert.equal(auth.scopeFor('/api/live'), 'conversations');
  assert.equal(auth.scopeFor('/api/live/abc/stream'), 'conversations');
  assert.equal(auth.normalizeScopes(['computers']).join(), 'computers', 'keys can be made with it');
  const pcKey = await auth.createApiKey('owner', 'computers-only', ['computers']);
  const want = [
    [convKey, 'GET', '/api/computers/vps/roots', undefined, 403],
    [convKey, 'POST', '/api/computers/vps/run', {}, 403],
    [chatKey, 'GET', '/api/computers', undefined, 403],
    [adminKey, 'GET', '/api/computers/vps/roots', undefined, 403],
    [convKey, 'GET', '/api/computers', undefined, 200], // the chat picker reads the list with conversations
    [pcKey, 'GET', '/api/computers', undefined, 200],
    [pcKey, 'GET', '/api/computers/vps/roots', undefined, 404], // real route (WP-R4): scope passes, vps is not connected
    [pcKey, 'POST', '/api/computers/vps/run', {}, 404], // real route (WP-R4): scope passes, vps is not connected
    [full, 'GET', '/api/computers/vps/roots', undefined, 404], // real route (WP-R4): scope passes, vps is not connected
    [convKey, 'GET', '/api/live', undefined, 200],
    [convKey, 'POST', '/api/live/abc/input', {}, 404], // the real live route (WP-R5a): scope passes, no such session
    [chatKey, 'GET', '/api/live', undefined, 403],
    [pcKey, 'GET', '/api/live', undefined, 403],
  ];
  for (const [k, m, p, b, code] of want) {
    const r = await call(m, p, b, k);
    assert.equal(r.status, code, `${m} ${p} with ${k.slice(0, 6)}`);
    if (code === 403) assert.equal(r.json.error.type, 'insufficient_scope', p);
  }
  const r = await call('GET', '/api/computers', undefined, chatKey);
  assert.match(r.json.error.message, /"computers" or "conversations"/);
  const listed = await call('GET', '/api/keys', undefined, full);
  assert.ok(listed.json.available_scopes.computers, 'GET /api/keys offers the computers scope');
});

test('keys list their scopes; a key cannot mint a broader key', async () => {
  const list = await call('GET', '/api/keys', undefined, full);
  const byName = Object.fromEntries(list.json.data.map((k) => [k.name, k.scopes]));
  assert.equal(byName.full, null);
  assert.deepEqual(byName['chat-only'], ['chat']);
  assert.ok(list.json.available_scopes.crew);
  assert.equal((await call('POST', '/api/keys', { name: 'x', scopes: ['nope'] }, full)).status, 400);
  assert.equal((await call('POST', '/api/keys', { name: 'x', scopes: [] }, full)).status, 400);
  // admin-only key: may make admin-only keys, not chat keys and not full keys
  assert.equal((await call('POST', '/api/keys', { name: 'a2', scopes: ['admin'] }, adminKey)).status, 201);
  assert.equal((await call('POST', '/api/keys', { name: 'c2', scopes: ['chat'] }, adminKey)).status, 403);
  assert.equal((await call('POST', '/api/keys', { name: 'f2' }, adminKey)).status, 403);
  const made = await call('POST', '/api/keys', { name: 'scoped', scopes: ['files', 'chat'] }, full);
  assert.equal(made.status, 201);
  assert.deepEqual(made.json.scopes, ['chat', 'files']);
  assert.equal((await call('GET', '/v1/models', undefined, made.json.key)).status, 200);
  assert.equal((await call('GET', '/api/memories', undefined, made.json.key)).status, 403);
});

test('revoking a node token from anywhere disconnects that PC within a second', async () => {
  const tok = await auth.createNodeToken('sec-pc');
  const ws = await fakePc(tok);
  assert.equal((await call('GET', '/api/status', undefined, full)).json.nodes.length, 1);
  const closed = new Promise((r) => ws.on('close', (code) => r(code)));
  const t0 = Date.now();
  // like `node bin/teknik.js node-token revoke <id>` in another process: a plain SQL update
  await db.query("UPDATE node_tokens SET revoked_at = now() WHERE name = 'sec-pc'");
  const code = await Promise.race([closed, sleep(1500).then(() => 'timeout')]);
  assert.notEqual(code, 'timeout', 'socket was not closed within 1.5 s');
  assert.ok(Date.now() - t0 < 1500);
  assert.equal((await call('GET', '/api/status', undefined, full)).json.nodes.length, 0);
  await assert.rejects(fakePc(tok), /refused 401/);
});

test('the 60 s recheck catches a revoke the listener missed', async () => {
  const tok = await auth.createNodeToken('sec-pc-2');
  const ws = await fakePc(tok);
  const closed = new Promise((r) => ws.on('close', () => r(true)));
  await db.query('ALTER TABLE node_tokens DISABLE TRIGGER node_tokens_revoke_notify');
  try {
    await db.query("UPDATE node_tokens SET revoked_at = now() WHERE name = 'sec-pc-2'");
    await sleep(300);
    assert.equal((await call('GET', '/api/status', undefined, full)).json.nodes.length, 1, 'no notify, still connected');
    await nodes.recheckTokens();
    assert.equal(await Promise.race([closed, sleep(1500).then(() => false)]), true);
  } finally {
    await db.query('ALTER TABLE node_tokens ENABLE TRIGGER node_tokens_revoke_notify');
  }
});

test('revoking an API key cuts its open stream at once (app and CLI paths)', async () => {
  const tok = await auth.createNodeToken('sec-pc-3');
  const ws = await fakePc(tok);
  for (const via of ['api', 'sql']) {
    const made = await call('POST', '/api/keys', { name: `stream-${via}`, scopes: ['chat'] }, full);
    const ac = new AbortController();
    const r = await fetch(`${base}/v1/chat/completions`, { method: 'POST', signal: ac.signal, headers: { authorization: `Bearer ${made.json.key}`, 'content-type': 'application/json' }, body: JSON.stringify({ model: 'main', stream: true, messages: [{ role: 'user', content: 'hi' }] }) });
    assert.equal(r.status, 200);
    const reader = r.body.getReader();
    await reader.read();
    const t0 = Date.now();
    if (via === 'api') assert.equal((await call('DELETE', `/api/keys/${made.json.id}`, undefined, full)).status, 200);
    else await db.query('UPDATE api_keys SET revoked_at = now() WHERE id = $1', [made.json.id]);
    let ended = false;
    const until = Date.now() + 1500;
    while (Date.now() < until) {
      try { const { done } = await Promise.race([reader.read(), sleep(1600).then(() => ({ done: false, timeout: true }))]); if (done) { ended = true; break; } } catch { ended = true; break; }
    }
    ac.abort();
    assert.ok(ended, `stream still open after revoking via ${via}`);
    assert.ok(Date.now() - t0 < 1600);
    assert.equal((await call('GET', '/v1/models', undefined, made.json.key)).status, 401);
  }
  ws.close();
});
