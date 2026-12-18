'use strict';
// End-to-end: real core + real teknik-node process + a mock model server standing in for llama-swap.
// Uses the teknik_ai_test database (wiped at start).
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');
const fs = require('fs');

const envFile = fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8');
process.env.DATABASE_URL = envFile.match(/DATABASE_URL=(.*)/)[1].replace(/\/teknik_ai$/, '/teknik_ai_test');
process.env.TEKNIK_UPSTREAM_TIMEOUT_MS = '15000';

const db = require('../core/db');
const auth = require('../core/auth');
const { createServer } = require('../core/server');

const seen = { requests: [], aborted: 0 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const listen = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));

function mockBackend() {
  return http.createServer((req, res) => {
    if (req.url === '/v1/models') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ data: [{ id: 'main' }, { id: 'fast' }] })); }
    let body = ''; req.on('data', (c) => { body += c; });
    req.on('end', async () => {
      const j = JSON.parse(body); seen.requests.push(j);
      const words = ['Hel', 'lo', ' there'];
      if (!j.stream) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ id: 'x', choices: [{ index: 0, message: { role: 'assistant', content: words.join('') } }], model: j.model })); }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      let closed = false; res.on('close', () => { if (!res.writableFinished) { closed = true; seen.aborted++; } });
      const slow = j.messages.some((m) => m.content === 'slow please');
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: 'thinking...' } }] })}\n\n`);
      for (let i = 0; i < (slow ? 200 : words.length); i++) {
        if (closed) return;
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: words[i % 3] } }] })}\n\n`);
        await sleep(slow ? 50 : 5);
      }
      res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 5, completion_tokens: 3 } })}\n\n`);
      res.end('data: [DONE]\n\n');
    });
  });
}

let core, mock, nodeProc, base, key, nodeToken, mockPort;

async function api(method, p, body, k = key) {
  const r = await fetch(base + p, { method, headers: { authorization: `Bearer ${k}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  let j = null; try { j = JSON.parse(text); } catch { /* sse */ }
  return { status: r.status, json: j, text, headers: r.headers };
}

function startNode() {
  nodeProc = spawn(process.execPath, [path.join(__dirname, '..', 'node', 'teknik-node.js')], {
    env: { ...process.env, TEKNIK_CORE: base, TEKNIK_NODE_TOKEN: nodeToken, TEKNIK_BACKEND: `http://127.0.0.1:${mockPort}`, TEKNIK_NODE_NAME: 'test-pc', TEKNIK_NODE_CONFIG: '/nonexistent', TEKNIK_WORKSPACE: require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'tkws-')) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  nodeProc.stdout.on('data', (d) => { if (process.env.DEBUG) process.stdout.write('[node] ' + d); });
}

async function waitFor(fn, ms = 10000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await fn()) return; await sleep(100); }
  throw new Error('timed out waiting');
}

test.before(async () => {
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await db.migrate();
  key = await auth.createApiKey('owner', 'test');
  nodeToken = await auth.createNodeToken('test-pc');
  mock = mockBackend(); mockPort = await listen(mock);
  core = createServer(); base = `http://127.0.0.1:${await listen(core)}`;
  startNode();
  await waitFor(async () => (await api('GET', '/api/status')).json.nodes.some((n) => n.models.includes('main')));
});

test.after(async () => {
  if (nodeProc) nodeProc.kill();
  core.closeAllConnections?.(); core.close(); mock.close();
  await db.pool.end();
});

test('health is public, everything else needs a key', async () => {
  const h = await fetch(base + '/health').then((r) => r.json());
  assert.equal(h.ok, true);
  assert.equal(h.nodes_online, 1);
  assert.equal((await api('GET', '/v1/models', null, 'tk_wrong')).status, 401);
  assert.equal((await api('GET', '/v1/models', null, nodeToken)).status, 401, 'a node token is not an API key');
});

test('models list shows aliases with availability', async () => {
  const { json } = await api('GET', '/v1/models');
  const by = Object.fromEntries(json.data.map((m) => [m.id, m]));
  assert.equal(by.teknik.available, true);
  assert.equal(by['teknik-fast'].available, true);
  assert.equal(by['teknik-code'].available, false);
});

test('OpenAI chat completion goes through the node with the alias resolved', async () => {
  const r = await api('POST', '/v1/chat/completions', { model: 'teknik', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(r.status, 200);
  assert.equal(r.json.choices[0].message.content, 'Hello there');
  assert.equal(seen.requests.at(-1).model, 'main');
  assert.equal(r.headers.get('x-teknik-via'), 'test-pc');
});

test('OpenAI streaming is passed through untouched', async () => {
  const r = await api('POST', '/v1/chat/completions', { model: 'teknik-fast', stream: true, messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /event-stream/);
  assert.match(r.text, /data: \[DONE\]/);
  assert.equal(seen.requests.at(-1).model, 'fast');
});

test('conversation: stream, save, title, history is sent on the next turn', async () => {
  const c = await api('POST', '/api/conversations', { source: 'cli', system_prompt: 'Be brief.' });
  assert.equal(c.status, 201);
  const r = await api('POST', `/api/conversations/${c.json.id}/messages`, { content: 'What is   the capital of France?' });
  assert.equal(r.status, 200);
  const events = r.text.split('\n\n').filter(Boolean).map((b) => b.match(/^event: (\w+)/)[1]);
  assert.deepEqual([events[0], events[1], events.at(-1)], ['start', 'reasoning', 'done']);
  assert.ok(events.includes('delta'));
  const full = await api('GET', `/api/conversations/${c.json.id}`);
  assert.equal(full.json.title, 'What is the capital of France?');
  assert.equal(full.json.messages.length, 2);
  assert.equal(full.json.messages[1].content, 'Hello there');
  assert.equal(full.json.messages[1].reasoning, 'thinking...');
  assert.deepEqual(full.json.messages[1].usage, { prompt_tokens: 5, completion_tokens: 3 });
  // second turn carries system + both earlier messages
  const r2 = await api('POST', `/api/conversations/${c.json.id}/messages`, { content: 'And Spain?', stream: false });
  assert.equal(r2.status, 200);
  assert.equal(r2.json.content, 'Hello there');
  const sent = seen.requests.at(-1).messages;
  assert.deepEqual(sent.map((m) => m.role), ['system', 'user', 'assistant', 'user']);
  const listed = await api('GET', '/api/conversations');
  assert.equal(listed.json.data[0].id, c.json.id);
});

test('conversations are private to their user', async () => {
  const other = await auth.createApiKey('someone-else', 'k');
  const c = await api('POST', '/api/conversations', {});
  assert.equal((await api('GET', `/api/conversations/${c.json.id}`, null, other)).status, 404);
  assert.equal((await api('DELETE', `/api/conversations/${c.json.id}`, null, other)).status, 404);
  assert.equal((await api('DELETE', `/api/conversations/${c.json.id}`)).status, 200);
});

test('a model no computer serves gives a clear 503', async () => {
  const r = await api('POST', '/v1/chat/completions', { model: 'teknik-code', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(r.status, 503);
  assert.equal(r.json.error.type, 'model_not_available');
});

test('closing the client cancels generation on the home PC and keeps the partial reply', async () => {
  const c = await api('POST', '/api/conversations', {});
  const before = seen.aborted;
  const ac = new AbortController();
  const r = await fetch(`${base}/api/conversations/${c.json.id}/messages`, { method: 'POST', signal: ac.signal, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify({ content: 'slow please' }) });
  const reader = r.body.getReader();
  await reader.read(); await reader.read();
  ac.abort();
  await waitFor(() => seen.aborted > before, 5000);
  await waitFor(async () => (await api('GET', `/api/conversations/${c.json.id}`)).json.messages.length === 2, 5000);
  const full = await api('GET', `/api/conversations/${c.json.id}`);
  assert.equal(full.json.messages[1].partial, true);
});

test('when the home PC goes offline the error says so', async () => {
  nodeProc.kill();
  await waitFor(async () => (await api('GET', '/api/status')).json.nodes.length === 0);
  const r = await api('POST', '/v1/chat/completions', { model: 'teknik', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(r.status, 503);
  assert.equal(r.json.error.type, 'backend_offline');
});
