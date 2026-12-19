'use strict';
// edit_image: the model asks to edit, Core finds the latest image in the chat and sends it to the
// Engine's image model as image-to-image; the result is saved and shown.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const fs = require('fs');
const zlib = require('zlib');
const WebSocket = require('ws');

const envFile = fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8');
process.env.DATABASE_URL = envFile.match(/DATABASE_URL=(.*)/)[1].replace(/\/teknik_ai$/, '/teknik_ai_test_edit');
process.env.NODE_ENV = 'test';
process.env.TEKNIK_FILES_DIR = path.join(require('os').tmpdir(), `teknik-edit-${process.pid}`);

const db = require('../core/db');
const auth = require('../core/auth');
const tools = require('../core/tools');
const { createServer } = require('../core/server');

// A real 640x480 PNG (solid colour) so imageSize/fitSize run on real bytes.
function png(w, h) {
  const crc = (buf) => { let c = ~0; for (const b of buf) { c ^= b; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); } return ~c >>> 0; };
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const raw = Buffer.alloc((w * 3 + 1) * h, 0x40);
  for (let y = 0; y < h; y++) raw[y * (w * 3 + 1)] = 0;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

let core, base, key, pc; const seen = { img2img: [] };
const sse = (ev) => ev.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('') + 'data: [DONE]\n\n';
function reply(body) {
  const last = body.messages.at(-1);
  if (last.role === 'tool') return sse([{ choices: [{ delta: { content: 'Done.' } }] }]);
  return sse([{ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_e', type: 'function', function: { name: 'edit_image', arguments: JSON.stringify({ prompt: 'the same scene at night, purple sky', strength: 0.5 }) } }] } }] }]);
}

test.before(async () => {
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await db.migrate(); tools._setSearchOk(false);
  key = await auth.createApiKey('owner', 'test');
  core = createServer(); await new Promise((r) => core.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${core.address().port}`;
  const tok = await auth.createNodeToken('pc');
  await new Promise((resolve) => {
    pc = new WebSocket(base.replace('http', 'ws') + '/node/connect', { headers: { authorization: `Bearer ${tok}` } });
    const send = (m) => pc.send(JSON.stringify(m));
    pc.on('open', () => { send({ t: 'hello', name: 'pc', version: 'test', models: ['main', 'image'], capabilities: { tools: [] } }); setTimeout(resolve, 100); });
    pc.on('message', (raw) => {
      const m = JSON.parse(raw); if (m.t !== 'req') return;
      const body = JSON.parse(Buffer.from(m.body, 'base64'));
      let out; let type = 'application/json';
      if (m.path === '/v1/chat/completions') { type = 'text/event-stream'; out = reply(body); }
      else if (m.path === '/sdapi/v1/img2img') { seen.img2img.push(body); out = JSON.stringify({ images: [Buffer.from('EDITED').toString('base64')] }); }
      else out = '{}';
      send({ t: 'head', id: m.id, status: 200, headers: { 'content-type': type } });
      send({ t: 'chunk', id: m.id, data: Buffer.from(out).toString('base64') }); send({ t: 'end', id: m.id });
    });
  });
});
test.after(async () => { pc.close(); core.closeAllConnections?.(); core.close(); await db.pool.end(); });

const call = async (method, p, body, headers = {}) => {
  const r = await fetch(base + p, { method, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : (Buffer.isBuffer(body) ? body : JSON.stringify(body)) });
  const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* sse */ } return { status: r.status, json, text };
};

test('image size helpers read PNG headers and keep the shape near one megapixel', () => {
  assert.deepEqual(tools.imageSize(png(640, 480)), { width: 640, height: 480 });
  assert.deepEqual(tools.fitSize(640, 480), { width: 1152, height: 896 });
  const f = tools.fitSize(1080, 1920); assert.ok(f.height > f.width && f.width % 64 === 0 && f.height % 64 === 0);
});

test('edit_image edits the latest image in the chat and shows the result', async () => {
  const up = await call('POST', '/api/files?name=photo.png', png(640, 480), { 'content-type': 'image/png' });
  const c = await call('POST', '/api/conversations', {});
  const r = await call('POST', `/api/conversations/${c.json.id}/messages`, { content: [{ type: 'text', text: 'make it night' }, { type: 'image_url', image_url: { url: up.json.url } }] });
  const tr = r.text.split('\n\n').filter((b) => b.startsWith('event: tool_result')).map((b) => JSON.parse(b.split('\ndata: ')[1]))[0];
  assert.equal(tr.ok, true, tr.result);
  assert.match(tr.file.url, /^\/api\/files\//);
  const sent = seen.img2img.at(-1);
  assert.equal(sent.model, 'image');
  assert.equal(sent.denoising_strength, 0.5);
  assert.deepEqual([sent.width, sent.height], [1152, 896]);
  assert.equal(Buffer.from(sent.init_images[0], 'base64').toString('hex').slice(0, 16), '89504e470d0a1a0a', 'the uploaded PNG was sent');
  const img = await fetch(base + tr.file.url, { headers: { authorization: `Bearer ${key}` } });
  assert.equal(Buffer.from(await img.arrayBuffer()).toString(), 'EDITED');
});

test('with no image in the chat, edit_image says so instead of failing', async () => {
  const c = await call('POST', '/api/conversations', {});
  const r = await call('POST', `/api/conversations/${c.json.id}/messages`, { content: 'make it night' });
  const tr = r.text.split('\n\n').filter((b) => b.startsWith('event: tool_result')).map((b) => JSON.parse(b.split('\ndata: ')[1]))[0];
  assert.equal(tr.ok, false); assert.match(tr.result, /no image in this chat/);
});

test('service models are not chat models: hidden from the list, clear error if picked', async () => {
  const list = (await call('GET', '/v1/models')).json.data.map((m) => m.id);
  assert.ok(!list.includes('image') && !list.includes('fast'), list.join(','));
  const c = await call('POST', '/api/conversations', { model: 'image' });
  const r = await call('POST', `/api/conversations/${c.json.id}/messages`, { content: 'hi', stream: false });
  assert.equal(r.status, 400); assert.equal(r.json.error.type, 'not_a_chat_model'); assert.match(r.json.error.message, /Pick Main/);
});
