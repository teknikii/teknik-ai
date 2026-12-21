'use strict';
// v0.2 core: login/sessions, keys, files, memory, settings, the tool loop with approvals,
// schedules, voice and static serving. A fake home PC (in-process WebSocket client) plays the node.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const fs = require('fs');
const WebSocket = require('ws');

const envFile = fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8');
process.env.DATABASE_URL = envFile.match(/DATABASE_URL=(.*)/)[1].replace(/\/teknik_ai$/, '/teknik_ai_test');
process.env.NODE_ENV = 'test';
process.env.TEKNIK_FILES_DIR = path.join(require('os').tmpdir(), `teknik-files-${process.pid}`);

const db = require('../core/db');
const auth = require('../core/auth');
const tools = require('../core/tools');
const schedules = require('../core/schedules');
const { createServer } = require('../core/server');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let core, base, key, fakePc;
const seen = { model: [], tool: [], raw: [] };

// ---- fake model: decides from the last message ----
function lastUserText(msgs) {
  const u = [...msgs].reverse().find((m) => m.role === 'user');
  if (!u) return '';
  return typeof u.content === 'string' ? u.content : u.content.filter((p) => p.type === 'text').map((p) => p.text).join(' ');
}
function modelReply(body) {
  seen.model.push(body);
  const last = body.messages.at(-1);
  if (last.role === 'tool') return { text: `Finished: ${last.content.slice(0, 40)}` };
  const t = lastUserText(body.messages);
  const call = (name, args) => ({ tool: { id: `call_${name}`, name, args: JSON.stringify(args) } });
  if (t.startsWith('remember')) return call('remember', { text: 'The owner likes teal.' });
  if (t.startsWith('run ls')) return call('pc_shell', { command: 'ls -la' });
  if (t.startsWith('draw')) return call('generate_image', { prompt: 'a teal moon' });
  if (t.startsWith('bad args')) return { tool: { id: 'call_bad', name: 'recall', args: '{not json' } };
  return { text: 'Hello there' };
}
function sse(reply) {
  const ev = [];
  if (reply.tool) {
    ev.push({ choices: [{ delta: { tool_calls: [{ index: 0, id: reply.tool.id, type: 'function', function: { name: reply.tool.name, arguments: '' } }] } }] });
    ev.push({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: reply.tool.args } }] } }] });
  } else {
    for (const w of reply.text.match(/.{1,6}/g)) ev.push({ choices: [{ delta: { content: w } }] });
  }
  ev.push({ choices: [], usage: { prompt_tokens: 3, completion_tokens: 2 } });
  return ev.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('') + 'data: [DONE]\n\n';
}

function startFakePc(nodeToken) {
  return new Promise((resolve) => {
    const ws = new WebSocket(base.replace('http', 'ws') + '/node/connect', { headers: { authorization: `Bearer ${nodeToken}` } });
    const send = (m) => ws.send(JSON.stringify(m));
    ws.on('open', () => {
      send({ t: 'hello', name: 'fake-pc', version: 'test', models: ['main', 'fast', 'whisper', 'tts', 'image'],
        capabilities: { tools: ['pc_shell', 'pc_read_file', 'pc_write_file', 'pc_list_dir'], workspace: '/home/me/TeknikWork', sandbox: 'bwrap' } });
      setTimeout(resolve, 100);
    });
    ws.on('message', (raw) => {
      const m = JSON.parse(raw);
      if (m.t === 'tool') {
        seen.tool.push(m);
        return send({ t: 'tool_result', id: m.id, ok: true, result: 'exit 0\nfile-a\nfile-b' });
      }
      if (m.t !== 'req') return;
      const body = m.body ? Buffer.from(m.body, 'base64') : Buffer.alloc(0);
      seen.raw.push({ path: m.path, headers: m.headers, body });
      let status = 200; let type = 'application/json'; let out;
      if (m.path === '/v1/chat/completions') { type = 'text/event-stream'; out = sse(modelReply(JSON.parse(body))); }
      else if (m.path === '/v1/images/generations') out = JSON.stringify({ data: [{ b64_json: Buffer.from('PNGDATA').toString('base64') }] });
      else if (m.path === '/v1/audio/transcriptions') out = JSON.stringify({ text: ' hello from voice ' });
      else if (m.path === '/v1/audio/speech') { type = 'audio/mpeg'; out = 'MP3BYTES'; }
      else { status = 404; out = '{}'; }
      send({ t: 'head', id: m.id, status, headers: { 'content-type': type } });
      send({ t: 'chunk', id: m.id, data: Buffer.from(out).toString('base64') });
      send({ t: 'end', id: m.id });
    });
    fakePc = ws;
  });
}

async function call(method, p, body, { k = key, cookie, headers = {} } = {}) {
  const h = { 'content-type': 'application/json', ...headers };
  if (k) h.authorization = `Bearer ${k}`;
  if (cookie) h.cookie = cookie;
  const r = await fetch(base + p, { method, headers: h, body: body === undefined ? undefined : (Buffer.isBuffer(body) ? body : JSON.stringify(body)) });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch { /* sse or bytes */ }
  return { status: r.status, json, text, headers: r.headers };
}
const events = (text) => text.split('\n\n').filter(Boolean).map((b) => ({ ev: b.match(/^event: (\w+)/)[1], data: JSON.parse(b.split('\ndata: ')[1]) }));

// Stream a message and react to events as they arrive (for approvals).
async function streamSend(convId, content, onEvent) {
  const r = await fetch(`${base}/api/conversations/${convId}/messages`, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify({ content }) });
  const reader = r.body.getReader(); const dec = new TextDecoder(); let buf = ''; const out = [];
  for (;;) {
    const { value, done } = await reader.read(); if (done) break;
    buf += dec.decode(value, { stream: true });
    let i; while ((i = buf.indexOf('\n\n')) >= 0) {
      const blk = buf.slice(0, i); buf = buf.slice(i + 2);
      const e = { ev: blk.match(/^event: (\w+)/)[1], data: JSON.parse(blk.split('\ndata: ')[1]) };
      out.push(e); if (onEvent) await onEvent(e);
    }
  }
  return out;
}

test.before(async () => {
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await db.migrate();
  tools._setSearchOk(false);
  key = await auth.createApiKey('owner', 'test');
  // Permission modes: new chats default to Auto; these checks are about approvals as Ask mode (today's behaviour) makes them.
  await require('../core/settings').patch((await db.query("SELECT id FROM users WHERE name = 'owner'")).rows[0].id, { permissions: { default_mode: 'ask' } });
  core = createServer();
  await new Promise((r) => core.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${core.address().port}`;
  await startFakePc(await auth.createNodeToken('fake-pc'));
});
test.after(async () => { fakePc.close(); core.closeAllConnections?.(); core.close(); await db.pool.end(); });

test('login, session cookie, CSRF header, logout', async () => {
  assert.equal((await call('POST', '/api/auth/login', { password: 'nope' }, { k: null })).status, 401);
  await auth.setPassword('owner', 'correct horse battery');
  const ok = await call('POST', '/api/auth/login', { password: 'correct horse battery' }, { k: null, headers: { 'x-forwarded-proto': 'https' } });
  assert.equal(ok.status, 200);
  const sc = ok.headers.get('set-cookie');
  assert.match(sc, /HttpOnly/); assert.match(sc, /SameSite=Lax/); assert.match(sc, /Secure/);
  const cookie = sc.split(';')[0];
  const me = await call('GET', '/api/me', undefined, { k: null, cookie });
  assert.deepEqual(me.json, { user: { name: 'owner' }, via: 'session' });
  assert.equal((await call('POST', '/api/conversations', {}, { k: null, cookie })).status, 403, 'no CSRF header');
  assert.equal((await call('POST', '/api/conversations', {}, { k: null, cookie, headers: { 'x-teknik-app': '1' } })).status, 201);
  await call('POST', '/api/auth/logout', undefined, { k: null, cookie, headers: { 'x-teknik-app': '1' } });
  assert.equal((await call('GET', '/api/me', undefined, { k: null, cookie })).status, 401);
});

test('login is throttled after 10 failures', async () => {
  const h = { 'x-forwarded-for': '203.0.113.9' };
  for (let i = 0; i < 10; i++) assert.equal((await call('POST', '/api/auth/login', { password: 'x' }, { k: null, headers: h })).status, 401);
  assert.equal((await call('POST', '/api/auth/login', { password: 'correct horse battery' }, { k: null, headers: h })).status, 429);
});

test('API keys: create, use, revoke', async () => {
  const c = await call('POST', '/api/keys', { name: 'chrome' });
  assert.equal(c.status, 201); assert.match(c.json.key, /^tk_/);
  assert.equal((await call('GET', '/api/me', undefined, { k: c.json.key })).json.via, 'key');
  assert.ok((await call('GET', '/api/keys')).json.data.some((x) => x.name === 'chrome'));
  await call('DELETE', `/api/keys/${c.json.id}`);
  assert.equal((await call('GET', '/api/me', undefined, { k: c.json.key })).status, 401);
});

test('files: upload, read back, private, inlined for the model', async () => {
  const up = await call('POST', '/api/files?name=cat.png', Buffer.from('fakepng'), { headers: { 'content-type': 'image/png' } });
  assert.equal(up.status, 201); assert.equal(up.json.mime, 'image/png');
  const got = await fetch(base + up.json.url, { headers: { authorization: `Bearer ${key}` } });
  assert.equal(Buffer.from(await got.arrayBuffer()).toString(), 'fakepng');
  const other = await auth.createApiKey('stranger', 'k');
  assert.equal((await call('GET', up.json.url, undefined, { k: other })).status, 404);
  const c = await call('POST', '/api/conversations', {});
  await call('POST', `/api/conversations/${c.json.id}/messages`, { content: [{ type: 'text', text: 'what is this' }, { type: 'image_url', image_url: { url: up.json.url } }], stream: false });
  const sent = seen.model.at(-1).messages.at(-1).content;
  assert.equal(sent[1].image_url.url, `data:image/png;base64,${Buffer.from('fakepng').toString('base64')}`);
});

test('settings and memories go into the system prompt', async () => {
  await call('PATCH', '/api/settings', { instructions: 'Call me Boss.', auto_approve: ['pc_shell', 'not_a_tool'] });
  const s = await call('GET', '/api/settings');
  assert.deepEqual(s.json.auto_approve, ['pc_shell']);
  await call('PATCH', '/api/settings', { auto_approve: [] });
  const m = await call('POST', '/api/memories', { text: 'Owner has a 6900 XT.' });
  assert.equal(m.status, 201);
  assert.equal((await call('GET', '/api/memories?q=6900')).json.data.length, 1);
  const c = await call('POST', '/api/conversations', {});
  await call('POST', `/api/conversations/${c.json.id}/messages`, { content: 'hi', stream: false });
  const sys = seen.model.at(-1).messages[0];
  assert.equal(sys.role, 'system');
  assert.match(sys.content, /Call me Boss\./); assert.match(sys.content, /6900 XT/);
});

test('tool loop: model calls remember, core runs it, model answers', async () => {
  const c = await call('POST', '/api/conversations', {});
  const r = await call('POST', `/api/conversations/${c.json.id}/messages`, { content: 'remember that I like teal' });
  const ev = events(r.text);
  assert.deepEqual(ev.map((e) => e.ev).filter((e) => e !== 'delta'), ['start', 'tool_call', 'tool_result', 'done']);
  assert.equal(ev.find((e) => e.ev === 'tool_call').data.needs_approval, false);
  assert.equal(ev.find((e) => e.ev === 'tool_result').data.ok, true);
  assert.match(ev.at(-1).data.content, /^Finished: Saved to memory/);
  assert.ok((await call('GET', '/api/memories?q=teal')).json.data.length >= 1);
  const full = await call('GET', `/api/conversations/${c.json.id}`);
  assert.deepEqual(full.json.messages.map((m) => m.role), ['user', 'assistant', 'tool', 'assistant']);
  assert.equal(full.json.messages[1].tool_calls[0].name, 'remember');
  assert.equal(full.json.messages[2].ok, true);
  // the second model call carried the tool call + result in OpenAI shape
  const msgs = seen.model.at(-1).messages;
  assert.equal(msgs.at(-2).tool_calls[0].function.name, 'remember');
  assert.equal(msgs.at(-1).role, 'tool');
});

test('chat mode does not offer PC tools, cowork does', async () => {
  const chat = await call('POST', '/api/conversations', {});
  assert.ok(!chat.json.tools.includes('pc_shell'));
  await call('POST', `/api/conversations/${chat.json.id}/messages`, { content: 'hi', stream: false });
  assert.ok(!seen.model.at(-1).tools.some((t) => t.function.name === 'pc_shell'));
  const cw = await call('POST', '/api/conversations', { mode: 'cowork' });
  assert.ok(cw.json.tools.includes('pc_shell'));
  await call('POST', `/api/conversations/${cw.json.id}/messages`, { content: 'hi', stream: false });
  assert.ok(seen.model.at(-1).tools.some((t) => t.function.name === 'pc_shell'));
  assert.match(seen.model.at(-1).messages[0].content, /\/home\/me\/TeknikWork/);
  assert.ok(!seen.model.at(-1).tools.some((t) => t.function.name === 'web_search'), 'search is down, so it is left out');
});

test('approval: PC command waits for the owner, approve runs it on the PC', async () => {
  const c = await call('POST', '/api/conversations', { mode: 'cowork' });
  const before = seen.tool.length;
  const ev = await streamSend(c.json.id, 'run ls please', async (e) => {
    if (e.ev === 'approval_required') {
      assert.equal(seen.tool.length, before, 'nothing runs before approval');
      const a = await call('POST', `/api/conversations/${c.json.id}/approvals`, { call_id: e.data.call_id, approve: true });
      assert.equal(a.status, 200);
    }
  });
  assert.deepEqual(ev.map((e) => e.ev).filter((e) => e !== 'delta'), ['start', 'tool_call', 'approval_required', 'tool_result', 'done']);
  assert.equal(seen.tool.length, before + 1);
  assert.deepEqual(seen.tool.at(-1).args, { command: 'ls -la' });
  assert.equal(ev.find((e) => e.ev === 'tool_result').data.ok, true);
});

test('approval: deny never reaches the PC', async () => {
  const c = await call('POST', '/api/conversations', { mode: 'cowork' });
  const before = seen.tool.length;
  const ev = await streamSend(c.json.id, 'run ls now', async (e) => {
    if (e.ev === 'approval_required') await call('POST', `/api/conversations/${c.json.id}/approvals`, { call_id: e.data.call_id, approve: false });
  });
  assert.equal(seen.tool.length, before);
  const tr = ev.find((e) => e.ev === 'tool_result').data;
  assert.equal(tr.ok, false); assert.match(tr.result, /denied/);
  assert.equal((await call('POST', `/api/conversations/${c.json.id}/approvals`, { call_id: 'nope', approve: true })).status, 404);
});

test('auto-approve skips the prompt; non-stream refuses approval tools', async () => {
  await call('PATCH', '/api/settings', { auto_approve: ['pc_shell'] });
  const c = await call('POST', '/api/conversations', { mode: 'cowork' });
  const ev = events((await call('POST', `/api/conversations/${c.json.id}/messages`, { content: 'run ls auto' })).text);
  assert.ok(!ev.some((e) => e.ev === 'approval_required'));
  assert.equal(ev.find((e) => e.ev === 'tool_call').data.needs_approval, false);
  await call('PATCH', '/api/settings', { auto_approve: [] });
  const before = seen.tool.length;
  const r = await call('POST', `/api/conversations/${c.json.id}/messages`, { content: 'run ls quiet', stream: false });
  assert.equal(r.status, 200);
  assert.equal(seen.tool.length, before);
  assert.match(r.json.tool_events[0].result, /needs the owner to approve/);
});

test('bad tool arguments are reported back to the model, not crashed on', async () => {
  const c = await call('POST', '/api/conversations', {});
  const ev = events((await call('POST', `/api/conversations/${c.json.id}/messages`, { content: 'bad args' })).text);
  const tr = ev.find((e) => e.ev === 'tool_result').data;
  assert.equal(tr.ok, false); assert.match(tr.result, /not valid JSON/);
  assert.equal(ev.at(-1).ev, 'done');
});

test('generate_image saves the picture and shows it', async () => {
  const c = await call('POST', '/api/conversations', {});
  const ev = events((await call('POST', `/api/conversations/${c.json.id}/messages`, { content: 'draw a moon' })).text);
  const tr = ev.find((e) => e.ev === 'tool_result').data;
  assert.equal(tr.ok, true); assert.match(tr.file.url, /^\/api\/files\//);
  const img = await fetch(base + tr.file.url, { headers: { authorization: `Bearer ${key}` } });
  assert.equal(Buffer.from(await img.arrayBuffer()).toString(), 'PNGDATA');
  const req = seen.raw.find((r) => r.path === '/v1/images/generations');
  assert.equal(JSON.parse(req.body).model, 'image');
});

test('schedules: validate cron, run now, posts into its own conversation', async () => {
  assert.equal((await call('POST', '/api/schedules', { name: 'x', cron: '99 * * * *', prompt: 'hi' })).status, 400);
  const s = await call('POST', '/api/schedules', { name: 'Morning', cron: '0 8 * * *', prompt: 'Good morning' });
  assert.equal(s.status, 201); assert.ok(s.json.next_run_at);
  const r = await schedules.runOne((await db.query('SELECT * FROM schedules WHERE id = $1', [s.json.id])).rows[0]);
  assert.equal(r.ok, true);
  const after = (await call('GET', '/api/schedules')).json.data.find((x) => x.id === s.json.id);
  assert.equal(after.last_status, 'ok');
  const conv = await call('GET', `/api/conversations/${after.conversation_id}`);
  assert.equal(conv.json.source, 'schedule');
  assert.deepEqual(conv.json.messages.map((m) => m.role), ['user', 'assistant']);
  assert.equal(conv.json.messages[1].content, 'Hello there');
  // due schedules are picked up by tick()
  await db.query(`UPDATE schedules SET next_run_at = now() - interval '1 minute' WHERE id = $1`, [s.json.id]);
  await schedules.tick(); await sleep(300);
  const conv2 = await call('GET', `/api/conversations/${after.conversation_id}`);
  assert.equal(conv2.json.messages.length, 4);
});

test('voice: transcribe sends multipart to the PC, speech returns audio', async () => {
  const t = await call('POST', '/api/audio/transcribe', Buffer.from('RIFFxxxxWAVE'), { headers: { 'content-type': 'audio/wav' } });
  assert.deepEqual(t.json, { text: 'hello from voice' });
  const req = seen.raw.find((r) => r.path === '/v1/audio/transcriptions');
  assert.match(req.headers['content-type'], /^multipart\/form-data; boundary=/);
  assert.match(req.body.toString(), /name="model"\r\n\r\nwhisper/);
  assert.match(req.body.toString(), /filename="audio.wav"/);
  const sp = await fetch(`${base}/api/audio/speech`, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify({ text: 'hi' }) });
  assert.equal(sp.headers.get('content-type'), 'audio/mpeg');
  assert.equal(Buffer.from(await sp.arrayBuffer()).toString(), 'MP3BYTES');
});

test('status shows features from the connected PC', async () => {
  const s = (await call('GET', '/api/status')).json;
  assert.deepEqual(s.features, { voice_in: true, voice_out: true, images: true, pc_tools: true, web_search: false, browser_endpoints: true });
  assert.equal(s.nodes[0].capabilities.sandbox, 'bwrap');
});

test('fetch_url refuses this server and private networks', async () => {
  for (const url of ['http://127.0.0.1:3400/health', 'http://localhost:8888/', 'http://[::1]/', 'http://10.0.0.1/', 'http://169.254.169.254/latest/meta-data/', 'file:///etc/passwd']) {
    const r = await tools.run('fetch_url', { url }, { userId: 1 });
    assert.equal(r.ok, false, url);
  }
});

test('the app is served with an SPA fallback and API 404s stay JSON', async () => {
  const idx = path.join(__dirname, '..', 'app', 'index.html');
  if (!fs.existsSync(idx)) return;
  const r = await fetch(base + '/c/some-chat');
  assert.equal(r.status, 200); assert.match(r.headers.get('content-type'), /text\/html/);
  assert.match(r.headers.get('content-security-policy'), /default-src 'self'/);
  assert.equal((await fetch(base + '/nope.js')).status, 404);
  assert.equal((await fetch(base + '/../.env')).status !== 200 || !(await (await fetch(base + '/../.env')).text()).includes('DATABASE_URL'), true);
  const api = await fetch(base + '/api/nope', { headers: { authorization: `Bearer ${key}` } });
  assert.equal(api.status, 404); assert.match(api.headers.get('content-type'), /json/);
});
