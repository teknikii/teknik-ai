'use strict';
// Image Studio core: the exact prompt and settings reach the Engine's image model unchanged, jobs queue
// one at a time and can be cancelled, the gallery works, images go to chat, quota and old Engines are handled.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const fs = require('fs');
const zlib = require('zlib');
const WebSocket = require('ws');

const envFile = fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8');
process.env.DATABASE_URL = envFile.match(/DATABASE_URL=(.*)/)[1].replace(/\/teknik_ai$/, '/teknik_ai_test_images');
process.env.NODE_ENV = 'test';
process.env.TEKNIK_FILES_DIR = path.join(require('os').tmpdir(), `teknik-images-${process.pid}`);

const db = require('../core/db');
const auth = require('../core/auth');
const tools = require('../core/tools');
const { createServer } = require('../core/server');

function png(w, h) {
  const crc = (buf) => { let c = ~0; for (const b of buf) { c ^= b; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); } return ~c >>> 0; };
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const raw = Buffer.alloc((w * 3 + 1) * h, 0x50); for (let y = 0; y < h; y++) raw[y * (w * 3 + 1)] = 0;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let core, base, key, pc;
const engine = { old: false, delayMs: 0, seen: [], aborted: 0, family: 'chroma' };

function startEngine(tok) {
  return new Promise((resolve) => {
    pc = new WebSocket(base.replace('http', 'ws') + '/node/connect', { headers: { authorization: `Bearer ${tok}` } });
    const send = (m) => pc.send(JSON.stringify(m));
    const live = new Map();
    pc.on('open', () => {
      send({ t: 'hello', name: 'home-pc', version: 'test', models: ['main', 'image'], capabilities: { tools: [], models_admin: true, admin_ops: ['models.list', 'image.info'] } });
      setTimeout(resolve, 100);
    });
    pc.on('message', async (raw) => {
      const m = JSON.parse(raw);
      if (m.t === 'engine_admin') {
        if (m.op === 'image.info') send({ t: 'engine_admin_result', id: m.id, ok: true, result: { installed: true, file: 'Chroma1-HD-Q4_K_M.gguf', family: engine.family } });
        return;
      }
      if (m.t === 'cancel') { if (live.has(m.id)) { live.delete(m.id); engine.aborted++; } return; }
      if (m.t !== 'req') return;
      const body = JSON.parse(Buffer.from(m.body, 'base64'));
      engine.seen.push({ path: m.path, body });
      if (engine.old && m.path.startsWith('/sdapi/')) { send({ t: 'error', id: m.id, message: `path not allowed: ${m.path}` }); return; }
      live.set(m.id, true);
      if (engine.delayMs) await sleep(engine.delayMs);
      if (!live.has(m.id)) return; // cancelled
      live.delete(m.id);
      const n = body.batch_size || body.n || 1;
      const imgs = Array.from({ length: n }, () => png(body.width || 64, body.height || 64).toString('base64'));
      const out = m.path === '/v1/images/generations' ? { data: imgs.map((b) => ({ b64_json: b })) } : { images: imgs, parameters: body, info: '' };
      send({ t: 'head', id: m.id, status: 200, headers: { 'content-type': 'application/json' } });
      send({ t: 'chunk', id: m.id, data: Buffer.from(JSON.stringify(out)).toString('base64') }); send({ t: 'end', id: m.id });
    });
  });
}

const call = async (method, p, body, k = key) => {
  const r = await fetch(base + p, { method, headers: { authorization: `Bearer ${k}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let j = null; try { j = JSON.parse(text); } catch { /* raw */ } return { status: r.status, json: j, text };
};
async function waitJob(id, ms = 8000) {
  const end = Date.now() + ms;
  for (;;) { const r = await call('GET', `/api/images/jobs/${id}`); if (['done', 'failed', 'cancelled'].includes(r.json.status) || Date.now() > end) return r.json; await sleep(50); }
}

test.before(async () => {
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await db.migrate(); tools._setSearchOk(false);
  key = await auth.createApiKey('owner', 'test');
  core = createServer(); await new Promise((r) => core.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${core.address().port}`;
  await startEngine(await auth.createNodeToken('home-pc'));
});
test.after(async () => { pc.close(); core.closeAllConnections?.(); core.close(); await db.pool.end(); });

test('info reports the Engine image model and its defaults', async () => {
  const r = await call('GET', '/api/images/info');
  assert.equal(r.status, 200);
  assert.equal(r.json.engine, 'home-pc'); assert.equal(r.json.family, 'chroma'); assert.equal(r.json.model, 'Chroma1-HD-Q4_K_M.gguf');
  assert.deepEqual([r.json.defaults.steps, r.json.defaults.cfg_scale], [26, 4]);
  assert.equal(r.json.exact_settings, true);
});

test('generate sends the exact prompt and settings to txt2img, saves every image with its settings', async () => {
  const prompt = 'a woman on a beach at golden hour, 35mm photo, film grain <lora:x:1> "quoted" & raw';
  const r = await call('POST', '/api/images/generate', { prompt, negative_prompt: 'blurry, extra fingers', width: 832, height: 1216, steps: 26, cfg_scale: 4, seed: 12345, n: 2 });
  assert.equal(r.status, 202);
  const job = await waitJob(r.json.job_id);
  assert.equal(job.status, 'done', job.error);
  const sent = engine.seen.filter((s) => s.path === '/sdapi/v1/txt2img').at(-1).body;
  assert.equal(sent.prompt, prompt, 'prompt arrives byte for byte');
  assert.equal(sent.negative_prompt, 'blurry, extra fingers');
  assert.deepEqual([sent.width, sent.height, sent.steps, sent.cfg_scale, sent.seed, sent.batch_size, sent.model], [832, 1216, 26, 4, 12345, 2, 'image']);
  assert.equal(job.images.length, 2);
  assert.deepEqual(job.images.map((i) => i.seed), [12345, 12346]);
  assert.equal(job.images[0].prompt, prompt); assert.equal(job.images[0].width, 832); assert.equal(job.images[0].engine, 'home-pc');
  const img = await fetch(base + job.images[0].url, { headers: { authorization: `Bearer ${key}` } });
  assert.equal(img.headers.get('content-type'), 'image/png');
});

test('a random seed is chosen by Teknik so it can be reused later', async () => {
  const r = await call('POST', '/api/images/generate', { prompt: 'a cat', n: 1 });
  const job = await waitJob(r.json.job_id);
  const sent = engine.seen.at(-1).body;
  assert.ok(Number.isInteger(sent.seed) && sent.seed >= 0);
  assert.equal(job.images[0].seed, sent.seed);
  assert.ok(!('steps' in sent), 'no steps sent when the user left them on the model default');
});

test('edit sends the chosen image to img2img with the strength', async () => {
  const up = await fetch(`${base}/api/files?name=src.png`, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'image/png' }, body: png(640, 480) });
  const src = await up.json();
  const r = await call('POST', '/api/images/edit', { image: src.id, prompt: 'same scene at night', strength: 0.35, steps: 20 });
  assert.equal(r.status, 202, r.text);
  const job = await waitJob(r.json.job_id);
  assert.equal(job.status, 'done', job.error);
  const sent = engine.seen.at(-1);
  assert.equal(sent.path, '/sdapi/v1/img2img');
  assert.equal(sent.body.denoising_strength, 0.35);
  assert.deepEqual([sent.body.width, sent.body.height], [1152, 896]);
  assert.equal(Buffer.from(sent.body.init_images[0], 'base64').toString('hex', 0, 8), '89504e470d0a1a0a');
  assert.equal(job.images[0].mode, 'edit'); assert.equal(job.images[0].source_file_id, src.id); assert.equal(job.images[0].strength, 0.35);
  assert.equal((await call('POST', '/api/images/edit', { image: '00000000-0000-0000-0000-000000000000', prompt: 'x' })).status, 400);
});

test('jobs run one at a time; a queued job can be cancelled; a running job is cancelled on the Engine', async () => {
  engine.delayMs = 600;
  const a = await call('POST', '/api/images/generate', { prompt: 'first' });
  const b = await call('POST', '/api/images/generate', { prompt: 'second' });
  await sleep(100);
  const qb = (await call('GET', `/api/images/jobs/${b.json.job_id}`)).json;
  assert.equal(qb.status, 'queued'); assert.equal(qb.position, 1);
  assert.equal((await call('DELETE', `/api/images/jobs/${b.json.job_id}`)).json.status, 'cancelled');
  const before = engine.aborted;
  await call('DELETE', `/api/images/jobs/${a.json.job_id}`);
  const ja = await waitJob(a.json.job_id);
  assert.equal(ja.status, 'cancelled');
  await sleep(100);
  assert.equal(engine.aborted, before + 1, 'the Engine was told to stop');
  assert.ok(!engine.seen.some((s) => s.body.prompt === 'second'), 'the cancelled queued job never reached the Engine');
  engine.delayMs = 0;
});

test('gallery: newest first, paging, get, to-chat, delete', async () => {
  const page1 = await call('GET', '/api/images?limit=2');
  assert.equal(page1.json.data.length, 2); assert.ok(page1.json.next_before);
  const first = page1.json.data[0];
  assert.equal((await call('GET', `/api/images/${first.id}`)).json.id, first.id);
  const chat = await call('POST', `/api/images/${first.id}/to-chat`, {});
  const conv = await call('GET', `/api/conversations/${chat.json.conversation_id}`);
  assert.equal(conv.json.messages[0].role, 'user');
  assert.equal(conv.json.messages[0].content[1].image_url.url, first.url);
  const other = await auth.createApiKey('someone', 'k');
  assert.equal((await call('GET', `/api/images/${first.id}`, undefined, other)).status, 404, 'private to its owner');
  assert.equal((await call('DELETE', `/api/images/${first.id}`)).status, 200);
  assert.equal((await call('GET', `/api/images/${first.id}`)).status, 404);
  assert.equal((await fetch(base + first.url, { headers: { authorization: `Bearer ${key}` } })).status, 404, 'the file went with it');
});

test('an older Engine still makes images from the prompt and size, with a clear note; edits ask for an update', async () => {
  engine.old = true;
  const r = await call('POST', '/api/images/generate', { prompt: 'old engine', width: 512, height: 512, steps: 30, seed: 7 });
  const job = await waitJob(r.json.job_id);
  assert.equal(job.status, 'done', job.error);
  assert.match(job.warning, /older/);
  const sent = engine.seen.at(-1); assert.equal(sent.path, '/v1/images/generations'); assert.equal(sent.body.size, '512x512'); assert.equal(sent.body.prompt, 'old engine');
  assert.equal(job.images[0].seed, null, 'settings the Engine ignored are not recorded as used');
  const src = (await call('GET', '/api/images?limit=1')).json.data[0];
  const e = await call('POST', '/api/images/edit', { image: src.file_id, prompt: 'x' });
  const je = await waitJob(e.json.job_id);
  assert.equal(je.status, 'failed'); assert.match(je.error, /too old.*re-running the Engine installer/);
  engine.old = false;
});

test('a full storage refuses new images with a clear message', async () => {
  await db.query(`UPDATE users SET file_quota_mb = 1 WHERE name = 'owner'`);
  await db.query(`INSERT INTO files (user_id, name, mime, size, sha256) SELECT id, 'big', 'application/octet-stream', 2000000, 'x' FROM users WHERE name = 'owner'`);
  const r = await call('POST', '/api/images/generate', { prompt: 'x' });
  assert.equal(r.status, 413); assert.match(r.json.error.message, /storage is full/i);
  await db.query(`UPDATE users SET file_quota_mb = NULL WHERE name = 'owner'`); await db.query(`DELETE FROM files WHERE name = 'big'`);
});

test('no prompt, no Engine: friendly errors', async () => {
  assert.equal((await call('POST', '/api/images/generate', { prompt: '  ' })).status, 400);
  pc.close(); await sleep(300);
  const r = await call('POST', '/api/images/generate', { prompt: 'x' });
  assert.equal(r.status, 503); assert.match(r.json.error.message, /offline/);
});
