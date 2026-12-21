'use strict';
// The Mac fixes (0.10.4) against a real Core on in-memory PGlite: a computer that says hello as
// "<host> (this computer)" gets a name every route accepts, old saved token names are renamed, pairing a "Gaming PC"
// works, the installed model count reaches /api/engines and /api/computers, and a long chat is fitted to the model's
// real context (from the computer's hello, or from the model server's own refusal) instead of failing with
// "request (35191 tokens) exceeds the available context size (16384 tokens)". The live .env is never read.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
process.env.TEKNIK_DB = 'pglite'; process.env.TEKNIK_PGLITE_DIR = 'memory://'; process.env.NODE_ENV = 'test';
process.env.TEKNIK_FILES_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-files-macfix-'));
process.env.TEKNIK_SECRET_KEY = crypto.randomBytes(32).toString('base64');
process.env.TEKNIK_ENV_FILE = path.join(os.tmpdir(), `teknik-macfix-no-env-${process.pid}`);
delete process.env.TEKNIK_OWNER; delete process.env.TEKNIK_PUBLIC_URL;

const WebSocket = require('ws');
const db = require('../core/db');
const auth = require('../core/auth');
const nodes = require('../core/nodes');
const { createServer } = require('../core/server');

const CTX = 16384;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let core; let base; let ownerKey; let mac; let small;

async function call(method, p, body, key = ownerKey) {
  const r = await fetch(base + p, { method, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* sse */ }
  return { status: r.status, json, text };
}

// A model server like llama.cpp with a 16k context: a real tokenizer counts about 4 characters a token (Core's own
// estimate is 3, on the safe side). Too big: the same 400 llama.cpp sends.
function serveChat(body) {
  const tokens = Math.ceil(JSON.stringify(body.messages || []).length / 4);
  if (tokens > CTX) {
    return { status: 400, type: 'application/json', text: JSON.stringify({ error: { code: 400, message: `request (${tokens} tokens) exceeds the available context size (${CTX} tokens), try increasing it`, type: 'exceed_context_size_error', n_prompt_tokens: tokens, n_ctx: CTX } }) };
  }
  const base = { id: 'c', object: 'chat.completion.chunk', created: 1, model: body.model };
  const ev = [{ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: `fits: ${tokens} tokens` }, finish_reason: null }] },
    { ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }];
  return { status: 200, type: 'text/event-stream', text: ev.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('') + 'data: [DONE]\n\n' };
}

// The Mac: an older Teknik app that names itself "Mac mini (this computer)", one model file, loaded, 16k context.
function startMac(token) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${base.replace('http', 'ws')}/node/connect`, { headers: { authorization: `Bearer ${token}` } });
    const pc = { ws, seen: [], answers: [] };
    const send = (m) => ws.send(JSON.stringify(m));
    ws.on('open', () => {
      send({ t: 'hello', name: 'Mac mini (this computer)', version: '0.10.3', models: ['main', 'coder', 'fast', 'qwen3-8b', 'whisper', 'tts', 'image', 'teknik'],
        capabilities: { tools: [], local: true, installed: { count: 1, names: ['qwen3-8b'], loaded: 1, ctx: { main: CTX, coder: CTX, fast: CTX, 'qwen3-8b': CTX } } } });
      setTimeout(() => resolve(pc), 150);
    });
    ws.on('error', reject);
    ws.on('message', (raw) => {
      const m = JSON.parse(raw);
      if (m.t !== 'req') return;
      const body = m.body ? JSON.parse(Buffer.from(m.body, 'base64').toString('utf8')) : {};
      pc.seen.push(body);
      const out = serveChat(body); pc.answers.push(out.status);
      send({ t: 'head', id: m.id, status: out.status, headers: { 'content-type': out.type } });
      send({ t: 'chunk', id: m.id, data: Buffer.from(out.text).toString('base64') });
      send({ t: 'end', id: m.id });
    });
  });
}
// The same 16k model behind an OpenAI-compatible provider: Core does not know its context until it refuses.
function startSmall() {
  const seen = []; const answers = [];
  const server = http.createServer((req, res) => {
    if (req.url === '/v1/models') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ object: 'list', data: [{ id: 'tiny' }] })); }
    let b = ''; req.on('data', (c) => { b += c; });
    req.on('end', () => {
      const body = JSON.parse(b || '{}'); seen.push(body);
      const out = serveChat(body); answers.push(out.status);
      res.writeHead(out.status, { 'content-type': out.type }); res.end(out.text);
    });
  });
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({ server, seen, answers, base: `http://127.0.0.1:${server.address().port}` })));
}

// A long Hands-on chat stored in a conversation: about 35k tokens by Core's estimate, like the owner's.
async function longConversation(model) {
  const c = await call('POST', '/api/conversations', { model, mode: 'chat' });
  assert.equal(c.status, 201, c.text);
  const words = (n, w) => Array.from({ length: n }, (_, i) => `${w}${i}`).join(' ');
  for (let t = 0; t < 14; t++) {
    await db.query("INSERT INTO messages (conversation_id, role, content) VALUES ($1, 'user', $2)", [c.json.id, JSON.stringify(`Step ${t}: ${words(60, 'ask')}`)]);
    await db.query("INSERT INTO messages (conversation_id, role, content) VALUES ($1, 'assistant', $2)", [c.json.id, JSON.stringify(`Done with step ${t}. ${words(1200, 'log')}`)]);
  }
  return c.json.id;
}

test.before(async () => {
  await db.migrate();
  ownerKey = await auth.createApiKey('owner', 'mac fixes test');
  // A token saved by the 0.10.3 desktop app, before the rename.
  const raw = 'tn_' + crypto.randomBytes(32).toString('base64url');
  await db.query('INSERT INTO node_tokens (name, prefix, hash) VALUES ($1, $2, $3)', ['Mac mini (this computer)', raw.slice(0, 10), auth.sha256(raw)]);
  core = createServer();
  await new Promise((r) => core.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${core.address().port}`;
  mac = await startMac(raw);
  small = await startSmall();
  const p = await call('POST', '/api/providers', { name: 'Small', kind: 'openai', base_url: `${small.base}/v1`, default_model: 'tiny', models: ['tiny'] });
  assert.equal(p.status, 201, p.text);
  small.model = `${p.json.slug}:tiny`;
});
test.after(async () => {
  mac.ws.close(); small.server.close(); await sleep(100);
  nodes.closeAll(); core.closeAllConnections?.(); core.close();
  await auth.stopRevokeListener().catch(() => {}); await db.pool.end();
});

test('a computer that says hello as "<host> (this computer)" is called by a name every route accepts', async () => {
  const list = nodes.list();
  assert.deepEqual(list.map((n) => n.name), ['Mac-mini']);
  // The routes that said "bad computer name" and "meta.computer must be a computer name".
  const e = await call('GET', '/api/engines/Mac-mini');
  assert.notEqual(e.status, 400, e.text); assert.doesNotMatch(e.text, /bad computer name/);
  const c = await call('POST', '/api/conversations', { mode: 'cowork', meta: { computer: 'Mac-mini' } });
  assert.equal(c.status, 201, c.text);
  assert.equal((await call('PATCH', '/api/settings', { default_computer: 'Mac-mini' })).status, 200);
  await call('PATCH', '/api/settings', { default_computer: null });
});

test('saved token names no route accepts are renamed once; good names are left alone', async () => {
  // The Mac's own row was renamed when Core started (test.before saved it as "Mac mini (this computer)").
  assert.deepEqual((await db.query('SELECT name FROM node_tokens ORDER BY id')).rows.map((r) => r.name), ['Mac-mini']);
  await db.query("INSERT INTO node_tokens (name, prefix, hash) VALUES ('Gaming PC (this computer)', 'tn_x', 'h1'), ('vps', 'tn_y', 'h2'), ('Café box', 'tn_z', 'h3')");
  assert.equal(await nodes.fixTokenNames(), 2, 'the gaming PC and the café box');
  const names = (await db.query('SELECT name FROM node_tokens ORDER BY id')).rows.map((r) => r.name);
  assert.deepEqual(names, ['Mac-mini', 'Gaming-PC', 'vps', 'Cafe-box']);
  assert.equal(await nodes.fixTokenNames(), 0);
  await db.query("DELETE FROM node_tokens WHERE hash IN ('h1', 'h2', 'h3')");
});

test('pairing a computer called "Gaming PC" works and gives it a safe name', async () => {
  const code = await call('POST', '/api/nodes/pair-codes', { name: 'Gaming PC' });
  assert.equal(code.status, 201, code.text);
  const paired = await call('POST', '/api/nodes/pair', { code: code.json.code, name: 'ignored' });
  assert.equal(paired.status, 201, paired.text);
  assert.equal(paired.json.name, 'Gaming-PC');
  assert.equal((await auth.checkNodeToken({ headers: { authorization: `Bearer ${paired.json.token}` } })).name, 'Gaming-PC');
  // Straight to createNodeToken (the desktop app's own Core) too.
  const t = await auth.createNodeToken('Studio (this computer)');
  assert.equal((await auth.checkNodeToken({ headers: { authorization: `Bearer ${t}` } })).name, 'Studio');
});

test('the installed model count reaches /api/engines and /api/computers: one model file, loaded, never 4 or 8', async () => {
  const e = (await call('GET', '/api/engines')).json.data.find((x) => x.name === 'Mac-mini');
  assert.equal(e.installed.count, 1); assert.equal(e.installed.loaded, 1); assert.equal(e.local, true);
  const c = (await call('GET', '/api/computers')).json.data.find((x) => x.name === 'Mac-mini');
  assert.equal(c.installed.count, 1); assert.equal(c.local, true);
  // A later models frame updates it.
  mac.ws.send(JSON.stringify({ t: 'models', models: ['main', 'qwen3-8b', 'gemma-3'], installed: { count: 2, names: ['qwen3-8b', 'gemma-3'], loaded: null, ctx: { main: CTX } } }));
  await sleep(100);
  const after = (await call('GET', '/api/computers')).json.data.find((x) => x.name === 'Mac-mini');
  assert.equal(after.installed.count, 2); assert.equal(after.installed.loaded, null);
  mac.ws.send(JSON.stringify({ t: 'models', models: ['main', 'coder', 'fast', 'qwen3-8b'], installed: { count: 1, names: ['qwen3-8b'], loaded: 1, ctx: { main: CTX, coder: CTX, fast: CTX, 'qwen3-8b': CTX } } }));
  await sleep(100);
});

test('a 35k-token chat on the Mac\'s 16k model: fitted before sending, the model answers, no error', async () => {
  const id = await longConversation('main');
  mac.seen.length = 0; mac.answers.length = 0;
  const r = await call('POST', `/api/conversations/${id}/messages`, { content: 'yes', stream: false });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(mac.answers, [200], 'one request, and it fit');
  const sent = mac.seen[0].messages;
  assert.deepEqual(sent.at(-1), { role: 'user', content: 'yes' }, 'the latest turn stays');
  assert.ok(!sent.some((m) => /^Step 0:/.test(m.content)), 'the oldest turn went first');
  assert.ok(sent.some((m) => /^Step 13:/.test(m.content)), 'the newest earlier turn stayed');
  assert.match(sent[0].content, /oldest messages of this chat were left out/);
});

test('a model whose context Core does not know: its refusal names the size, Core fits the chat and tries once more', async () => {
  const id = await longConversation(small.model);
  small.seen.length = 0; small.answers.length = 0;
  const r = await call('POST', `/api/conversations/${id}/messages`, { content: 'yes', stream: false });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(small.answers, [400, 200], 'refused once, then fitted and answered');
  assert.ok(small.seen[1].messages.length < small.seen[0].messages.length);
  assert.match(r.json.content || JSON.stringify(r.json), /fits: \d+ tokens/);
});

test('even the latest message alone is too big: a plain message saying what to do, never the model server\'s words', async () => {
  const c = await call('POST', '/api/conversations', { model: 'main', mode: 'chat' });
  mac.seen.length = 0;
  const huge = Array.from({ length: 40000 }, (_, i) => `paste${i}`).join(' ');
  const r = await call('POST', `/api/conversations/${c.json.id}/messages`, { content: huge, stream: false });
  assert.equal(r.status, 400, r.text);
  assert.match(r.json.error.message, /This chat is too long for the model main/);
  assert.match(r.json.error.message, /Start a new chat, or pick a model with a longer context in the model menu/);
  assert.doesNotMatch(r.json.error.message, /exceeds the available context size/);
  assert.equal(mac.seen.length, 0, 'nothing was sent to the Mac');
  // Behind a provider: the refusal becomes the same plain message.
  const d = await call('POST', '/api/conversations', { model: small.model, mode: 'chat' });
  const s = await call('POST', `/api/conversations/${d.json.id}/messages`, { content: huge, stream: false });
  assert.equal(s.status, 400, s.text);
  assert.match(s.json.error.message, /This chat is too long for the model/);
  assert.doesNotMatch(s.json.error.message, /exceeds the available context size/);
});
