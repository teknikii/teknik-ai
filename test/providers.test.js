'use strict';
// The one shared provider layer (packages/providers): streaming, tools, images, fallback, abort,
// OpenAI wire-format output, and the vendored copies staying byte-identical.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const net = require('net');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
let P; let mock; let base;

const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
async function collect(gen) { const out = []; for await (const ev of gen) out.push(ev); return out; }
const reqs = async () => (await fetch(`${base}/_requests`)).json();
const reset = () => fetch(`${base}/_reset`);

test.before(async () => {
  P = await import(path.join(ROOT, 'packages/providers/index.js'));
  const port = await freePort();
  mock = spawn(process.execPath, [path.join(ROOT, 'app/dev/mock-providers.js'), String(port)], { stdio: 'ignore' });
  base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 50; i++) { try { await fetch(`${base}/_requests`); break; } catch { await new Promise((r) => setTimeout(r, 100)); } }
});
test.after(() => { if (mock) mock.kill(); });

const oai = () => ({ kind: 'openai', baseUrl: `${base}/v1`, name: 'Mock' });
const ant = (extra = {}) => ({ kind: 'anthropic', baseUrl: `${base}/anthropic/v1`, apiKey: 'sk-ant-test', name: 'Claude', ...extra });
const TOOLS = [{ name: 'remember', description: 'save', parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } }];

test('vendored copies are identical to packages/providers', () => {
  const src = fs.readFileSync(path.join(ROOT, 'packages/providers/index.js'));
  for (const copy of ['app/js/providers/index.js', 'extension/lib/providers/index.js']) {
    assert.ok(src.equals(fs.readFileSync(path.join(ROOT, copy))), `${copy} drifted: run bin/sync-providers.sh`);
  }
});

// The desktop Code view (desktop/code) has no copy: its providers.js re-exports packages/providers and esbuild
// bundles the one source. Fails if someone pastes a copy back in or the re-export points elsewhere.
test('the Code view uses packages/providers itself, not a copy', async () => {
  const shim = path.join(ROOT, 'desktop/code/src/providers.js');
  const code = fs.readFileSync(shim, 'utf8').split('\n').filter((l) => l.trim() && !l.trim().startsWith('//'));
  assert.deepEqual(code, ["export * from '../../../packages/providers/index.js';"], 'desktop/code/src/providers.js must only re-export packages/providers');
  // Node reads desktop/code as CommonJS, so load the shim as a module with its one import made absolute.
  const spec = code[0].match(/'([^']+)'/)[1];
  const abs = require('url').pathToFileURL(path.resolve(path.dirname(shim), spec)).href;
  assert.equal(abs, require('url').pathToFileURL(path.join(ROOT, 'packages/providers/index.js')).href);
  const viaShim = await import('data:text/javascript,' + encodeURIComponent(code[0].replace(spec, abs)));
  assert.ok(Object.keys(P).length > 3);
  assert.deepEqual(Object.keys(viaShim).sort(), Object.keys(P).sort());
  for (const k of Object.keys(P)) assert.equal(viaShim[k], P[k], `${k} is not the packages/providers export`);
  assert.ok(!fs.existsSync(path.join(ROOT, 'editor/web/src/providers.js')), 'stale editor copy of the providers is back');
});

test('lists models for both kinds', async () => {
  assert.deepEqual(await P.listModels(oai()), ['mock-llama', 'no-tools-model']);
  assert.deepEqual(await P.listModels(ant()), ['claude-mock']);
  await assert.rejects(P.listModels(ant({ apiKey: 'bad' })), (e) => e instanceof P.ProviderError && e.status === 401 && e.type === 'provider_auth');
});

test('OpenAI-compatible: text, reasoning, usage, done', async () => {
  const ev = await collect(P.streamChat(oai(), { model: 'mock-llama', system: 'Be brief.', messages: [{ role: 'user', content: 'hello' }] }));
  const types = [...new Set(ev.map((e) => e.type))];
  assert.deepEqual(types, ['reasoning', 'text', 'usage', 'done']);
  assert.match(ev.filter((e) => e.type === 'text').map((e) => e.text).join(''), /Local reply.*You said: hello/);
  assert.equal(ev.at(-1).finishReason, 'stop');
  const sent = (await reqs()).at(-1).body;
  assert.deepEqual(sent.messages[0], { role: 'system', content: 'Be brief.' });
});

test('OpenAI-compatible: streamed tool call arrives whole and parsed', async () => {
  const ev = await collect(P.streamChat(oai(), { model: 'mock-llama', messages: [{ role: 'user', content: 'remember I like teal' }], tools: TOOLS }));
  const tc = ev.filter((e) => e.type === 'tool_call');
  assert.equal(tc.length, 1);
  assert.deepEqual({ id: tc[0].id, name: tc[0].name, arguments: tc[0].arguments, bad: tc[0].bad }, { id: 'call_mem1', name: 'remember', arguments: { text: 'The user likes teal.' }, bad: false });
  assert.equal(ev.at(-1).finishReason, 'tool_calls');
  const sent = (await reqs()).at(-1).body;
  assert.equal(sent.tools[0].type, 'function'); assert.equal(sent.tools[0].function.name, 'remember');
});

test('model without tool support: retried once without tools', async () => {
  await reset();
  const ev = await collect(P.streamChat(oai(), { model: 'no-tools-model', messages: [{ role: 'user', content: 'hi' }], tools: TOOLS }));
  assert.equal(ev.at(-1).type, 'done'); assert.equal(ev.at(-1).toolsDropped, true);
  const r = await reqs();
  assert.equal(r.length, 2); assert.ok(r[0].body.tools); assert.ok(!r[1].body.tools);
});

test('Anthropic: headers, system, thinking, text, usage', async () => {
  await reset();
  const ev = await collect(P.streamChat(ant({ thinking: true }), { model: 'claude-mock', system: 'Be brief.', messages: [{ role: 'user', content: 'hello there' }] }));
  assert.equal(ev.find((e) => e.type === 'reasoning').text, 'Claude mock is thinking.');
  assert.match(ev.filter((e) => e.type === 'text').map((e) => e.text).join(''), /You said: hello there/);
  assert.deepEqual(ev.find((e) => e.type === 'usage').usage, { prompt_tokens: 12, completion_tokens: 7, total_tokens: 19 });
  const r = (await reqs()).at(-1);
  assert.equal(r.headers['anthropic-version'], '2023-06-01');
  assert.equal(r.body.system, 'Be brief.'); assert.equal(r.body.thinking.type, 'enabled');
});

test('Anthropic: tool_use in, tool_result and images out, translated both ways', async () => {
  const ev = await collect(P.streamChat(ant(), { model: 'claude-mock', messages: [{ role: 'user', content: 'remember my dog' }], tools: TOOLS }));
  const tc = ev.find((e) => e.type === 'tool_call');
  assert.deepEqual([tc.id, tc.name, tc.arguments], ['toolu_01', 'remember', { text: 'The user has a dog named Rex.' }]);
  await reset();
  const history = [
    { role: 'user', content: [{ type: 'text', text: 'look' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] },
    { role: 'assistant', content: '', tool_calls: [{ id: 'toolu_01', name: 'remember', arguments: { text: 'x' } }] },
    { role: 'tool', tool_call_id: 'toolu_01', content: 'Saved', ok: true },
  ];
  const ev2 = await collect(P.streamChat(ant(), { model: 'claude-mock', messages: history, tools: TOOLS }));
  assert.match(ev2.filter((e) => e.type === 'text').map((e) => e.text).join(''), /Saved it/);
  const sent = (await reqs()).at(-1).body;
  assert.deepEqual(sent.messages[0].content[1], { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } });
  assert.deepEqual(sent.messages[1].content[0], { type: 'tool_use', id: 'toolu_01', name: 'remember', input: { text: 'x' } });
  assert.deepEqual(sent.messages[2].content[0], { type: 'tool_result', tool_use_id: 'toolu_01', content: 'Saved' });
  assert.equal(sent.tools[0].input_schema.type, 'object');
});

test('abort stops the stream', async () => {
  const ac = new AbortController();
  const gen = P.streamChat(oai(), { model: 'mock-llama', messages: [{ role: 'user', content: 'slow please' }], signal: ac.signal });
  await gen.next(); ac.abort();
  await assert.rejects((async () => { for await (const _ of gen) { /* drain */ } })(), (e) => e.name === 'AbortError');
});

test('unreachable provider gives a clear error', async () => {
  await assert.rejects(P.listModels({ kind: 'openai', baseUrl: 'http://127.0.0.1:9/v1', name: 'Nope' }), (e) => e.type === 'provider_unreachable' && /Could not reach Nope/.test(e.message));
});

test('OpenAI request in, OpenAI chunks and completion out (gateway translation)', async () => {
  const body = { model: 'x', max_tokens: 50, messages: [
    { role: 'system', content: 'S' }, { role: 'user', content: 'q' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'remember', arguments: '{"text":"a"}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: 'ok' }], tools: [{ type: 'function', function: TOOLS[0] }] };
  const r = P.fromOpenAIRequest(body);
  assert.equal(r.system, 'S'); assert.equal(r.options.maxTokens, 50);
  assert.deepEqual(r.messages[1].tool_calls[0], { id: 'c1', name: 'remember', arguments: { text: 'a' } });
  assert.equal(r.tools[0].name, 'remember');
  const enc = P.openAIChunkEncoder({ model: 'm', id: 'id1', created: 1 });
  const chunks = [{ type: 'text', text: 'Hi' }, { type: 'tool_call', id: 't1', name: 'remember', arguments: { text: 'b' }, raw: '{"text":"b"}' }, { type: 'done', finishReason: 'tool_calls' }].flatMap((e) => enc.encode(e));
  assert.deepEqual(chunks[0].choices[0].delta, { role: 'assistant', content: 'Hi' });
  assert.deepEqual(chunks[1].choices[0].delta.tool_calls[0], { index: 0, id: 't1', type: 'function', function: { name: 'remember', arguments: '{"text":"b"}' } });
  assert.equal(chunks[2].choices[0].finish_reason, 'tool_calls');
  const c = P.openAICompletion({ text: '', reasoning: '', toolCalls: [{ id: 't1', name: 'remember', arguments: { text: 'b' } }], usage: null, finishReason: 'tool_calls' }, { model: 'm' });
  assert.equal(c.choices[0].message.content, null);
  assert.equal(c.choices[0].message.tool_calls[0].function.arguments, '{"text":"b"}');
});
