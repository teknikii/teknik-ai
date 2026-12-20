'use strict';
// packages/local-core is the one own-AI backend for the app (browser) and the `teknik` command (Node). This keeps
// them from drifting: the app's copy is byte-identical, backend-local.js only wires storage into it, the service
// worker caches it, and the same script gives the same answers over a store with the browser's semantics
// (app/js/local/store.js: IndexedDB, autoIncrement ids) and over the file store (packages/local-store).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f));

test('the app copy is identical to packages/local-core (run bin/sync-providers.sh)', () => {
  assert.ok(read('packages/local-core/index.js').equals(read('app/js/local-core/index.js')), 'app/js/local-core/index.js drifted: run bin/sync-providers.sh');
  assert.match(read('bin/sync-providers.sh').toString(), /cp packages\/local-core\/index\.js app\/js\/local-core\/index\.js/);
});

test('backend-local.js uses the shared core and keeps no copy of its logic; the service worker caches it', () => {
  const src = read('app/js/backend-local.js').toString();
  assert.match(src, /from '\.\/local-core\/index\.js'/);
  assert.match(src, /createLocalBackend\(/);
  for (const own of ['MAX_ROUNDS', 'function historyFor', 'function buildSystem', 'function titleFrom', 'teknik-local-export', 'function projectContext']) {
    assert.ok(!src.includes(own), `backend-local.js has its own ${own}; it belongs in packages/local-core`);
  }
  assert.match(read('app/sw.js').toString(), /'\/js\/local-core\/index\.js'/);
  // local-core has no imports, so it loads in a browser and in Node alike.
  assert.doesNotMatch(read('packages/local-core/index.js').toString(), /^\s*import\s/m);
});

// The browser store's behaviour (app/js/local/store.js) without IndexedDB: one autoIncrement for messages and memories.
function browserLikeStore() {
  const convs = new Map(); const msgs = new Map(); const mems = new Map(); const projects = new Map();
  let mid = 0; let memid = 0;
  const c = (v) => (v === undefined ? v : structuredClone(v));
  return {
    async listConversations() { return [...convs.values()].map(c); },
    async getConversation(id) { return c(convs.get(id)); },
    async putConversation(x) { convs.set(x.id, c(x)); return x; },
    async deleteConversation(id) { convs.delete(id); for (const [k, m] of msgs) if (m.conversation_id === id) msgs.delete(k); },
    async messages(id) { return [...msgs.values()].filter((m) => m.conversation_id === id).map(c).sort((a, b) => a.id - b.id); },
    async addMessage(m) { const id = ++mid; msgs.set(id, { ...c(m), id }); return { ...m, id }; },
    async putMessage(m) { msgs.set(m.id, c(m)); return m; },
    async allMessages() { return [...msgs.values()].map(c); },
    async memories() { return [...mems.values()].map(c); },
    async addMemory(text) { const m = { text, created_at: new Date().toISOString() }; const id = ++memid; mems.set(id, { ...m, id }); return { ...m, id }; },
    async deleteMemory(id) { mems.delete(id); },
    async listProjects() { return [...projects.values()].map(c); },
    async getProject(id) { return c(projects.get(id)); },
    async putProject(p) { projects.set(p.id, c(p)); return p; },
    async deleteProject(id) { projects.delete(id); },
  };
}

function memConfig() {
  let cfg = { providers: [{ id: 'p1', name: 'Mock', kind: 'openai', baseUrl: 'http://mock', model: 'm1', models: [] }], activeProvider: 'p1', settings: { instructions: '', default_model: null, tools: true } };
  return { load: () => structuredClone(cfg), update(fn) { const x = structuredClone(cfg); fn(x); cfg = x; return x; } };
}

// A scripted provider: calls remember on "remember", otherwise echoes.
async function* streamChat(provider, { messages, tools }) {
  const last = messages[messages.length - 1];
  if (last.role === 'tool') { yield { type: 'text', text: `ok: ${last.content}` }; yield { type: 'done' }; return; }
  const t = typeof last.content === 'string' ? last.content : '';
  if (/remember/.test(t) && tools.length) { yield { type: 'tool_call', id: 'c1', name: 'remember', arguments: { text: 'likes tea' } }; yield { type: 'done' }; return; }
  yield { type: 'reasoning', text: 'thinking' };
  yield { type: 'text', text: `echo ${t}` };
  yield { type: 'usage', usage: { total_tokens: 3 } };
  yield { type: 'done' };
}

async function script(core) {
  const out = [];
  const strip = (v) => JSON.parse(JSON.stringify(v, (k, x) => (/^(id|project_id|created_at|updated_at|exported_at|conversation_id|user_message_id|message_id)$/.test(k) ? undefined : x)));
  const conv = await core.request('POST', '/api/conversations', {});
  const ev = [];
  await core.streamMessage(conv.id, { content: 'hello' }, { onEvent: (e, d) => ev.push([e, d]) });
  await core.streamMessage(conv.id, { content: 'please remember' }, { onEvent: (e, d) => ev.push([e, d]) });
  out.push(strip(ev));
  out.push(strip(await core.request('GET', `/api/conversations/${conv.id}`)));
  const pr = await core.request('POST', '/api/projects', { name: 'P', instructions: 'Only plants.' });
  await core.request('PATCH', `/api/conversations/${conv.id}`, { project_id: pr.id, title: 'Renamed' });
  out.push(strip(await core.request('GET', `/api/projects/${pr.id}`)));
  out.push(strip(await core.request('GET', '/api/conversations?q=echo')));
  out.push(strip(await core.request('GET', '/api/memories?q=tea')));
  await core.request('PATCH', '/api/settings', { instructions: 'Be kind.' });
  out.push(strip(await core.buildSystem(await core.request('GET', `/api/conversations/${conv.id}`))).replace(/Today is .*/, ''));
  const exp = await core.exportAll();
  out.push(strip(exp));
  await core.request('DELETE', `/api/conversations/${conv.id}`);
  out.push(strip(await core.importAll(exp)));
  out.push(strip(await core.request('GET', '/api/conversations')));
  await assert.rejects(core.request('GET', '/api/crew'), (e) => e.type === 'not_available_locally');
  return out;
}

test('the same script answers the same over the browser-like store and the file store', async () => {
  const core = await import('../packages/local-core/index.js');
  const { openStore, titleOf } = require('../packages/local-store');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-local-core-'));
  try {
    const mk = (store) => core.createLocalBackend({ store, config: memConfig(), streamChat, listModels: async () => ['m1'] });
    const a = await script(mk(browserLikeStore()));
    const b = await script(mk(openStore(dir)));
    assert.deepEqual(b, a);
    assert.match(JSON.stringify(a[1]), /likes tea/);
    for (const s of ['', '  hi  there ', 'x'.repeat(80), [{ type: 'text', text: 'from parts' }, { type: 'image_url' }]]) assert.equal(titleOf(s), core.titleFrom(s));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
