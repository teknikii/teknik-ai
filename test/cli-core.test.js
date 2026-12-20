'use strict';
// Core endpoints for Teknik Code (terminal): conversations linked to OpenCode sessions, message import, direct tools.
// Runs on PGlite in memory (no Postgres, never this machine's .env or a shared test database).
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');

process.env.TEKNIK_DB = 'pglite'; process.env.TEKNIK_PGLITE_DIR = 'memory://'; process.env.NODE_ENV = 'test';
process.env.TEKNIK_FILES_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-files-cli-core-'));
process.env.TEKNIK_SECRET_KEY = crypto.randomBytes(32).toString('base64');
process.env.TEKNIK_ENV_FILE = path.join(os.tmpdir(), `teknik-cli-core-no-env-${process.pid}`); // never read this machine's .env
delete process.env.DATABASE_URL;

const db = require('../core/db');
const auth = require('../core/auth');
const tools = require('../core/tools');
const agent = require('../core/agent');
const { createServer } = require('../core/server');

let core, base, key, other;
async function call(method, p, body, k = key) {
  const r = await fetch(base + p, { method, headers: { authorization: `Bearer ${k}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: r.status, json };
}
const E = (s) => encodeURIComponent(s);

test.before(async () => {
  await db.migrate();
  tools._setSearchOk(false);
  key = await auth.createApiKey('owner', 'cli');
  other = await auth.createApiKey('stranger', 'k');
  core = createServer();
  await new Promise((r) => core.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${core.address().port}`;
});
test.after(async () => { core.closeAllConnections?.(); core.close(); await auth.stopRevokeListener().catch(() => {}); await db.pool.end(); });

test('PUT external: create once, then find; terminal titles follow OpenCode', async () => {
  const a = await call('PUT', `/api/conversations/external/${E('opencode:ses_one')}`, { title: 'First' });
  assert.equal(a.status, 201); assert.equal(a.json.source, 'cli'); assert.equal(a.json.external_id, 'opencode:ses_one');
  const b = await call('PUT', `/api/conversations/external/${E('opencode:ses_one')}`, {});
  assert.equal(b.status, 200); assert.equal(b.json.id, a.json.id);
  const c = await call('PUT', `/api/conversations/external/${E('opencode:ses_one')}`, { title: 'Renamed by OpenCode' });
  assert.equal(c.json.title, 'Renamed by OpenCode');
  assert.equal((await call('GET', `/api/conversations/external/${E('opencode:ses_one')}`)).json.id, a.json.id);
  assert.equal((await call('GET', `/api/conversations/external/${E('opencode:nope')}`)).status, 404);
  assert.equal((await call('PUT', `/api/conversations/external/${E('bad id with spaces')}`, {})).status, 400);
  assert.equal((await call('GET', `/api/conversations/external/${E('opencode:ses_one')}`, undefined, other)).status, 404, 'private per user');
});

test('PUT external with conversation_id links an app conversation (continue in the terminal)', async () => {
  const app = await call('POST', '/api/conversations', { title: 'Geography', source: 'app' });
  const l = await call('PUT', `/api/conversations/external/${E('opencode:ses_cont')}`, { conversation_id: app.json.id });
  assert.equal(l.status, 200); assert.equal(l.json.id, app.json.id); assert.equal(l.json.external_id, 'opencode:ses_cont');
  const r = await call('PUT', `/api/conversations/external/${E('opencode:ses_cont')}`, { title: 'OpenCode title' });
  assert.equal(r.json.title, 'Geography', 'app conversations keep their title');
  // continuing again from a newer session moves the link
  const l2 = await call('PUT', `/api/conversations/external/${E('opencode:ses_cont2')}`, { conversation_id: app.json.id });
  assert.equal(l2.json.external_id, 'opencode:ses_cont2');
  // a session already linked elsewhere cannot be stolen
  const other2 = await call('POST', '/api/conversations', {});
  assert.equal((await call('PUT', `/api/conversations/external/${E('opencode:ses_cont2')}`, { conversation_id: other2.json.id })).status, 409);
  assert.equal((await call('PUT', `/api/conversations/external/${E('opencode:x')}`, { conversation_id: app.json.id }, other)).status, 404);
});

test('import: saves messages without the model, idempotent by external_id, feeds the agent history', async () => {
  const conv = (await call('PUT', `/api/conversations/external/${E('opencode:ses_imp')}`, {})).json;
  const msgs = [
    { external_id: 'oc:ses_imp:u1', role: 'user', content: 'please remember I like tabs' },
    { external_id: 'oc:ses_imp:a1', role: 'assistant', content: '', tool_calls: [{ id: 'call_1', name: 'teknik_remember', arguments: { text: 'tabs' } }], usage: { prompt_tokens: 10, completion_tokens: 5 } },
    { external_id: 'oc:ses_imp:a1:call_1', role: 'tool', tool_call_id: 'call_1', name: 'teknik_remember', content: 'Saved', ok: true },
    { external_id: 'oc:ses_imp:a2', role: 'assistant', content: 'Done.' },
  ];
  const r = await call('POST', `/api/conversations/${conv.id}/import`, { messages: msgs });
  assert.equal(r.status, 200); assert.equal(r.json.imported, 4);
  // retry (the plugin retries after a network error) and a late correction: no duplicates
  const again = await call('POST', `/api/conversations/${conv.id}/import`, { messages: [...msgs.slice(0, 3), { ...msgs[3], content: 'Done, saved.' }] });
  assert.deepEqual(again.json.ids, r.json.ids);
  const full = await call('GET', `/api/conversations/${conv.id}`);
  assert.deepEqual(full.json.messages.map((m) => m.role), ['user', 'assistant', 'tool', 'assistant']);
  assert.equal(full.json.messages[3].content, 'Done, saved.');
  assert.equal(full.json.messages[1].tool_calls[0].name, 'teknik_remember');
  assert.equal(full.json.messages[1].tool_calls[0].arguments.text, 'tabs');
  assert.equal(full.json.messages[2].ok, true);
  assert.equal(full.json.messages[3].tool_calls, null, 'no tool calls is SQL NULL, not JSON null');
  assert.equal(full.json.title, 'please remember I like tabs', 'untitled conversations get a title from the first prompt');
  // the app can continue it: the agent rebuilds valid OpenAI history from imported messages
  const built = await agent.buildMessages({ userId: full.json.user_id }, full.json);
  assert.deepEqual(built.slice(1).map((m) => m.role), ['user', 'assistant', 'tool', 'assistant']);
  assert.equal(built[2].tool_calls[0].function.name, 'teknik_remember');
  assert.equal(built[3].tool_call_id, 'call_1');
  // GET external with messages carries external ids (the plugin uses them to skip its own messages)
  const ext = await call('GET', `/api/conversations/external/${E('opencode:ses_imp')}?messages=1`);
  assert.deepEqual(ext.json.messages.map((m) => m.external_id), ['oc:ses_imp:u1', 'oc:ses_imp:a1', 'oc:ses_imp:a2']);
  // messages without external ids are appended (an app-side import)
  await call('POST', `/api/conversations/${conv.id}/import`, { messages: [{ role: 'user', content: 'x' }, { role: 'user', content: 'x' }] });
  assert.equal((await call('GET', `/api/conversations/${conv.id}`)).json.messages.length, 6);
});

test('import validates input and ownership', async () => {
  const conv = (await call('PUT', `/api/conversations/external/${E('opencode:ses_val')}`, {})).json;
  const bad = async (messages) => (await call('POST', `/api/conversations/${conv.id}/import`, { messages })).status;
  assert.equal(await bad([]), 400);
  assert.equal(await bad([{ role: 'system', content: 'x' }]), 400);
  assert.equal(await bad([{ role: 'tool', content: 'x' }]), 400, 'tool needs tool_call_id');
  assert.equal(await bad([{ role: 'user', content: 'x', external_id: 'has space' }]), 400);
  assert.equal(await bad(Array.from({ length: 201 }, () => ({ role: 'user', content: 'x' }))), 400);
  assert.equal((await call('POST', `/api/conversations/${conv.id}/import`, { messages: [{ role: 'user', content: 'x' }] }, other)).status, 404);
  assert.equal((await call('POST', '/api/conversations/not-a-uuid/import', { messages: [{ role: 'user', content: 'x' }] })).status, 404);
  // a failed batch writes nothing (one transaction)
  const before = (await call('GET', `/api/conversations/${conv.id}`)).json.messages.length;
  await db.query('ALTER TABLE messages ADD CONSTRAINT tmp_no_boom CHECK (content::text NOT LIKE \'%BOOM%\')');
  try {
    const r = await call('POST', `/api/conversations/${conv.id}/import`, { messages: [{ role: 'user', content: 'fine' }, { role: 'user', content: 'BOOM' }] });
    assert.equal(r.status, 500);
  } finally { await db.query('ALTER TABLE messages DROP CONSTRAINT tmp_no_boom'); }
  assert.equal((await call('GET', `/api/conversations/${conv.id}`)).json.messages.length, before);
});

test('tools/:name/run: Core tools only, never PC tools', async () => {
  const r = await call('POST', '/api/tools/remember/run', { args: { text: 'Prefers tabs.' } });
  assert.equal(r.status, 200); assert.equal(r.json.ok, true); assert.match(r.json.result, /Saved to memory/);
  const rc = await call('POST', '/api/tools/recall/run', { args: { query: 'tabs' } });
  assert.match(rc.json.result, /Prefers tabs/);
  assert.equal((await call('POST', '/api/tools/recall/run', { args: { query: 'tabs' } }, other)).json.result, 'No matching memories.', 'memories are per user');
  assert.equal((await call('POST', '/api/tools/pc_shell/run', { args: { command: 'id' } })).status, 403);
  assert.equal((await call('POST', '/api/tools/pc_write_file/run', { args: {} })).status, 403);
  assert.equal((await call('POST', '/api/tools/nope/run', {})).status, 404);
  assert.equal((await call('POST', '/api/tools/web_search/run', { args: { query: 'x' } })).status, 503, 'search is down in tests');
  const f = await call('POST', '/api/tools/fetch_url/run', { args: { url: 'http://127.0.0.1:3420/health' } });
  assert.equal(f.status, 200); assert.equal(f.json.ok, false, 'the SSRF guard still applies');
  assert.equal((await call('POST', '/api/tools/remember/run', { args: {} }, 'tk_bad')).status, 401);
});

// Contracts section 27: Code view conversations (source 'editor') and meta.folder.
test('PUT external: source editor and meta.folder (create, merge, remove, keep source)', async () => {
  const ext = E('editor:2f9d7c1e-4b1a-4c55-9a39-0c1f8e2d6a10');
  const a = await call('PUT', `/api/conversations/external/${ext}`, { title: 'Fix the parser', model: 'coder', source: 'editor', meta: { folder: '/home/me/site', other: 'ignored' } });
  assert.equal(a.status, 201); assert.equal(a.json.source, 'editor');
  assert.deepEqual(a.json.meta, { folder: '/home/me/site' }, 'unknown meta keys are ignored');
  // later calls: source only applies on create, meta merges, the client's title is followed like the terminal's
  const b = await call('PUT', `/api/conversations/external/${ext}`, { source: 'cli', title: 'Fix the parser, part 2', meta: { folder: 'C:\\Users\\me\\site' } });
  assert.equal(b.status, 200); assert.equal(b.json.source, 'editor', 'an existing conversation keeps its source');
  assert.equal(b.json.title, 'Fix the parser, part 2'); assert.equal(b.json.meta.folder, 'C:\\Users\\me\\site');
  const c = await call('PUT', `/api/conversations/external/${ext}`, { meta: { folder: null } });
  assert.deepEqual(c.json.meta, {}, 'null removes a key');
  // the terminal plugin keeps working without source and gets an empty meta
  const t = await call('PUT', `/api/conversations/external/${E('opencode:ses_meta')}`, { meta: { folder: '/srv/project' } });
  assert.equal(t.json.source, 'cli'); assert.equal(t.json.meta.folder, '/srv/project');
  // linking an app conversation merges meta too
  const app = await call('POST', '/api/conversations', { title: 'From the app' });
  assert.deepEqual(app.json.meta, {});
  const l = await call('PUT', `/api/conversations/external/${E('editor:link-1')}`, { conversation_id: app.json.id, source: 'editor', meta: { folder: '/home/me/app' } });
  assert.equal(l.json.id, app.json.id); assert.equal(l.json.meta.folder, '/home/me/app'); assert.equal(l.json.source, 'api', 'linking never changes the source');
});

test('PUT external rejects other sources and bad folders', async () => {
  const put = async (body) => (await call('PUT', `/api/conversations/external/${E('editor:bad-input')}`, body));
  for (const source of ['app', 'local', 'EDITOR', 7, '']) assert.equal((await put({ source })).status, 400, `source ${JSON.stringify(source)}`);
  for (const folder of ['', 'relative/path', '/tmp/a\u0000b', '/tmp/a\nb', '/' + 'x'.repeat(1024), 5]) {
    const r = await put({ source: 'editor', meta: { folder } });
    assert.equal(r.status, 400, `folder ${JSON.stringify(folder).slice(0, 40)}`); assert.equal(r.json.error.type, 'invalid_request');
  }
  assert.equal((await put({ meta: ['x'] })).status, 400);
  assert.equal((await put({ meta: 'x' })).status, 400);
  assert.equal((await call('GET', `/api/conversations/external/${E('editor:bad-input')}`)).status, 404, 'nothing was created');
  assert.equal((await put({ source: 'editor', meta: { folder: '/' + 'x'.repeat(1023) } })).status, 201, '1024 characters is allowed');
});

test('Code view messages import with ed: ids; list, get, create and patch carry meta', async () => {
  const id = '7a1c9b2e-0d3f-4e5a-8b6c-9d0e1f2a3b4c';
  const conv = (await call('PUT', `/api/conversations/external/${E(`editor:${id}`)}`, { source: 'editor', meta: { folder: '/home/me/site' } })).json;
  const msgs = [
    { external_id: `ed:${id}:1`, role: 'user', content: 'rename the helper' },
    { external_id: `ed:${id}:2`, role: 'assistant', content: '', tool_calls: [{ id: 'call_a', name: 'read_file', arguments: '{"path":"a.js"}' }] },
    { external_id: `ed:${id}:2:call_a`, role: 'tool', tool_call_id: 'call_a', name: 'read_file', content: 'const a = 1', ok: true },
    { external_id: `ed:${id}:3`, role: 'assistant', content: 'Renamed.' },
  ];
  const r1 = await call('POST', `/api/conversations/${conv.id}/import`, { messages: msgs });
  const r2 = await call('POST', `/api/conversations/${conv.id}/import`, { messages: msgs });
  assert.deepEqual(r2.json.ids, r1.json.ids, 'idempotent by ed: ids');
  const list = await call('GET', '/api/conversations?limit=200');
  const row = list.json.data.find((c) => c.id === conv.id);
  assert.equal(row.source, 'editor'); assert.deepEqual(row.meta, { folder: '/home/me/site' }); assert.equal(row.title, 'rename the helper');
  const got = await call('GET', `/api/conversations/${conv.id}`);
  assert.deepEqual(got.json.meta, { folder: '/home/me/site' }); assert.equal(got.json.messages.length, 4);
  // POST accepts source editor and meta; PATCH merges meta with the same rules
  const made = await call('POST', '/api/conversations', { source: 'editor', meta: { folder: '/home/me/new' } });
  assert.equal(made.status, 201); assert.equal(made.json.source, 'editor'); assert.equal(made.json.meta.folder, '/home/me/new');
  assert.equal((await call('POST', '/api/conversations', { meta: { folder: 'nope' } })).status, 400);
  const p1 = await call('PATCH', `/api/conversations/${made.json.id}`, { title: 'Kept meta' });
  assert.equal(p1.json.meta.folder, '/home/me/new', 'a patch without meta leaves it alone');
  const p2 = await call('PATCH', `/api/conversations/${made.json.id}`, { meta: { folder: '/home/me/moved' } });
  assert.equal(p2.json.meta.folder, '/home/me/moved');
  assert.equal((await call('PATCH', `/api/conversations/${made.json.id}`, { meta: { folder: 'x\u0007' } })).status, 400);
  const p3 = await call('PATCH', `/api/conversations/${made.json.id}`, { meta: { folder: null } });
  assert.deepEqual(p3.json.meta, {});
});
