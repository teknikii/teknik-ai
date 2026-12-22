'use strict';
// A model server that fails (llama-swap in front of llama-server) reaches the chat in plain words: "The model on
// <computer> stopped while loading." plus the next step, with the raw text kept as a detail and the computer named,
// so the app can offer This computer > Logs (core/backend-errors.js, contracts section 44a). Unit rules first, then a
// real Core on in-memory PGlite with a linked computer whose llama-swap answers the owner's real error.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
process.env.TEKNIK_DB = 'pglite'; process.env.TEKNIK_PGLITE_DIR = 'memory://'; process.env.NODE_ENV = 'test';
process.env.TEKNIK_FILES_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-files-moderr-'));
process.env.TEKNIK_SECRET_KEY = crypto.randomBytes(32).toString('base64');
process.env.TEKNIK_ENV_FILE = path.join(os.tmpdir(), `teknik-moderr-no-env-${process.pid}`);
delete process.env.TEKNIK_OWNER; delete process.env.TEKNIK_PUBLIC_URL;

const { explain, toError } = require('../core/backend-errors');

const OWNER_RAW = 'unspecific error: upstream command exited prematurely';

test('the common llama-swap and llama-server failures get plain words and a next step', () => {
  const cases = [
    [OWNER_RAW, 'stopped', /^The model on Gaming-PC stopped while loading\.$/],
    ['upstream command exited prematurely but successfully', 'stopped', /stopped while loading/],
    ['timed out waiting for upstream health check', 'timeout', /took too long to load/],
    ['health check timed out after 120s', 'timeout', /took too long/],
    ['dial tcp 127.0.0.1:5800: connect: connection refused', 'refused', /server on Gaming-PC is not answering/],
    ['ggml_backend_cuda_buffer_type_alloc_buffer: allocating 9000 MiB on device 0: cudaMalloc failed: out of memory', 'memory', /ran out of memory while loading/],
    ['llama_model_load: error loading model: failed to allocate buffer', 'memory', /ran out of memory/],
    ['could not find suitable handler: model qwen3-32b not found', 'missing', /could not be found/],
    ['unknown model: qwen9', 'missing', /could not be found/],
  ];
  for (const [raw, kind, re] of cases) {
    const ex = explain(raw, { computer: 'Gaming-PC', local: false });
    assert.ok(ex, raw);
    assert.equal(ex.kind, kind, raw);
    assert.match(ex.message, re, raw);
    assert.ok(ex.hint && ex.hint.length > 10, raw);
    assert.equal(ex.detail, raw);
    assert.doesNotMatch(`${ex.message} ${ex.hint}`, /\u2014|unspecific|upstream/, 'no raw words or em dashes in what the owner reads');
  }
  assert.equal(explain('the model refused: content policy', { computer: 'x' }), null, 'unknown text stays as it is');
  assert.equal(explain('', {}), null);
  // The computer Teknik Core runs on: the hint says "this computer".
  const here = explain(OWNER_RAW, { computer: 'cachyos', local: true });
  assert.match(here.message, /^The model on cachyos stopped while loading\./);
  assert.match(here.hint, /too big for this computer/);
  const e = toError(here);
  assert.equal(e.local, true); assert.equal(e.computer, 'cachyos'); assert.equal(e.detail, OWNER_RAW); assert.equal(e.reason, 'stopped');
});

// ---------- Core: a linked computer whose model server fails while loading ----------
const WebSocket = require('ws');
const db = require('../core/db');
const auth = require('../core/auth');
const nodes = require('../core/nodes');
const { createServer } = require('../core/server');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let core; let base; let key; let pc;

async function call(method, p, body) {
  const r = await fetch(base + p, { method, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* sse */ }
  return { status: r.status, json, text };
}
// A computer like the owner's: llama-swap answers 502 with its own error text while llama-server crashed.
function startComputer(token, { local }) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${base.replace('http', 'ws')}/node/connect`, { headers: { authorization: `Bearer ${token}` } });
    const send = (m) => ws.send(JSON.stringify(m));
    ws.on('open', () => { send({ t: 'hello', name: 'cachyos', version: '0.10.4', models: ['main'], capabilities: { tools: [], local } }); setTimeout(() => resolve({ ws }), 150); });
    ws.on('error', reject);
    ws.on('message', (raw) => {
      const m = JSON.parse(raw);
      if (m.t !== 'req') return;
      send({ t: 'head', id: m.id, status: 502, headers: { 'content-type': 'text/plain' } });
      send({ t: 'chunk', id: m.id, data: Buffer.from(OWNER_RAW).toString('base64') });
      send({ t: 'end', id: m.id });
    });
  });
}

test.before(async () => {
  await db.migrate();
  key = await auth.createApiKey('owner', 'model errors test');
  const raw = 'tn_' + crypto.randomBytes(32).toString('base64url');
  await db.query('INSERT INTO node_tokens (name, prefix, hash) VALUES ($1, $2, $3)', ['cachyos', raw.slice(0, 10), auth.sha256(raw)]);
  core = createServer();
  await new Promise((r) => core.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${core.address().port}`;
  pc = await startComputer(raw, { local: true });
});
test.after(async () => {
  pc.ws.close(); await sleep(100);
  nodes.closeAll(); core.closeAllConnections?.(); core.close();
  await auth.stopRevokeListener().catch(() => {}); await db.pool.end();
});

test('a chat whose model stops while loading says so in plain words, names the computer and keeps the raw text', async () => {
  const c = await call('POST', '/api/conversations', { model: 'main', mode: 'chat' });
  assert.equal(c.status, 201, c.text);
  const r = await call('POST', `/api/conversations/${c.json.id}/messages`, { content: 'hi', stream: true });
  assert.equal(r.status, 502, r.text);
  const e = r.json.error;
  assert.equal(e.type, 'model_failed');
  assert.match(e.message, /^The model on cachyos stopped while loading\. /);
  assert.doesNotMatch(e.message, /model backend error|unspecific/);
  assert.equal(e.detail, OWNER_RAW);
  assert.equal(e.computer, 'cachyos');
  assert.equal(e.local, true, 'the desktop app\'s own computer: the app offers This computer > Logs');
});
