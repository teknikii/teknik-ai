'use strict';
// Model serving follows computer ownership (docs/contracts.md section 31, WP-R1c) against a real Core on in-memory
// PGlite, with the owner and bob and fake computers serving models over the node WebSocket:
// - the owner's computer serves every user of the Core while settings.share_computer_models is on (the default),
//   and only the owner when it is off (only the owner may change it);
// - bob's computer serves only bob: the owner never gets its models;
// - model lists, status and errors never show a computer (or its raw models) the caller cannot use;
// - the Image Studio and the image tools follow the same rule.
// The live .env is never read.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
process.env.TEKNIK_DB = 'pglite'; process.env.TEKNIK_PGLITE_DIR = 'memory://'; process.env.NODE_ENV = 'test';
process.env.TEKNIK_FILES_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-files-model-ownership-'));
process.env.TEKNIK_SECRET_KEY = crypto.randomBytes(32).toString('base64');
process.env.TEKNIK_ENV_FILE = path.join(os.tmpdir(), `teknik-model-ownership-no-env-${process.pid}`);
delete process.env.TEKNIK_OWNER; delete process.env.TEKNIK_PUBLIC_URL; delete process.env.TEKNIK_DIRECT_BACKENDS;

const WebSocket = require('ws');
const db = require('../core/db');
const auth = require('../core/auth');
const nodes = require('../core/nodes');
const upstream = require('../core/upstream');
const tools = require('../core/tools');
const { createServer } = require('../core/server');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let core; let base; let ownerKey; let bobKey; let ownerId; let bobId;
const pcs = {}; // name -> {ws, served: [paths]}

function png(w, h) {
  const crc = (buf) => { let c = ~0; for (const b of buf) { c ^= b; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); } return ~c >>> 0; };
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const raw = Buffer.alloc((w * 3 + 1) * h, 0x50); for (let y = 0; y < h; y++) raw[y * (w * 3 + 1)] = 0;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

async function call(method, p, body, key) {
  const r = await fetch(base + p, { method, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: r.status, json, text };
}
const chat = (model, key) => call('POST', '/v1/chat/completions', { model, messages: [{ role: 'user', content: 'hi' }] }, key);

// A fake computer that serves models: answers chat with its own name and image requests with a small PNG.
function startPc(name, token, models, adminOps = []) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${base.replace('http', 'ws')}/node/connect`, { headers: { authorization: `Bearer ${token}` } });
    const pc = { ws, served: [] };
    const send = (m) => ws.send(JSON.stringify(m));
    ws.on('open', () => {
      send({ t: 'hello', name, version: '9.9.9', models, capabilities: { tools: [], models_admin: true, admin_ops: adminOps } });
      setTimeout(() => resolve(pc), 150);
    });
    ws.on('error', reject);
    ws.on('message', (raw) => {
      const m = JSON.parse(raw);
      if (m.t === 'engine_admin') { send({ t: 'engine_admin_result', id: m.id, ok: true, result: { file: `${name}-image.gguf`, family: 'chroma' } }); return; }
      if (m.t !== 'req') return;
      pc.served.push(m.path);
      const body = m.body ? JSON.parse(Buffer.from(m.body, 'base64').toString('utf8')) : {};
      const out = m.path.startsWith('/sdapi/') ? { images: [png(64, 64).toString('base64')] }
        : { id: 'x', object: 'chat.completion', model: body.model, choices: [{ index: 0, message: { role: 'assistant', content: `answered by ${name}` }, finish_reason: 'stop' }] };
      send({ t: 'head', id: m.id, status: 200, headers: { 'content-type': 'application/json' } });
      send({ t: 'chunk', id: m.id, data: Buffer.from(JSON.stringify(out)).toString('base64') });
      send({ t: 'end', id: m.id });
    });
    pcs[name] = pc;
  });
}
const setModels = async (name, models) => { pcs[name].ws.send(JSON.stringify({ t: 'models', models })); await sleep(100); };
async function waitJob(id, key) {
  const end = Date.now() + 10000;
  for (;;) { const r = await call('GET', `/api/images/jobs/${id}`, undefined, key); if (['done', 'failed', 'cancelled'].includes(r.json.status) || Date.now() > end) return r.json; await sleep(50); }
}

test.before(async () => {
  await db.migrate();
  ownerKey = await auth.createApiKey('owner', 'model ownership test');
  bobKey = await auth.createApiKey('bob', 'bob key');
  ownerId = String((await db.query("SELECT id FROM users WHERE name = 'owner'")).rows[0].id);
  bobId = String((await db.query("SELECT id FROM users WHERE name = 'bob'")).rows[0].id);
  core = createServer();
  await new Promise((r) => core.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${core.address().port}`;
  await startPc('laptop', await auth.createNodeToken('laptop'), ['main', 'laptop-raw', 'image'], ['image.info']); // the owner's
  await startPc('bob-pc', await auth.createNodeToken('bob-pc', bobId), ['coder', 'bob-raw']); // bob's
});
test.after(async () => {
  for (const pc of Object.values(pcs)) pc.ws.close();
  await sleep(100);
  nodes.closeAll(); core.closeAllConnections?.(); core.close();
  await auth.stopRevokeListener().catch(() => {}); await db.pool.end();
});

test('sharing is on by default: bob chats with the owner\'s computer and sees its models', async () => {
  assert.equal((await call('GET', '/api/settings', undefined, ownerKey)).json.share_computer_models, true);
  const r = await chat('main', bobKey);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.choices[0].message.content, 'answered by laptop');
  const raw = await chat('laptop-raw', bobKey);
  assert.equal(raw.status, 200, raw.text);
  const own = await chat('coder', bobKey);
  assert.equal(own.json.choices[0].message.content, 'answered by bob-pc', 'bob\'s own computer serves bob');
  const list = (await call('GET', '/v1/models', undefined, bobKey)).json.data;
  const ids = list.map((m) => m.id);
  assert.ok(ids.includes('laptop-raw') && ids.includes('bob-raw'), ids.join(','));
  assert.equal(list.find((m) => m.id === 'main').via, 'laptop');
});

test('the owner never gets bob\'s computer: no models, no name, errors name nothing', async () => {
  const list = await call('GET', '/v1/models', undefined, ownerKey);
  const ids = list.json.data.map((m) => m.id);
  assert.ok(ids.includes('laptop-raw'));
  assert.ok(!ids.includes('bob-raw'), 'bob\'s raw model is not listed for the owner');
  const coder = list.json.data.find((m) => m.id === 'coder');
  assert.equal(coder.available, false, 'only bob\'s computer serves coder');
  assert.equal(coder.via, undefined);
  assert.doesNotMatch(list.text, /bob-pc|bob-raw/);
  const status = await call('GET', '/api/status', undefined, ownerKey);
  assert.doesNotMatch(status.text, /bob-pc|bob-raw/, 'the owner\'s status never shows bob\'s computer');
  for (const model of ['coder', 'bob-raw']) {
    const r = await chat(model, ownerKey);
    assert.equal(r.status, 503, r.text);
    assert.equal(r.json.error.type, 'model_not_available');
    assert.doesNotMatch(r.text, /bob-pc/);
  }
  assert.equal(pcs['bob-pc'].served.filter((p) => p === '/v1/chat/completions').length, 1, 'bob\'s computer only ever served bob\'s one chat');
  // No user: no computer serves.
  assert.equal((await upstream.route('main')).kind, null);
  assert.equal(upstream.available('main'), false);
});

test('images follow the same rule', async () => {
  // Shared: bob's Image Studio uses the owner's image model.
  const info = (await call('GET', '/api/images/info', undefined, bobKey)).json;
  assert.equal(info.available, true);
  assert.equal(info.engine, 'laptop');
  assert.equal(info.model, 'laptop-image.gguf', 'image.info asked the owner\'s computer for bob');
  const g = await call('POST', '/api/images/generate', { prompt: 'a heron', n: 1 }, bobKey);
  assert.equal(g.status, 202, g.text);
  const job = await waitJob(g.json.job_id, bobKey);
  assert.equal(job.status, 'done', job.error);
  assert.equal(job.images[0].engine, 'laptop');
  assert.equal(tools.availability({ userId: bobId }).generate_image, true);

  // Now only bob's computer has an image model: the owner never uses it and never sees its name.
  await setModels('laptop', ['main', 'laptop-raw']);
  await setModels('bob-pc', ['coder', 'bob-raw', 'image']);
  const oi = await call('GET', '/api/images/info', undefined, ownerKey);
  assert.equal(oi.json.available, false);
  assert.equal(oi.json.reason, 'no_image_model');
  assert.equal(oi.json.engine, null);
  assert.doesNotMatch(oi.text, /bob-pc/);
  const og = await call('POST', '/api/images/generate', { prompt: 'a goose', n: 1 }, ownerKey);
  assert.equal(og.status, 503, og.text);
  assert.equal(og.json.error.type, 'model_not_available');
  assert.doesNotMatch(og.text, /bob-pc/);
  assert.equal(tools.availability({ userId: ownerId }).generate_image, false, 'no image tools for the owner from bob\'s computer');
  assert.equal((await call('GET', '/api/status', undefined, ownerKey)).json.features.images, false);
  assert.equal(tools.availability({ userId: bobId }).generate_image, true, 'bob\'s own image model serves bob');
  assert.equal((await call('GET', '/api/images/info', undefined, bobKey)).json.engine, 'bob-pc');
  await setModels('bob-pc', ['coder', 'bob-raw']);
  await setModels('laptop', ['main', 'laptop-raw', 'image']);
});

test('with share_computer_models off only the owner uses the owner\'s computer; only the owner can change it', async () => {
  const denied = await call('PATCH', '/api/settings', { share_computer_models: false }, bobKey);
  assert.equal(denied.status, 403, denied.text);
  assert.equal((await call('PATCH', '/api/settings', { share_computer_models: 'no' }, ownerKey)).status, 400);
  const off = await call('PATCH', '/api/settings', { share_computer_models: false }, ownerKey);
  assert.equal(off.status, 200, off.text);
  assert.equal(off.json.share_computer_models, false);

  for (const model of ['main', 'laptop-raw']) {
    const r = await chat(model, bobKey);
    assert.equal(r.status, 503, r.text);
    assert.doesNotMatch(r.text, /laptop(?!-raw)/, 'the error never names the owner\'s computer (the asked-for model name may show)');
  }
  const list = await call('GET', '/v1/models', undefined, bobKey);
  assert.ok(!list.json.data.some((m) => m.id === 'laptop-raw'));
  assert.equal(list.json.data.find((m) => m.id === 'main').available, false);
  assert.doesNotMatch(list.text, /laptop/);
  assert.doesNotMatch((await call('GET', '/api/status', undefined, bobKey)).text, /laptop/);
  const info = await call('GET', '/api/images/info', undefined, bobKey);
  assert.equal(info.json.available, false);
  assert.equal(info.json.reason, 'no_image_model', 'bob\'s own computer is online but has no image model');
  assert.doesNotMatch(info.text, /laptop/);
  assert.equal(tools.availability({ userId: bobId }).generate_image, false);
  assert.equal((await chat('coder', bobKey)).status, 200, 'bob\'s own computer still serves bob');
  assert.equal((await chat('main', ownerKey)).json.choices[0].message.content, 'answered by laptop', 'the owner still uses their own');

  // Back on: bob uses it again.
  assert.equal((await call('PATCH', '/api/settings', { share_computer_models: true }, ownerKey)).status, 200);
  assert.equal((await chat('main', bobKey)).json.choices[0].message.content, 'answered by laptop');
});
