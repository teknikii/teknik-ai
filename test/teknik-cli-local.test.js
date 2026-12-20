'use strict';
// The `teknik` command with only a provider key and no Core (WP-T4): the own-AI backend commands use (packages/cli/local:
// local-core over local-store), the OpenCode plugin's store adapter (teknik code in own-AI mode), the opencode.json
// entries, teknik export / import, and teknik sync to a Teknik Cloud server, a WebDAV folder and a Teknik Core.
// Mock provider: app/dev/mock-providers.js. Cloud, WebDAV and Core are small fakes in this file (no database).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { Readable } = require('stream');

const ROOT = path.join(__dirname, '..');
const router = require('../packages/cli/router');
const { Config } = require('../packages/cli/config');
const local = require('../packages/cli/local');
const { opencodeLocal } = require('../packages/cli/local/opencode');
const localStore = require('../packages/local-store');

const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-cli-local-'));
test.after(() => fs.rmSync(SCRATCH, { recursive: true, force: true }));
let n = 0;
function tmpDirs() {
  const d = path.join(SCRATCH, String(++n));
  return { config: path.join(d, 'config'), home: path.join(d, 'home'), root: d };
}
function cleanEnv(d, extra = {}) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^TEKNIK_/.test(k) && k !== 'NO_COLOR') env[k] = v;
  return { ...env, TEKNIK_CONFIG_DIR: d.config, TEKNIK_HOME: d.home, NO_COLOR: '1', ...extra };
}
function sink() { const s = { text: '', write(c) { s.text += c; return true; }, isTTY: false }; return s; }
async function run(argv, d, { env = {}, stdin } = {}) {
  const stdout = sink(); const stderr = sink();
  const code = await router.main(argv, { env: cleanEnv(d, env), stdout, stderr, interactive: false, stdin: stdin || Readable.from([]) });
  let json = null; try { json = JSON.parse(stdout.text); } catch { /* not json */ }
  return { code, out: stdout.text, err: stderr.text, json };
}
const readJ = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });

// ---------- the mock provider ----------
let mock; let P;
test.before(async () => {
  const port = await freePort();
  mock = spawn(process.execPath, [path.join(ROOT, 'app/dev/mock-providers.js'), String(port)], { stdio: 'ignore' });
  P = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 50; i++) { try { await fetch(`${P}/_requests`); break; } catch { await new Promise((r) => setTimeout(r, 100)); } }
});
test.after(() => { if (mock) mock.kill(); });
const providerRequests = async () => (await fetch(`${P}/_requests`)).json();

async function ownAi(d, extra = []) {
  const r = await run(['setup', '--own-ai', '--preset', 'ollama', '--base-url', `${P}/v1`, '--model', 'mock-llama', '--profile', 'mine', '--json', ...extra], d);
  assert.equal(r.code, 0, r.out + r.err);
  return r.json;
}
function ctxFor(d) {
  const env = cleanEnv(d);
  return { config: new Config(env), env, flags: {} };
}
async function collect(it) { const out = []; for await (const ev of it) out.push(ev); return out; }

async function chat(client, text, convId) {
  const conv = convId ? { id: convId } : await client.post('/api/conversations', {});
  const events = await collect(client.sse('POST', `/api/conversations/${conv.id}/messages`, { content: text }));
  return { conv, events };
}

// ---------- own-AI backend: chat and ask with no Core ----------

test('own AI: clientFor gives a Core-shaped client that chats with the provider, keeps history in files and remembers', async () => {
  const d = tmpDirs();
  await ownAi(d);
  const client = await local.clientFor(ctxFor(d));
  assert.equal(client.local, true);
  assert.deepEqual(await client.get('/api/me'), { user: { name: 'You' }, via: 'local' });

  const { conv, events } = await chat(client, 'hello there');
  const names = events.map((e) => e.event);
  assert.equal(names[0], 'start');
  assert.ok(names.includes('reasoning') && names.includes('delta'), names.join(','));
  assert.equal(names[names.length - 1], 'done');
  const done = events[events.length - 1].data;
  assert.match(done.content, /Local reply\*\* from mock-llama\. You said: hello there/);
  assert.equal(done.via, 'Ollama');

  // History on disk, under TEKNIK_HOME/local (contracts section 30), written atomically (no temp files left).
  const dir = path.join(d.home, 'local');
  const ix = readJ(path.join(dir, 'index.json'));
  assert.equal(ix.conversations.length, 1);
  assert.equal(ix.conversations[0].title, 'hello there');
  assert.equal(ix.conversations[0].model, 'mine::mock-llama');
  const file = readJ(path.join(dir, 'conversations', `${conv.id}.json`));
  assert.deepEqual(file.messages.map((m) => m.role), ['user', 'assistant']);
  assert.ok(!fs.readdirSync(dir).some((f) => f.endsWith('.tmp')));
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(dir, 'index.json')).mode & 0o077, 0, 'store files are private');

  // The remember tool saves a memory; the next turn's system prompt carries it.
  const r2 = await chat(client, 'please remember my colour', conv.id);
  const tc = r2.events.find((e) => e.event === 'tool_call');
  assert.equal(tc.data.name, 'remember');
  assert.equal(r2.events.find((e) => e.event === 'tool_result').data.ok, true);
  assert.deepEqual(readJ(path.join(dir, 'memories.json')).data.map((m) => m.text), ['The user likes teal.']);
  await client.patch('/api/settings', { instructions: 'Answer in short sentences.' });
  await chat(client, 'what do you know', conv.id);
  const last = (await providerRequests()).filter((x) => x.path === '/v1/chat/completions').pop();
  const system = JSON.stringify(last.body.messages[0]);
  assert.match(system, /The user likes teal\./);
  assert.match(system, /Answer in short sentences\./);

  // A conversation is listed and searchable like on a Core.
  const list = await client.get('/api/conversations?q=teal');
  assert.equal(list.data.length, 1);
  const full = await client.get(`/api/conversations/${conv.id}`);
  assert.deepEqual(full.messages.map((m) => m.role), ['user', 'assistant', 'user', 'assistant', 'tool', 'assistant', 'user', 'assistant']);
});

test('own AI, no Core: teknik ask, chat, chats, memory and projects work through clientFor (WP-T3)', async () => {
  const d = tmpDirs();
  await ownAi(d);
  const ok = async (argv, opts) => { const r = await run(argv, d, opts); assert.equal(r.code, 0, `${argv.join(' ')}: ${r.out}${r.err}`); return r; };

  // ask: one answer, a picture goes inside the message (there is no file store), a text file as text.
  let r = await ok(['ask', 'first question']);
  assert.match(r.out, /You said: first question/);
  const png = path.join(d.root, 'dot.png');
  fs.mkdirSync(d.root, { recursive: true });
  fs.writeFileSync(png, Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108020000009077053e0000000c4944415408d763f8cfc0000003010100c9fe92ef0000000049454e44ae426082', 'hex'));
  fs.writeFileSync(path.join(d.root, 'notes.txt'), 'the notes\n');
  r = await ok(['ask', 'look at these', '-f', png, '-f', path.join(d.root, 'notes.txt'), '--json']);
  assert.match(r.json.content, /You said:/);
  const sent = (await providerRequests()).filter((x) => x.path === '/v1/chat/completions').pop().body.messages.find((m) => m.role === 'user' && Array.isArray(m.content));
  assert.ok(sent.content.some((p) => p.type === 'image_url' && /^data:image\/png;base64,/.test(p.image_url.url)), JSON.stringify(sent).slice(0, 300));
  assert.ok(sent.content.some((p) => p.type === 'text' && /File notes\.txt:[\s\S]*the notes/.test(p.text)));

  // chat: lines on stdin are messages; --last continues the newest chat.
  r = await ok(['chat', '--json'], { stdin: Readable.from(['hello from chat\n', 'and again\n']) });
  assert.equal(r.json.replies.length, 2);
  assert.match(r.json.replies[1].content, /You said: and again/);
  const chatId = r.json.conversation_id;
  r = await ok(['chat', '--last', '--json'], { stdin: Readable.from(['one more\n']) });
  assert.equal(r.json.conversation_id, chatId);

  // chats: list (paged here), search, show, rename, export, delete.
  r = await ok(['chats', '--json', '--limit', '2']);
  assert.equal(r.json.data.length, 2);
  assert.equal(r.json.data[0].id, chatId);
  r = await ok(['chats', 'search', 'first', '--json']);
  assert.deepEqual(r.json.data.map((c) => c.title), ['first question']);
  r = await ok(['chats', 'show', chatId.slice(0, 8), '--json']);
  assert.deepEqual(r.json.messages.filter((m) => m.role === 'user').map((m) => m.content), ['hello from chat', 'and again', 'one more']);
  await ok(['chats', 'rename', chatId, 'Renamed here']);
  r = await ok(['chats', 'export', chatId, '--format', 'md']);
  assert.match(r.out, /^# Renamed here/m);
  r = await ok(['chats', '--json']);
  assert.equal(r.json.data.length, 3);
  const firstId = r.json.data.find((c) => c.title === 'first question').id;
  await ok(['chats', 'delete', firstId, '--yes']);
  assert.equal((await ok(['chats', '--json'])).json.data.length, 2);

  // memory: add, list, search, edit, forget, overview.
  await ok(['memory', 'add', 'My cat is called Pixel']);
  await ok(['memory', 'add', 'I work nights']);
  r = await ok(['memory', '--json']);
  assert.equal(r.json.data.length, 2);
  r = await ok(['memory', 'list', 'Pixel', '--json']);
  assert.deepEqual(r.json.data.map((m) => m.text), ['My cat is called Pixel']);
  await ok(['memory', 'edit', String(r.json.data[0].id), 'My cat is called Byte']);
  r = await ok(['memory', 'overview', '--json']);
  assert.deepEqual(r.json.memories.map((m) => m.text).sort(), ['I work nights', 'My cat is called Byte']);
  const night = r.json.memories.find((m) => m.text === 'I work nights');
  await ok(['memory', 'forget', String(night.id), '--yes']);
  assert.deepEqual((await ok(['memory', '--json'])).json.data.map((m) => m.text), ['My cat is called Byte']);

  // projects: create, instructions, a file (kept in the project), download it back, move a chat in, delete.
  r = await ok(['projects', 'create', 'Garden', '--instructions', 'Answer like a gardener.', '--json']);
  const proj = r.json.id;
  await ok(['projects', 'add-file', 'Garden', path.join(d.root, 'notes.txt')]);
  r = await ok(['projects', 'show', 'Garden', '--json']);
  assert.equal(r.json.instructions, 'Answer like a gardener.');
  assert.deepEqual(r.json.files.map((f) => [f.name, f.kind]), [['notes.txt', 'text']]);
  const out = path.join(d.root, 'back.txt');
  await ok(['projects', 'download', 'Garden', 'notes.txt', '-o', out]);
  assert.equal(fs.readFileSync(out, 'utf8'), 'the notes\n');
  await ok(['projects', 'move', chatId, 'Garden']);
  r = await ok(['projects', 'chats', 'Garden', '--json']);
  assert.deepEqual(r.json.data.map((c) => c.id), [chatId]);
  await ok(['ask', 'in the garden', '--project', proj]);
  const sys = JSON.stringify((await providerRequests()).filter((x) => x.path === '/v1/chat/completions').pop().body.messages[0]);
  assert.match(sys, /Answer like a gardener\./);
  assert.match(sys, /the notes/);
  await ok(['projects', 'delete', 'Garden', '--yes']);
  assert.deepEqual((await ok(['projects', '--json'])).json.data, []);

  // settings: instructions and the default model are kept here and go into the next chat.
  await ok(['settings', 'set', 'instructions', 'Sign every answer with a dot.']);
  r = await ok(['settings', '--json']);
  assert.equal(r.json.instructions, 'Sign every answer with a dot.');
  assert.equal(r.json.default_model, 'mine::mock-llama');
  assert.equal((await ok(['settings', 'instructions', '--json'])).json.instructions, 'Sign every answer with a dot.');
  await ok(['ask', 'with instructions']);
  assert.match(JSON.stringify((await providerRequests()).filter((x) => x.path === '/v1/chat/completions').pop().body.messages[0]), /Sign every answer with a dot\./);

  // What only a Core has still says so.
  for (const argv of [['approvals'], ['open', chatId], ['crew'], ['images'], ['settings', 'permissions'], ['settings', 'set', 'history', '20']]) {
    const x = await run([...argv, '--json'], d);
    assert.equal(x.code, 4, argv.join(' ')); assert.equal(x.json.error.type, 'needs_core');
  }
});

test('own AI: Core-only paths and streams say "needs a Teknik Core" (exit 4); a Core profile gets the Core client', async () => {
  const d = tmpDirs();
  await ownAi(d);
  const client = await local.clientFor(ctxFor(d));
  await assert.rejects(client.get('/api/crew'), (e) => e.exit === 4 && e.type === 'needs_core' && /Crew needs a Teknik Core/.test(e.message));
  await assert.rejects(client.post('/api/tools/web_search/run', { args: {} }), (e) => e.exit === 4 && /Web search/.test(e.message));
  await assert.rejects(collect(client.sse('GET', '/api/events')), (e) => e.exit === 4);
  await assert.rejects(client.get('/api/conversations/nope'), (e) => e.status === 404);

  // Without a model the turn stops before anything is sent, with a clear message.
  const e2 = tmpDirs();
  const r = await run(['setup', '--own-ai', '--preset', 'ollama', '--base-url', `${P}/v1`, '--profile', 'nomodel', '--json'], e2);
  assert.equal(r.code, 0);
  const c2 = await local.clientFor(ctxFor(e2));
  const conv = await c2.post('/api/conversations', {});
  await assert.rejects(collect(c2.sse('POST', `/api/conversations/${conv.id}/messages`, { content: 'hi' })), /Pick a model for Ollama/);

  const d3 = tmpDirs();
  const cfg = new Config(cleanEnv(d3));
  cfg.setProfile('home', { kind: 'core', core: 'http://127.0.0.1:9' }, { api_key: 'tk_test' });
  const core = await local.clientFor(ctxFor(d3));
  assert.equal(core.local, undefined);
  assert.equal(core.base, 'http://127.0.0.1:9');
});

test('own AI: an abort mid-reply keeps the partial answer and ends the stream', async () => {
  const d = tmpDirs();
  await ownAi(d);
  const client = await local.clientFor(ctxFor(d));
  const conv = await client.post('/api/conversations', {});
  const ac = new AbortController();
  const seen = [];
  await assert.rejects((async () => {
    for await (const ev of client.sse('POST', `/api/conversations/${conv.id}/messages`, { content: 'slow please' }, { signal: ac.signal })) {
      seen.push(ev.event);
      if (ev.event === 'delta') ac.abort();
    }
  })(), (e) => e.name === 'AbortError');
  const full = await client.get(`/api/conversations/${conv.id}`);
  assert.equal(full.messages[1].partial, true);
});

// ---------- teknik code in own-AI mode: the plugin's store adapter and the opencode.json entries ----------

test('plugin store adapter: loads through the plugin, mirrors sessions idempotently, serves memory, recall and /chats', async () => {
  const d = tmpDirs();
  await ownAi(d);
  const lib = await import('../packages/opencode-plugin/lib.js');
  const dir = path.join(d.home, 'local');
  const store = await lib.loadStore(local.storeModulePath(), { mode: 'local', dir });
  const api = lib.clientFromStore(store);

  const conv = await api.call('PUT', '/api/conversations/external/opencode%3Ases_1', { title: 'Fix the build', meta: { folder: '/work/app' } });
  assert.equal(conv.source, 'cli');
  assert.equal(conv.meta.folder, '/work/app');
  const again = await api.call('PUT', '/api/conversations/external/opencode%3Ases_1', { title: 'Fix the build' });
  assert.equal(again.id, conv.id, 'the same session finds the same conversation');
  const batch = [
    { external_id: 'm1', role: 'user', content: 'why does it fail' },
    { external_id: 'm2', role: 'assistant', content: 'a missing import', tool_calls: [{ id: 't1', name: 'read', arguments: '{"path":"a.js"}' }] },
    { external_id: 'm3', role: 'tool', tool_call_id: 't1', name: 'read', content: 'file text', ok: true },
  ];
  assert.equal((await api.call('POST', `/api/conversations/${conv.id}/import`, { messages: batch })).imported, 3);
  await api.call('POST', `/api/conversations/${conv.id}/import`, { messages: batch.slice(0, 2).map((m) => ({ ...m, content: `${m.content}!` })) });
  const got = await api.call('GET', '/api/conversations/external/opencode%3Ases_1?messages=1');
  assert.deepEqual(got.messages.map((m) => [m.external_id, m.content]), [['m1', 'why does it fail!'], ['m2', 'a missing import!']]);
  await assert.rejects(api.call('GET', '/api/conversations/external/opencode%3Ases_none'), (e) => e.status === 404);
  await assert.rejects(api.call('POST', '/api/conversations/nope/import', { messages: batch }), /not found/);
  await assert.rejects(api.call('POST', `/api/conversations/${conv.id}/import`, { messages: [{ role: 'tool', content: 'x' }] }), /tool_call_id/);

  // Continue an app conversation in the terminal (teknik code --continue <id>).
  const client = await local.clientFor(ctxFor(d));
  const chatConv = await client.post('/api/conversations', { title: 'From chat' });
  const linked = await api.call('PUT', '/api/conversations/external/opencode%3Ases_2', { conversation_id: chatConv.id });
  assert.equal(linked.id, chatConv.id);
  await assert.rejects(api.call('PUT', '/api/conversations/external/opencode%3Ases_1', { conversation_id: chatConv.id }), (e) => e.status === 409);

  // Memories, instructions and recall are the same ones teknik chat uses.
  await client.post('/api/memories', { text: 'Prefers tabs over spaces' });
  await client.patch('/api/settings', { instructions: 'Be brief.' });
  assert.equal((await api.call('GET', '/api/settings')).instructions, 'Be brief.');
  assert.deepEqual((await api.call('GET', '/api/memories')).data.map((m) => m.text), ['Prefers tabs over spaces']);
  assert.equal((await api.call('POST', '/api/tools/recall/run', { args: { query: 'tabs' } })).result, '- Prefers tabs over spaces');
  assert.equal((await api.call('POST', '/api/tools/remember/run', { args: { text: 'Uses vim' } })).ok, true);
  assert.equal((await client.get('/api/memories?q=vim')).data.length, 1);
  await assert.rejects(api.call('POST', '/api/tools/web_search/run', { args: {} }), /needs a Teknik Core/);
  const chats = await api.call('GET', '/api/conversations?limit=10&q=missing');
  assert.deepEqual(chats.data.map((c) => c.title), ['Fix the build']);

  // The terminal session shows up in the own-AI history (teknik chats / the store).
  const all = await client.get('/api/conversations');
  assert.deepEqual(all.data.map((c) => c.title).sort(), ['Fix the build', 'From chat']);
});

test('store: several writers at once keep every message (lock + atomic writes)', async () => {
  const d = tmpDirs();
  const s = localStore.openStore(path.join(d.home, 'local'));
  await s.putConversation({ id: 'c1', title: 't', created_at: 'x', updated_at: 'x' });
  await Promise.all(Array.from({ length: 40 }, (_, i) => s.addMessage({ conversation_id: 'c1', role: 'user', content: `m${i}` })));
  // A second process writing at the same time.
  // Two other processes writing to the same conversation while this one does too.
  const code = (tag) => `const s=require(${JSON.stringify(path.join(ROOT, 'packages/local-store'))}).openStore(${JSON.stringify(path.join(d.home, 'local'))});(async()=>{for(let i=0;i<150;i++){await s.addMessage({conversation_id:'c1',role:'assistant',content:'${tag}'+i});await s.addMemory('${tag}'+i);}})()`;
  const kids = ['p', 'q'].map((tag) => spawn(process.execPath, ['-e', code(tag)], { stdio: 'inherit' }));
  for (let i = 0; i < 150; i++) { await s.addMessage({ conversation_id: 'c1', role: 'user', content: `r${i}` }); await s.addMemory(`r${i}`); }
  await Promise.all(kids.map((k) => new Promise((r) => (k.exitCode !== null ? r() : k.on('exit', r)))));
  const msgs = await s.messages('c1');
  assert.equal(msgs.length, 490);
  assert.equal(new Set(msgs.map((m) => m.id)).size, 490, 'message ids are unique');
  assert.equal((await s.memories()).length, 450);
  assert.equal(new Set((await s.memories()).map((m) => m.id)).size, 450);
  // Odd ids (from an import or another device) are kept under a hashed file name, never as a path.
  await s.putConversation({ id: '../../etc/x', title: 'odd' });
  assert.equal((await s.getConversation('../../etc/x')).title, 'odd');
  assert.ok(fs.readdirSync(path.join(d.home, 'local', 'conversations')).every((f) => /^[\w-]+\.json$/.test(f)));
});

test('teknik code (own AI): opencode.json entries read the key from provider.key and point the plugin at the local store', async () => {
  const d = tmpDirs();
  const key = 'sk-test-very-secret';
  const r = await run(['setup', '--own-ai', '--preset', 'openai', '--base-url', `${P}/v1`, '--model', 'gpt-x', '--profile', 'mine', '--key-stdin', '--json'], d, { stdin: Readable.from([key]) });
  assert.equal(r.code, 0, r.err);
  const cfg = new Config(cleanEnv(d));
  const prof = cfg.require();
  const oc = opencodeLocal(prof, { env: cleanEnv(d), pluginSpec: 'teknik-plugin' });
  assert.equal(oc.provider.package, '@opencode/ai/providers/openai-compatible');
  assert.equal(oc.provider.settings.baseURL, `${P}/v1`);
  assert.equal(oc.provider.settings.apiKey, `{file:${path.join(d.config, 'provider.key')}}`);
  assert.equal(oc.model, 'teknik-own/gpt-x');
  assert.doesNotMatch(JSON.stringify(oc), new RegExp(key), 'the key is never in opencode.json');
  assert.equal(fs.readFileSync(oc.keyFile, 'utf8').trim(), key);
  assert.deepEqual({ mode: oc.plugin.options.mode, dir: oc.plugin.options.dir }, { mode: 'local', dir: path.join(d.home, 'local') });
  assert.ok(fs.existsSync(oc.plugin.options.store));
  assert.equal(oc.plugin.package, 'teknik-plugin');
  const lib = await import('../packages/opencode-plugin/lib.js');
  await lib.loadStore(oc.plugin.options.store, oc.plugin.options); // the plugin accepts it
});

// ---------- teknik export / import ----------

test('teknik export / import: plain and encrypted files, readable by the app (same format), into a fresh computer', async () => {
  const d = tmpDirs();
  await ownAi(d);
  const client = await local.clientFor(ctxFor(d));
  await chat(client, 'export me');
  await client.post('/api/memories', { text: 'Lives by the sea' });
  await client.post('/api/projects', { name: 'Garden', instructions: 'Plants only.' });
  await client.patch('/api/settings', { instructions: 'Short.' });

  fs.mkdirSync(d.root, { recursive: true });
  const plain = path.join(d.root, 'all.json');
  const e1 = await run(['export', '--out', plain, '--json'], d);
  assert.equal(e1.code, 0, e1.out);
  assert.deepEqual([e1.json.conversations, e1.json.memories, e1.json.projects], [1, 1, 1]);
  const data = readJ(plain);
  assert.equal(data.format, 'teknik-local-export');
  assert.equal(data.settings.instructions, 'Short.');
  assert.equal((await run(['export', '--out', plain, '--json'], d)).code, 2, 'an existing file is not replaced without --force');

  const enc = path.join(d.root, 'all.tkbackup');
  const pass = { TEKNIK_BACKUP_PASSPHRASE: 'correct horse battery' };
  assert.equal((await run(['export', '--encrypt', '--out', enc, '--json'], d, { env: pass })).code, 0);
  const bytes = fs.readFileSync(enc);
  assert.equal(bytes.slice(0, 4).toString(), 'TKP1');
  assert.doesNotMatch(bytes.toString('latin1'), /export me/);
  assert.equal((await run(['export', '--encrypt', '--out', path.join(d.root, 'x'), '--json'], d, { env: { TEKNIK_BACKUP_PASSPHRASE: 'short' } })).code, 2);

  const other = tmpDirs();
  await ownAi(other);
  const bad = await run(['import', enc, '--json'], other, { env: { TEKNIK_BACKUP_PASSPHRASE: 'wrong one here' } });
  assert.equal(bad.code, 1); assert.equal(bad.json.error.type, 'wrong_passphrase');
  const ok = await run(['import', enc, '--json'], other, { env: pass });
  assert.equal(ok.code, 0, ok.out);
  assert.deepEqual([ok.json.conversations, ok.json.memories], [1, 1]);
  const c2 = await local.clientFor(ctxFor(other));
  const list = await c2.get('/api/conversations');
  assert.equal(list.data[0].title, 'export me');
  assert.equal((await c2.get(`/api/conversations/${list.data[0].id}`)).messages.length, 2);
  assert.equal((await c2.get('/api/settings')).instructions, 'Short.');
  assert.equal((await c2.get('/api/projects')).data[0].name, 'Garden');
  // Importing the same file again adds no duplicate memories.
  assert.equal((await run(['import', plain, '--json'], other)).json.memories, 0);
  assert.equal((await run(['import', path.join(d.root, 'missing.json'), '--json'], other)).code, 2);
  fs.writeFileSync(path.join(d.root, 'junk.json'), '{"format":"other"}');
  assert.match((await run(['import', path.join(d.root, 'junk.json'), '--json'], other)).json.error.message, /not a Teknik export/);
});

// ---------- teknik sync core: push own-AI history into a Core later ----------

function fakeCore() {
  const s = { convs: new Map(), msgs: new Map(), memories: [], settings: { instructions: '' }, calls: [] };
  const server = http.createServer(async (req, res) => {
    let raw = ''; for await (const c of req) raw += c;
    const body = raw ? JSON.parse(raw) : null;
    s.calls.push([req.method, req.url, req.headers.authorization]);
    const send = (st, j) => { res.writeHead(st, { 'content-type': 'application/json' }); res.end(JSON.stringify(j)); };
    if (req.headers.authorization !== 'Bearer tk_core') return send(401, { error: { message: 'bad key', type: 'unauthorized' } });
    const u = new URL(req.url, 'http://x');
    let m;
    if ((m = u.pathname.match(/^\/api\/conversations\/external\/(.+)$/)) && req.method === 'PUT') {
      const ext = decodeURIComponent(m[1]);
      if (!s.convs.has(ext)) s.convs.set(ext, { id: crypto.randomUUID(), external_id: ext, title: body.title, model: body.model, source: 'cli' });
      return send(200, s.convs.get(ext));
    }
    if ((m = u.pathname.match(/^\/api\/conversations\/([^/]+)\/import$/)) && req.method === 'POST') {
      const list = s.msgs.get(m[1]) || []; s.msgs.set(m[1], list);
      for (const msg of body.messages) { const i = list.findIndex((x) => x.external_id === msg.external_id); if (i >= 0) list[i] = msg; else list.push(msg); }
      return send(200, { imported: body.messages.length });
    }
    if (u.pathname === '/api/memories' && req.method === 'GET') return send(200, { data: s.memories });
    if (u.pathname === '/api/memories' && req.method === 'POST') { s.memories.push({ id: s.memories.length + 1, text: body.text }); return send(201, s.memories[s.memories.length - 1]); }
    if (u.pathname === '/api/settings' && req.method === 'GET') return send(200, s.settings);
    if (u.pathname === '/api/settings' && req.method === 'PATCH') { Object.assign(s.settings, body); return send(200, s.settings); }
    send(404, { error: { message: 'nope' } });
  });
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({ s, url: `http://127.0.0.1:${server.address().port}`, close: () => server.close() })));
}

test('teknik sync core: pushes own-AI chats, memories and instructions into a Core; pushing again only sends changes', async (t) => {
  const core = await fakeCore();
  t.after(() => core.close());
  const d = tmpDirs();
  await ownAi(d);
  const client = await local.clientFor(ctxFor(d));
  const { conv } = await chat(client, 'please remember my colour');
  await chat(client, 'second chat');
  await client.patch('/api/settings', { instructions: 'Local rules.' });
  core.s.memories.push({ id: 1, text: 'already there' });
  await client.post('/api/memories', { text: 'already there' });

  // No Core profile yet: exit 3 with what to do.
  const none = await run(['sync', 'core', '--json'], d);
  assert.equal(none.code, 3); assert.match(none.json.error.message, /teknik login --core/);

  new Config(cleanEnv(d)).setProfile('home', { kind: 'core', core: core.url }, { api_key: 'tk_core' }, { current: false });
  const r = await run(['sync', 'core', '--json'], d);
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(r.json.profile, 'home');
  assert.deepEqual([r.json.conversations, r.json.memories, r.json.instructions], [2, 1, true]);
  const pushed = core.s.convs.get(`teknik-local:${conv.id}`);
  assert.ok(pushed, 'external id teknik-local:<id>');
  assert.equal(pushed.model, 'mock-llama');
  const msgs = core.s.msgs.get(pushed.id);
  assert.deepEqual(msgs.map((m) => m.role), ['user', 'assistant', 'tool', 'assistant']);
  assert.ok(msgs.every((m) => /^teknik-local:\d+$/.test(m.external_id)));
  assert.equal(msgs[1].tool_calls[0].name, 'remember');
  assert.deepEqual(core.s.memories.map((m) => m.text).sort(), ['The user likes teal.', 'already there']);
  assert.equal(core.s.settings.instructions, 'Local rules.');
  assert.ok(core.s.calls.every((c) => c[2] === 'Bearer tk_core'));

  const before = core.s.calls.length;
  const again = await run(['sync', 'core', '--to', 'home', '--json'], d);
  assert.deepEqual([again.json.conversations, again.json.skipped, again.json.memories, again.json.instructions], [0, 2, 0, false]);
  assert.equal(core.s.calls.slice(before).filter((c) => c[1].includes('/import')).length, 0);
  await chat(client, 'one more', conv.id);
  const third = await run(['sync', 'core', '--json'], d);
  assert.equal(third.json.conversations, 1);
  assert.equal(core.s.msgs.get(pushed.id).length, 6, 'only new messages are added; the earlier ones are updated in place');
  assert.match((await run(['sync', 'status'], d)).out, new RegExp(`Pushed to ${core.url}: 2 conversation`));
  const bad = await run(['sync', 'core', '--to', 'mine', '--json'], d);
  assert.equal(bad.code, 2);
});

// ---------- teknik sync with a Teknik Cloud server and a WebDAV folder ----------

function fakeCloud() {
  const s = { seq: 0, items: new Map(), keyCheck: null, salt: Buffer.from(crypto.randomBytes(16)).toString('base64'), tokens: new Set() };
  const account = () => ({ username: 'ada', created_at: 'x', kdf: { alg: 'pbkdf2-sha256', iterations: 600000, salt: s.salt }, key_check: s.keyCheck, usage: { used: 0, quota: 1e8, items: s.items.size, backups: 0 } });
  const server = http.createServer(async (req, res) => {
    let raw = ''; for await (const c of req) raw += c;
    const body = raw ? JSON.parse(raw) : {};
    const send = (st, j) => { res.writeHead(st, { 'content-type': 'application/json' }); res.end(JSON.stringify(j)); };
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/v1/login') {
      if (body.username !== 'ada' || body.password !== 'pw-ada-123') return send(401, { error: { message: 'wrong', type: 'unauthorized' } });
      const token = `tc_${crypto.randomBytes(8).toString('hex')}`; s.tokens.add(token);
      return send(200, { token, session_id: 1, account: account() });
    }
    const tok = String(req.headers.authorization || '').replace(/^Bearer /, '');
    if (!s.tokens.has(tok)) return send(401, { error: { message: 'signed out', type: 'unauthorized' } });
    if (u.pathname === '/v1/logout') { s.tokens.delete(tok); return send(200, { ok: true }); }
    if (u.pathname === '/v1/account' && req.method === 'GET') return send(200, account());
    if (u.pathname === '/v1/account/key-check') { s.keyCheck = body.key_check; return send(200, { ok: true }); }
    if (u.pathname === '/v1/changes') {
      const since = Number(u.searchParams.get('since') || 0);
      const items = [...s.items.values()].filter((i) => i.seq > since).sort((a, b) => a.seq - b.seq);
      return send(200, { items, cursor: items.length ? items[items.length - 1].seq : since, more: false });
    }
    if (u.pathname === '/v1/items' && req.method === 'PUT') {
      const results = []; const conflicts = [];
      for (const it of body.items) {
        const k = `${it.collection}/${it.id}`; const cur = s.items.get(k);
        if ((cur ? cur.rev : 0) !== it.base_rev) { conflicts.push({ collection: it.collection, id: it.id, current: cur || null }); continue; }
        const next = { collection: it.collection, id: it.id, rev: (cur ? cur.rev : 0) + 1, seq: ++s.seq, deleted: !!it.deleted, ciphertext: it.ciphertext, updated_at: new Date().toISOString() };
        s.items.set(k, next); results.push({ collection: it.collection, id: it.id, rev: next.rev, seq: next.seq });
      }
      return send(conflicts.length ? 409 : 200, { results, conflicts });
    }
    send(404, { error: { message: 'nope' } });
  });
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({ s, url: `http://127.0.0.1:${server.address().port}`, close: () => { server.closeAllConnections && server.closeAllConnections(); server.close(); } })));
}

test('teknik sync with Teknik Cloud: link, push, a second computer pulls, the app\'s provider list is kept as it came', async (t) => {
  const cloud = await fakeCloud();
  t.after(() => cloud.close());
  const secrets = { TEKNIK_CLOUD_PASSWORD: 'pw-ada-123', TEKNIK_SYNC_PASSPHRASE: 'a long sync passphrase' };
  const a = tmpDirs();
  await ownAi(a);
  const ca = await local.clientFor(ctxFor(a));
  await chat(ca, 'from computer a');
  await ca.post('/api/memories', { text: 'Owns a cat' });
  // The app on another device synced its provider list; this computer keeps it untouched.
  localStore.openStore(path.join(a.home, 'local')).updateSettingsFile((f) => { f.providers_item = { activeProvider: 'p1', providers: [{ id: 'p1', name: 'Browser AI' }] }; });

  const noLink = await run(['sync', 'now', '--json'], a);
  assert.equal(noLink.code, 3);
  const wrong = await run(['sync', 'link', '--cloud', cloud.url, '--username', 'ada', '--json'], a, { env: { ...secrets, TEKNIK_CLOUD_PASSWORD: 'nope' } });
  assert.equal(wrong.code, 1);
  const l = await run(['sync', 'link', '--cloud', cloud.url, '--username', 'ada', '--json'], a, { env: secrets });
  assert.equal(l.code, 0, l.out + l.err);
  const credsA = readJ(path.join(a.config, 'credentials.json'));
  assert.ok(credsA.sync.cloud.token && credsA.sync.cloud.key);
  assert.doesNotMatch(JSON.stringify(credsA), /a long sync passphrase|pw-ada-123/, 'neither the password nor the passphrase is stored');
  assert.doesNotMatch(fs.readFileSync(path.join(a.config, 'cli.json'), 'utf8'), /tc_/, 'the token is only in credentials.json');

  const s1 = await run(['sync', '--json'], a);
  assert.equal(s1.code, 0, s1.out);
  assert.equal(s1.json.cloud.pushed, 4, 'conversation, memory, settings/app, settings/providers');
  for (const it of cloud.s.items.values()) assert.doesNotMatch(Buffer.from(it.ciphertext, 'base64').toString('latin1'), /computer a|Owns a cat/, 'end-to-end encrypted');
  assert.equal((await run(['sync', '--json'], a)).json.cloud.pushed, 0, 'nothing changed, nothing sent');

  const b = tmpDirs();
  await ownAi(b);
  assert.equal((await run(['sync', 'link', '--cloud', cloud.url, '--username', 'ada', '--json'], b, { env: { ...secrets, TEKNIK_SYNC_PASSPHRASE: 'not the same passphrase' } })).code, 1);
  assert.equal((await run(['sync', 'link', '--cloud', cloud.url, '--username', 'ada', '--json'], b, { env: secrets })).code, 0);
  const s2 = await run(['sync', '--json'], b);
  assert.equal(s2.json.cloud.pulled, 4);
  const cb = await local.clientFor(ctxFor(b));
  const convs = (await cb.get('/api/conversations')).data;
  assert.equal(convs[0].title, 'from computer a');
  assert.equal((await cb.get(`/api/conversations/${convs[0].id}`)).messages.length, 2);
  assert.deepEqual((await cb.get('/api/memories')).data.map((m) => m.text), ['Owns a cat']);
  assert.equal(localStore.openStore(path.join(b.home, 'local')).readSettingsFile().providers_item.providers[0].name, 'Browser AI');
  const s3 = await run(['sync', '--json'], b);
  assert.deepEqual([s3.json.cloud.pushed, s3.json.cloud.deleted_there], [0, 0], 'pulling never sends deletes back');

  // A reply on b reaches a.
  await chat(cb, 'reply from b', convs[0].id);
  assert.equal((await run(['sync', '--json'], b)).json.cloud.pushed, 1);
  assert.equal((await run(['sync', '--json'], a)).json.cloud.pulled, 1);
  assert.equal((await ca.get(`/api/conversations/${convs[0].id}`)).messages.length, 4);

  const st = await run(['sync', 'status', '--json'], a);
  assert.equal(st.json.cloud.url, cloud.url); assert.ok(st.json.cloud.last_sync_at);
  const un = await run(['sync', 'unlink', 'cloud', '--json'], a);
  assert.deepEqual(un.json.unlinked, { cloud: true });
  assert.equal(readJ(path.join(a.config, 'credentials.json')).sync.cloud, undefined);
  assert.equal(cloud.s.tokens.size, 1, 'unlink signed this computer out');
});

function fakeWebDav() {
  const files = new Map(); let folder = false;
  const server = http.createServer(async (req, res) => {
    const parts = []; for await (const c of req) parts.push(c);
    const u = new URL(req.url, 'http://x');
    if (req.headers.authorization !== `Basic ${Buffer.from('me:dav-pw').toString('base64')}`) { res.writeHead(401); return res.end(); }
    const name = decodeURIComponent(u.pathname.replace(/^\/dav\/?/, ''));
    if (req.method === 'PROPFIND') {
      if (!folder) { res.writeHead(404); return res.end(); }
      const list = req.headers.depth === '1' ? [...files.keys()] : [];
      const xml = `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:"><d:response><d:href>/dav/</d:href></d:response>${list.map((f) => `<d:response><d:href>/dav/${encodeURIComponent(f)}</d:href><d:propstat><d:prop><d:getcontentlength>${files.get(f).length}</d:getcontentlength></d:prop></d:propstat></d:response>`).join('')}</d:multistatus>`;
      res.writeHead(207, { 'content-type': 'application/xml' }); return res.end(xml);
    }
    if (req.method === 'MKCOL') { folder = true; res.writeHead(201); return res.end(); }
    if (req.method === 'PUT') { files.set(name, Buffer.concat(parts)); res.writeHead(201); return res.end(); }
    if (req.method === 'GET') { if (!files.has(name)) { res.writeHead(404); return res.end(); } res.writeHead(200); return res.end(files.get(name)); }
    if (req.method === 'DELETE') { files.delete(name); res.writeHead(204); return res.end(); }
    res.writeHead(405); res.end();
  });
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({ files, url: `http://127.0.0.1:${server.address().port}/dav/`, close: () => server.close() })));
}

test('teknik sync with a WebDAV folder: encrypted backups, list and restore on another computer', async (t) => {
  const dav = await fakeWebDav();
  t.after(() => dav.close());
  const env = { TEKNIK_CLOUD_PASSWORD: 'dav-pw', TEKNIK_SYNC_PASSPHRASE: 'folder passphrase' };
  const a = tmpDirs();
  await ownAi(a);
  await chat(await local.clientFor(ctxFor(a)), 'back me up');
  assert.equal((await run(['sync', 'link', '--webdav', dav.url, '--username', 'me', '--json'], a, { env: { ...env, TEKNIK_SYNC_PASSPHRASE: 'short' } })).code, 2);
  const l = await run(['sync', 'link', '--webdav', dav.url, '--username', 'me', '--json'], a, { env });
  assert.equal(l.code, 0, l.out + l.err);
  assert.ok(dav.files.has('teknik-key.json'));
  const s = await run(['sync', '--json'], a);
  assert.equal(s.code, 0, s.out);
  const backup = [...dav.files.keys()].find((f) => f.endsWith('.tkc'));
  assert.match(backup, /^teknik-app-/);
  assert.doesNotMatch(dav.files.get(backup).toString('latin1'), /back me up/);

  const b = tmpDirs();
  await ownAi(b);
  assert.equal((await run(['sync', 'link', '--webdav', dav.url, '--username', 'me', '--json'], b, { env: { ...env, TEKNIK_SYNC_PASSPHRASE: 'another passphrase' } })).code, 1);
  assert.equal((await run(['sync', 'link', '--webdav', dav.url, '--username', 'me', '--json'], b, { env })).code, 0);
  const list = await run(['sync', 'backups', '--json'], b);
  assert.deepEqual(list.json.data.map((x) => x.id), [backup]);
  const r = await run(['sync', 'restore', backup, '--json'], b);
  assert.equal(r.code, 0, r.out);
  assert.equal(r.json.conversations, 1);
  const cb = await local.clientFor(ctxFor(b));
  assert.equal((await cb.get('/api/conversations')).data[0].title, 'back me up');
  assert.equal((await run(['sync', 'frob', '--json'], b)).code, 2);
});
