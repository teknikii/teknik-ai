'use strict';
// The Code view's AI joins Teknik (one-app plan WP-D4, contracts sections 25 and 27):
// - own AI uses the chat app's providers (teknik.local.v1) and writes conversations into the chat app's store with
//   source 'editor' and meta.folder;
// - Teknik Core mode signs in by device link (no key in localStorage) and mirrors conversations as
//   editor:<uuid> with message ids ed:<uuid>:<n>, so they show in the chat list with the Code badge.
// The Code view modules are bundled with esbuild (Node reads desktop/code as CommonJS) and run against a real Core
// on PGlite in memory. Skips if desktop/node_modules/esbuild is missing.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { pathToFileURL } = require('url');

process.env.TEKNIK_DB = 'pglite'; process.env.TEKNIK_PGLITE_DIR = 'memory://'; process.env.NODE_ENV = 'test';
process.env.TEKNIK_FILES_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-files-codeai-'));
process.env.TEKNIK_SECRET_KEY = crypto.randomBytes(32).toString('base64');
process.env.TEKNIK_ENV_FILE = path.join(os.tmpdir(), `teknik-codeai-no-env-${process.pid}`); // never read this machine's .env
delete process.env.TEKNIK_PUBLIC_URL;

const ROOT = path.join(__dirname, '..');
const SRC = path.join(ROOT, 'desktop', 'code', 'src');
const ESBUILD = path.join(ROOT, 'desktop', 'node_modules', 'esbuild');
const skip = !fs.existsSync(ESBUILD) && 'desktop/node_modules/esbuild is missing';

if (!globalThis.crypto) globalThis.crypto = crypto.webcrypto; // Node 18: browsers have it
// A browser-like localStorage for the shared own-AI settings.
const mem = new Map();
globalThis.localStorage = { getItem: (k) => (mem.has(k) ? mem.get(k) : null), setItem: (k, v) => mem.set(k, String(v)), removeItem: (k) => mem.delete(k), clear: () => mem.clear() };

let M; let out;
let core; let base; let cookie; let fullKey;
let db; let auth;

async function call(method, p, body, { key, session } = {}) {
  const h = { 'content-type': 'application/json' };
  if (key) h.authorization = `Bearer ${key}`;
  if (session) { h.cookie = `tk_session=${session}`; h['x-teknik-app'] = '1'; }
  const r = await fetch(base + p, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: r.status, json };
}

// In-memory stand-in with the same interface as app/js/local/store.js.
function fakeStore() {
  const convs = new Map(); const msgs = []; let next = 1;
  return {
    convs, msgs,
    getConversation: async (id) => (convs.has(id) ? structuredClone(convs.get(id)) : undefined),
    putConversation: async (c) => { convs.set(c.id, structuredClone(c)); return c; },
    addMessage: async (m) => { const row = { ...structuredClone(m), id: next++ }; msgs.push(row); return row; },
    messages: async (id) => msgs.filter((m) => m.conversation_id === id),
  };
}

const FOLDER = '/home/me/site';
const projectTurn = [
  { role: 'user', content: 'rename slugify to toSlug' },
  { role: 'assistant', content: '', tool_calls: [{ id: 'call_1', name: 'read_file', arguments: { path: 'src/util.js' } }] },
  { role: 'tool', tool_call_id: 'call_1', content: 'export function slugify(s) {}', ok: true },
  { role: 'assistant', content: 'Proposed the rename.' },
];

test.before(async () => {
  if (skip) return;
  const esbuild = require(ESBUILD);
  out = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-codeai-bundle-'));
  await esbuild.build({
    entryPoints: { history: path.join(SRC, 'history.js'), link: path.join(SRC, 'core-link.js'), config: path.join(SRC, 'ai-config.js') },
    bundle: true, format: 'esm', platform: 'neutral', outdir: out, outExtension: { '.js': '.mjs' }, splitting: true, logLevel: 'error',
  });
  M = {
    history: await import(pathToFileURL(path.join(out, 'history.mjs')).href),
    link: await import(pathToFileURL(path.join(out, 'link.mjs')).href),
    config: await import(pathToFileURL(path.join(out, 'config.mjs')).href),
  };
  db = require('../core/db');
  auth = require('../core/auth');
  const { createServer } = require('../core/server');
  await db.migrate();
  fullKey = await auth.createApiKey('owner', 'full');
  const uid = (await db.query("SELECT id FROM users WHERE name = 'owner'")).rows[0].id;
  cookie = (await auth.createSession(uid, 'test-browser')).secret;
  core = createServer();
  await new Promise((r) => core.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${core.address().port}`;
});
test.after(async () => {
  if (skip) return;
  core.closeAllConnections?.(); core.close();
  await auth.stopRevokeListener().catch(() => {});
  await db.pool.end();
  fs.rmSync(out, { recursive: true, force: true });
});

test('message ids follow contracts section 27: ed:<uuid>:<n> and ed:<uuid>:<n>:<call id>', { skip }, () => {
  const id = M.history.newConversationId();
  assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  const rows = M.history.toRows(id, projectTurn);
  assert.deepEqual(rows.map((r) => r.external_id), [`ed:${id}:1`, `ed:${id}:2`, `ed:${id}:2:call_1`, `ed:${id}:4`]);
  assert.equal(rows[2].name, 'read_file', 'tool results get the tool name from the call');
  assert.deepEqual(rows[1].tool_calls, [{ id: 'call_1', name: 'read_file', arguments: { path: 'src/util.js' } }]);
  assert.equal(rows[3].tool_calls, null);
  assert.equal(M.history.folderMeta('/home/me/site'), '/home/me/site');
  assert.equal(M.history.folderMeta('C:\\Users\\me\\site'), 'C:\\Users\\me\\site');
  for (const bad of ['', 'relative', '/a\nb', null, '/' + 'x'.repeat(1024)]) assert.equal(M.history.folderMeta(bad), null);
  assert.equal(M.history.titleFrom('  fix   the parser  '), 'fix the parser');
});

test('own AI: the chat app providers are used; an older Code view provider moves into them', { skip }, () => {
  const { migrateLegacy, resolveOwn, loadShared, saveShared } = M.config;
  localStorage.clear();
  // nothing set up anywhere
  assert.equal(resolveOwn({ mode: 'own' }, loadShared()), null);
  // the chat app has a provider and a default model: the Code view uses it without its own setup
  const cfg = loadShared();
  cfg.providers.push({ id: 'p1', name: 'Home server', kind: 'openai', baseUrl: 'http://box.lan:8080/v1/', apiKey: 'k1', model: 'qwen', models: ['qwen', 'coder'] });
  cfg.activeProvider = 'p1'; cfg.settings.default_model = 'p1::coder';
  saveShared(cfg);
  const r = resolveOwn({ mode: 'own' }, loadShared());
  assert.equal(r.providerId, 'p1'); assert.equal(r.model, 'coder'); assert.equal(r.modelRef, 'p1::coder');
  assert.deepEqual(r.provider, { kind: 'openai', baseUrl: 'http://box.lan:8080/v1', apiKey: 'k1', name: 'Home server', thinking: false });
  assert.equal(r.label, 'Home server, coder');
  // a pick in Code settings wins
  assert.equal(resolveOwn({ providerId: 'p1', model: 'qwen' }, loadShared()).modelRef, 'p1::qwen');
  // a provider the user deleted in chat falls back to chat's default
  assert.equal(resolveOwn({ providerId: 'gone', model: 'x' }, loadShared()).modelRef, 'p1::coder');

  // migration: an identical provider is reused, a new one is added once and becomes usable in chat too
  const same = { mode: 'own', preset: 'custom', kind: 'openai', baseUrl: 'http://box.lan:8080/v1', apiKey: 'k1', model: 'qwen' };
  const c2 = loadShared();
  assert.equal(migrateLegacy(same, c2), true);
  assert.equal(c2.providers.length, 1); assert.equal(same.providerId, 'p1'); assert.equal(same.model, 'qwen');
  assert.ok(!('baseUrl' in same) && !('apiKey' in same), 'no provider details stay in the Code view settings');
  const other = { mode: 'own', preset: 'anthropic', kind: 'anthropic', baseUrl: 'https://api.anthropic.com/v1', apiKey: 'sk-ant', model: 'claude-x' };
  assert.equal(migrateLegacy(other, c2), true);
  assert.equal(c2.providers.length, 2);
  const added = c2.providers[1];
  assert.equal(added.name, 'Anthropic'); assert.equal(added.kind, 'anthropic'); assert.equal(added.apiKey, 'sk-ant'); assert.equal(other.providerId, added.id);
  assert.equal(migrateLegacy({ mode: 'own' }, c2), false, 'nothing to move');
});

test('own AI history: written to the chat store as source editor with meta.folder, incrementally', { skip }, async () => {
  const store = fakeStore();
  let folder = FOLDER;
  const h = new M.history.CodeHistory({ store, folder: () => folder, target: () => ({ mode: 'own', modelRef: 'p1::coder' }), now: () => '2026-12-20T10:00:00.000Z' });
  const msgs = [projectTurn[0], projectTurn[1]];
  assert.deepEqual(await h.sync(msgs), { mode: 'own', id: h.id });
  msgs.push(projectTurn[2], projectTurn[3]);
  await h.sync(msgs);
  await h.sync(msgs); // nothing new: nothing written
  const conv = store.convs.get(h.id);
  assert.equal(conv.source, 'editor'); assert.deepEqual(conv.meta, { folder: FOLDER }); assert.equal(conv.model, 'p1::coder');
  assert.equal(conv.title, 'rename slugify to toSlug'); assert.equal(conv.mode, 'chat'); assert.equal(conv.project_id, null);
  const saved = await store.messages(h.id);
  assert.deepEqual(saved.map((m) => m.role), ['user', 'assistant', 'tool', 'assistant']);
  assert.equal(saved[1].tool_calls[0].name, 'read_file'); assert.equal(saved[2].tool_call_id, 'call_1'); assert.equal(saved[2].name, 'read_file');
  assert.equal(saved[3].model, 'coder'); assert.equal(saved[3].partial, false);
  // a new conversation gets a new id
  const first = h.id; h.reset(); folder = null;
  await h.sync([{ role: 'user', content: 'hi' }]);
  assert.notEqual(h.id, first); assert.deepEqual(store.convs.get(h.id).meta, {}, 'no folder open: no meta.folder');
  // no AI set up: nothing is written
  const none = new M.history.CodeHistory({ store: fakeStore(), folder: () => FOLDER, target: () => null });
  assert.equal(await none.sync(projectTurn), null);
  // the default store is the chat app's own store module
  assert.match(fs.readFileSync(path.join(SRC, 'history.js'), 'utf8'), /from '\.\.\/\.\.\/\.\.\/app\/js\/local\/store\.js'/);
});

test('Core mode: sign in by device link, no key in localStorage, conversation in the chat list as Code', { skip }, async () => {
  const { link, history } = M;
  link._reset(); localStorage.clear();
  // the device link: the owner approves while the Code view waits
  let codes = null; let approved = false; let waits = 0;
  const creds = await link.signIn({
    adapter: null, core: `${base}/`, host: 'laptop',
    onCode: (st) => { codes = st; },
    sleep: async () => {
      waits++;
      if (!approved) {
        const pending = await call('GET', `/api/device/pending?user_code=${codes.user_code}`, undefined, { session: cookie });
        const item = pending.json.data[0];
        assert.equal(item.client, 'code'); assert.equal(item.name, 'Teknik Code view (laptop)'); assert.equal(item.host, 'laptop');
        assert.deepEqual(item.scopes, ['chat', 'conversations', 'files', 'tools']);
        assert.equal((await call('POST', `/api/device/${item.id}/approve`, {}, { session: cookie })).status, 200);
        approved = true;
      }
      await db.query("UPDATE device_links SET last_poll_at = now() - interval '10 seconds'");
    },
  });
  assert.ok(waits >= 1);
  assert.equal(creds.core, base); assert.match(creds.api_key, /^tk_/); assert.equal(creds.user, 'owner');
  assert.equal(link.session.keyFor(base), creds.api_key);
  assert.equal(link.session.keyFor('https://other.example'), null, 'the key only goes to the Core it came from');
  for (const v of mem.values()) assert.doesNotMatch(v, /tk_/, 'no key in localStorage');

  // features for version skew
  const f = await link.coreFeatures({ core: base, key: creds.api_key });
  assert.equal(typeof f, 'object'); assert.ok('web_search' in f);
  link._reset(); await link.saveCredentials(null, creds);
  assert.equal(await link.coreFeatures({ core: base, key: 'tk_wrong' }), null, 'a Core that will not answer means no Core tools, not an error');

  // history mirrors into the Core like a terminal session
  const h = new history.CodeHistory({ folder: () => FOLDER, target: () => ({ mode: 'core', core: base, key: creds.api_key, model: 'coder' }) });
  const msgs = [projectTurn[0], projectTurn[1]];
  const where = await h.sync(msgs);
  msgs.push(projectTurn[2], projectTurn[3]);
  await h.sync(msgs);
  const list = await call('GET', '/api/conversations?limit=50', undefined, { key: fullKey });
  const row = list.json.data.find((c) => c.id === where.id);
  assert.equal(row.source, 'editor'); assert.deepEqual(row.meta, { folder: FOLDER }); assert.equal(row.title, 'rename slugify to toSlug');
  const ext = await call('GET', `/api/conversations/external/${encodeURIComponent(`editor:${h.id}`)}?messages=1`, undefined, { key: fullKey });
  assert.deepEqual(ext.json.messages.map((m) => m.external_id), [`ed:${h.id}:1`, `ed:${h.id}:2`, `ed:${h.id}:4`]);
  const full = await call('GET', `/api/conversations/${where.id}`, undefined, { key: fullKey });
  assert.deepEqual(full.json.messages.map((m) => m.role), ['user', 'assistant', 'tool', 'assistant']);
  assert.equal(full.json.messages[2].name, 'read_file');
  // a retry after a lost answer does not duplicate anything
  h.saved = 0; await h.sync(msgs);
  assert.equal((await call('GET', `/api/conversations/${where.id}`, undefined, { key: fullKey })).json.messages.length, 4);

  // switching from own AI to the Core mid-conversation sends the whole conversation
  const store = fakeStore(); let target = { mode: 'own', modelRef: 'p1::coder' };
  const h2 = new history.CodeHistory({ store, folder: () => FOLDER, target: () => target });
  await h2.sync([projectTurn[0]]);
  target = { mode: 'core', core: base, key: creds.api_key, model: 'coder' };
  const w2 = await h2.sync([projectTurn[0], { role: 'assistant', content: 'ok' }]);
  assert.equal((await call('GET', `/api/conversations/${w2.id}`, undefined, { key: fullKey })).json.messages.length, 2);

  // a failure is reported once and never stops the panel
  const errs = [];
  const h3 = new history.CodeHistory({ folder: () => FOLDER, target: () => ({ mode: 'core', core: base, key: 'tk_revoked', model: 'coder' }), onError: (e) => errs.push(e) });
  assert.equal(await h3.sync(projectTurn), null);
  assert.equal(await h3.sync(projectTurn), null);
  assert.equal(errs.length, 1); assert.equal(errs[0].status, 401);

  // signing out forgets the key
  await link.clearCredentials(null);
  assert.equal(link.session.keyFor(base), null);
});

test('device link answers: denied, expired, older Core, unreachable', { skip }, async () => {
  const { link } = M;
  // denied by the owner
  let st = null;
  const denied = link.signIn({ adapter: null, core: base, onCode: (s) => { st = s; },
    sleep: async () => {
      const item = (await call('GET', `/api/device/pending?user_code=${st.user_code}`, undefined, { session: cookie })).json.data[0];
      if (item) await call('POST', `/api/device/${item.id}/deny`, {}, { session: cookie });
      await db.query("UPDATE device_links SET last_poll_at = now() - interval '10 seconds'");
    } });
  await assert.rejects(denied, (e) => e.type === 'access_denied' && /denied/.test(e.message));
  // pending, then slow_down: interval grows by 5 seconds
  const answers = [{ status: 400, type: 'authorization_pending' }, { status: 429, type: 'slow_down' }, { status: 410, type: 'expired_token' }];
  const sleeps = [];
  const fake = async () => { const a = answers.shift(); return new Response(JSON.stringify({ error: { type: a.type, message: a.type, code: a.status } }), { status: a.status }); };
  await assert.rejects(link.pollLink({ core: base, start: { device_code: 'tkd_x', interval: 5, expires_in: 600 }, fetchImpl: fake, sleep: async (ms) => { sleeps.push(ms); } }),
    (e) => e.type === 'expired_token' && /expired/.test(e.message));
  assert.deepEqual(sleeps, [5000, 5000, 10000]);
  // an older Core without the device link
  const old = async () => new Response(JSON.stringify({ error: { type: 'not_found', message: 'not found' } }), { status: 404 });
  await assert.rejects(link.startLink({ core: 'http://old.example', fetchImpl: old }), (e) => e.type === 'not_supported' && /paste an API key/.test(e.message));
  await assert.rejects(link.startLink({ core: 'not a url' }), (e) => e.type === 'invalid_core');
  await assert.rejects(link.startLink({ core: 'http://127.0.0.1:9', fetchImpl: async () => { throw new TypeError('fetch failed'); } }), (e) => e.type === 'unreachable');
});

test('the app shows a Code badge for editor conversations and a Terminal badge for cli ones', () => {
  const app = fs.readFileSync(path.join(ROOT, 'app', 'app.js'), 'utf8');
  const m = app.match(/const SOURCE_LABEL = (\{[^}]*\});/);
  assert.ok(m, 'SOURCE_LABEL is in app/app.js');
  const labels = Function(`return ${m[1]}`)();
  assert.equal(labels.editor, 'Code'); assert.equal(labels.cli, 'Terminal');
});

test('the Code view keeps no keys in localStorage and has no default Core address', () => {
  const settings = fs.readFileSync(path.join(SRC, 'settings.js'), 'utf8');
  assert.match(settings, /delete out\.ai\.coreKey/);
  assert.match(settings, /coreUrl: ''/, 'no Core address is filled in for the user');
  assert.doesNotMatch(settings, /teknik\.sh/);
  const linkSrc = fs.readFileSync(path.join(SRC, 'core-link.js'), 'utf8');
  assert.doesNotMatch(linkSrc, /localStorage\.setItem|teknik\.sh/);
  const tauri = fs.readFileSync(path.join(SRC, 'adapter-tauri.js'), 'utf8');
  for (const c of ['code_credentials_get', 'code_credentials_set', 'code_credentials_clear']) assert.match(tauri, new RegExp(`'${c}'`));
  const rs = fs.readFileSync(path.join(ROOT, 'desktop', 'src-tauri', 'src', 'code', 'credentials.rs'), 'utf8');
  for (const c of ['code_credentials_get', 'code_credentials_set', 'code_credentials_clear']) assert.match(rs, new RegExp(`pub fn ${c}<`));
  assert.match(rs, /0o600/); assert.match(rs, /starts_with\("code-"\)/);
});
