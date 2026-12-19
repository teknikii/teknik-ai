'use strict';
// Core with bring-your-own providers and NO home PC: OpenAI-compatible + Anthropic mocks,
// the tool loop, alias mapping, encrypted keys, and OpenAI-shaped /v1 passthrough for Anthropic.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const fs = require('fs');
const net = require('net');
const crypto = require('crypto');
const { spawn } = require('child_process');

const envFile = fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8');
process.env.DATABASE_URL = envFile.match(/DATABASE_URL=(.*)/)[1].replace(/\/teknik_ai$/, '/teknik_ai_test');
process.env.NODE_ENV = 'test';
process.env.TEKNIK_SECRET_KEY = crypto.randomBytes(32).toString('base64');
process.env.TEKNIK_FILES_DIR = path.join(require('os').tmpdir(), `teknik-files-${process.pid}`);

const db = require('../core/db');
const auth = require('../core/auth');
const tools = require('../core/tools');
const { createServer } = require('../core/server');

let core, base, key, mock, mockBase, oaiId, antId;
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const reqs = async () => (await fetch(`${mockBase}/_requests`)).json();
const reset = () => fetch(`${mockBase}/_reset`);
async function call(method, p, body, k = key) {
  const r = await fetch(base + p, { method, headers: { authorization: `Bearer ${k}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* sse */ }
  return { status: r.status, json, text, headers: r.headers };
}
const events = (text) => text.split('\n\n').filter(Boolean).map((b) => ({ ev: b.match(/^event: (\w+)/)[1], data: JSON.parse(b.split('\ndata: ')[1]) }));
const textOf = (ev) => ev.filter((e) => e.ev === 'delta').map((e) => e.data.text).join('');

test.before(async () => {
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await db.migrate();
  tools._setSearchOk(false);
  key = await auth.createApiKey('owner', 'test');
  const port = await freePort();
  mock = spawn(process.execPath, [path.join(__dirname, '..', 'app/dev/mock-providers.js'), String(port)], { stdio: 'ignore' });
  mockBase = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 50; i++) { try { await fetch(`${mockBase}/_requests`); break; } catch { await new Promise((r) => setTimeout(r, 100)); } }
  core = createServer();
  await new Promise((r) => core.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${core.address().port}`;
});
test.after(async () => { mock.kill(); core.closeAllConnections?.(); core.close(); await db.pool.end(); });

test('no node and no provider: a clear error', async () => {
  const r = await call('POST', '/v1/chat/completions', { model: 'teknik', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(r.status, 503); assert.equal(r.json.error.type, 'backend_offline');
  assert.match(r.json.error.message, /no AI provider is set up/);
});

test('add an OpenAI-compatible provider: test, save, it appears in status and /v1/models', async () => {
  const t = await call('POST', '/api/providers/test', { kind: 'openai', base_url: `${mockBase}/v1` });
  assert.deepEqual(t.json, { ok: true, models: ['mock-llama', 'no-tools-model'] });
  const c = await call('POST', '/api/providers', { name: 'Local Llama', kind: 'openai', preset: 'llamacpp', base_url: `${mockBase}/v1/`, default_model: 'mock-llama', models: t.json.models });
  assert.equal(c.status, 201); assert.equal(c.json.slug, 'local-llama'); assert.equal(c.json.base_url, `${mockBase}/v1`);
  oaiId = c.json.id;
  const s = (await call('GET', '/api/status')).json;
  assert.equal(s.providers[0].name, 'Local Llama');
  assert.equal(s.models.find((m) => m.id === 'teknik').available, true);
  const v1 = (await call('GET', '/v1/models')).json.data.map((m) => m.id);
  assert.ok(v1.includes('local-llama:mock-llama') && v1.includes('local-llama:no-tools-model'));
  const list = await call('GET', '/api/providers');
  assert.ok(list.json.presets.some((p) => p.id === 'anthropic'));
});

test('a chat with no PC goes to the provider, streams and saves', async () => {
  const conv = await call('POST', '/api/conversations', {});
  const r = await call('POST', `/api/conversations/${conv.json.id}/messages`, { content: 'hello provider' });
  const ev = events(r.text);
  assert.equal(ev[0].data.via, 'Local Llama');
  assert.match(textOf(ev), /Local reply\*\* from mock-llama.*You said: hello provider/);
  assert.equal(ev.at(-1).ev, 'done');
  const full = await call('GET', `/api/conversations/${conv.json.id}`);
  assert.equal(full.json.messages[1].model, 'mock-llama');
});

test('tool loop through an OpenAI-compatible provider', async () => {
  const conv = await call('POST', '/api/conversations', {});
  await reset();
  const ev = events((await call('POST', `/api/conversations/${conv.json.id}/messages`, { content: 'please remember I like teal' })).text);
  assert.deepEqual(ev.map((e) => e.ev).filter((e) => e !== 'delta' && e !== 'reasoning'), ['start', 'tool_call', 'tool_result', 'done']);
  assert.match(textOf(ev), /Done\. Saved to memory: The user likes teal\./);
  const r = await reqs();
  assert.equal(r[0].body.model, 'mock-llama');
  assert.ok(!r[0].body.tools.some((t) => t.function.name === 'pc_shell'), 'chat mode has no PC tools');
  assert.equal(r[1].body.messages.at(-1).role, 'tool');
});

test('Anthropic provider: key is encrypted at rest and never returned', async () => {
  const c = await call('POST', '/api/providers', { name: 'Claude', kind: 'anthropic', base_url: `${mockBase}/anthropic/v1`, api_key: 'sk-ant-test', default_model: 'claude-mock' });
  assert.equal(c.status, 201); antId = c.json.id;
  assert.equal(c.json.key_last4, 'test'); assert.equal(c.json.has_key, true);
  assert.ok(!('api_key' in c.json) && !('key_enc' in c.json));
  const row = (await db.query('SELECT * FROM providers WHERE id = $1', [antId])).rows[0];
  assert.ok(!JSON.stringify(row).includes('sk-ant-test'), 'plain key in the DB row');
  assert.match(row.key_enc, /^v1:/);
  assert.ok(!(await call('GET', '/api/providers')).text.includes('sk-ant-test'));
  assert.deepEqual((await call('POST', '/api/providers/test', { id: antId })).json, { ok: true, models: ['claude-mock'] });
  const wrong = (await call('POST', '/api/providers/test', { id: antId, api_key: 'nope' })).json;
  assert.equal(wrong.ok, false); assert.equal(wrong.type, 'provider_auth');
});

test('alias mapping sends teknik to Anthropic, tool loop works there too', async () => {
  const other = await auth.createApiKey('stranger', 'k');
  assert.equal((await call('PATCH', '/api/settings', { aliases: { teknik: { provider_id: antId, model: 'claude-mock' } } }, other)).status, 400, 'cannot map to someone else\'s provider');
  assert.equal((await call('GET', `/api/providers/${antId}`, undefined, other)).status, 404);
  const s = await call('PATCH', '/api/settings', { aliases: { teknik: { provider_id: antId, model: 'claude-mock' } } });
  // the old alias name is accepted and saved under its role id (main)
  assert.deepEqual(s.json.aliases.main, { provider_id: antId, model: 'claude-mock' });
  assert.equal(s.json.aliases.teknik, undefined);
  const conv = await call('POST', '/api/conversations', {});
  const ev = events((await call('POST', `/api/conversations/${conv.json.id}/messages`, { content: 'hi claude' })).text);
  assert.equal(ev[0].data.via, 'Claude');
  assert.ok(ev.some((e) => e.ev === 'reasoning' || e.ev === 'delta'));
  assert.match(textOf(ev), /Claude mock here\. You said: hi claude/);
  await reset();
  const ev2 = events((await call('POST', `/api/conversations/${conv.json.id}/messages`, { content: 'remember my dog' })).text);
  const tr = ev2.find((e) => e.ev === 'tool_result');
  assert.equal(tr.data.ok, true); assert.match(tr.data.result, /dog named Rex/);
  assert.match(textOf(ev2), /Saved it\. I will remember\./);
  const sent = (await reqs()).at(-1).body;
  assert.equal(sent.messages.at(-1).content[0].type, 'tool_result');
  assert.match(sent.system, /You are Teknik/);
  await call('PATCH', '/api/settings', { aliases: { teknik: null } });
  assert.deepEqual((await call('GET', '/api/settings')).json.aliases, {});
});

test('/v1/chat/completions to an Anthropic provider speaks OpenAI (non-stream, stream, tools)', async () => {
  const plain = await call('POST', '/v1/chat/completions', { model: 'claude:claude-mock', messages: [{ role: 'system', content: 'S' }, { role: 'user', content: 'ping' }] });
  assert.equal(plain.status, 200);
  assert.equal(plain.json.object, 'chat.completion');
  assert.match(plain.json.choices[0].message.content, /You said: ping/);
  assert.equal(plain.headers.get('x-teknik-via'), 'Claude');
  const st = await call('POST', '/v1/chat/completions', { model: 'claude:claude-mock', stream: true, messages: [{ role: 'user', content: 'ping' }] });
  assert.match(st.headers.get('content-type'), /event-stream/);
  const chunks = st.text.split('\n\n').filter((l) => l.startsWith('data: {')).map((l) => JSON.parse(l.slice(6)));
  assert.equal(chunks[0].object, 'chat.completion.chunk');
  assert.match(chunks.map((c) => (c.choices[0] && c.choices[0].delta.content) || '').join(''), /You said: ping/);
  assert.match(st.text, /data: \[DONE\]\n\n$/);
  const tl = await call('POST', '/v1/chat/completions', { model: 'claude:claude-mock', messages: [{ role: 'user', content: 'remember this' }], tools: [{ type: 'function', function: { name: 'remember', parameters: { type: 'object', properties: { text: { type: 'string' } } } } }] });
  const tc = tl.json.choices[0].message.tool_calls[0];
  assert.deepEqual([tc.id, tc.type, tc.function.name, JSON.parse(tc.function.arguments)], ['toolu_01', 'function', 'remember', { text: 'The user has a dog named Rex.' }]);
  assert.equal(tl.json.choices[0].finish_reason, 'stop');
  const emb = await call('POST', '/v1/embeddings', { model: 'claude:claude-mock', input: 'x' });
  assert.equal(emb.status, 400);
});

test('/v1 passthrough to an OpenAI-compatible provider is untouched', async () => {
  const r = await call('POST', '/v1/chat/completions', { model: 'local-llama:mock-llama', stream: true, messages: [{ role: 'user', content: 'yo' }] });
  assert.equal(r.status, 200); assert.equal(r.headers.get('x-teknik-model'), 'mock-llama');
  const txt = r.text.split('\n\n').filter((l) => l.startsWith('data: {')).map((l) => JSON.parse(l.slice(6)).choices[0]?.delta?.content || '').join('');
  assert.match(txt, /Local reply\*\* from mock-llama/);
});

test('rotate and clear keys; disable and delete providers', async () => {
  const p1 = await call('PATCH', `/api/providers/${antId}`, { api_key: 'sk-ant-new1' });
  assert.equal(p1.json.key_last4, 'new1');
  const p2 = await call('PATCH', `/api/providers/${antId}`, { api_key: '' });
  assert.equal(p2.json.has_key, false); assert.equal(p2.json.key_last4, null);
  await call('PATCH', `/api/providers/${oaiId}`, { enabled: false });
  await call('PATCH', `/api/providers/${antId}`, { enabled: false });
  const r = await call('POST', '/v1/chat/completions', { model: 'teknik', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(r.status, 503);
  assert.equal((await call('DELETE', `/api/providers/${antId}`)).json.deleted, true);
  assert.equal((await call('GET', `/api/providers/${antId}`)).status, 404);
  assert.equal((await call('POST', '/api/providers', { kind: 'other', base_url: 'http://x' })).status, 400);
  assert.equal((await call('POST', '/api/providers', { kind: 'openai', base_url: 'file:///etc' })).status, 400);
});
