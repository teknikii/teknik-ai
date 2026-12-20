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
