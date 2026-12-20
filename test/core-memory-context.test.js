'use strict';
// Memory (edit + overview) and the chat history policy: recent messages word for word, older ones left out or
// replaced by a cached rolling summary from the Quick model (mocked here), tool approvals never summarized away.
// Runs on PGlite in memory, no Postgres server needed.
const test = require('node:test');
const assert = require('node:assert');
process.env.TEKNIK_DB = 'pglite'; process.env.TEKNIK_PGLITE_DIR = 'memory://'; process.env.NODE_ENV = 'test';
process.env.TEKNIK_FILES_DIR = require('path').join(require('os').tmpdir(), `teknik-files-mc-${process.pid}`);

const db = require('../core/db');
const auth = require('../core/auth');
const upstream = require('../core/upstream');
const agent = require('../core/agent');
const settings = require('../core/settings');
const { createServer } = require('../core/server');

let core; let base; let key; let uid;
const summaryCalls = [];
let summaryFails = false;
const realSend = upstream.send;
upstream.send = async (p, body, signal, ctx) => {
  if (body.stream === false && body.model === 'quick') {
    summaryCalls.push(body);
    if (summaryFails) return { status: 503, target: 'quick', body: (async function* () { yield Buffer.from('{"error":{"message":"offline"}}'); })() };
    const n = summaryCalls.length;
    return { status: 200, target: 'quick-model', body: (async function* () { yield Buffer.from(JSON.stringify({ choices: [{ message: { content: `SUMMARY ${n}` } }] })); })() };
  }
  return realSend(p, body, signal, ctx);
};
const call = async (method, p, body) => {
  const r = await fetch(base + p, { method, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, json: await r.json().catch(() => null) };
};

test.before(async () => {
  await db.migrate();
  key = await auth.createApiKey('owner', 'test');
  uid = (await db.query("SELECT id FROM users WHERE name = 'owner'")).rows[0].id;
  core = createServer();
  await new Promise((r) => core.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${core.address().port}`;
});
test.after(async () => { core.closeAllConnections?.(); core.close(); await db.pool.end(); });

test('memories: add, edit (PATCH), search, overview with project and Crew memory, forget', async () => {
  const a = await call('POST', '/api/memories', { text: 'Likes teal' });
  assert.equal(a.status, 201);
  const e = await call('PATCH', `/api/memories/${a.json.id}`, { text: 'Likes teal and dark mode' });
  assert.equal(e.status, 200); assert.equal(e.json.text, 'Likes teal and dark mode');
  assert.equal((await call('PATCH', `/api/memories/${a.json.id}`, { text: '  ' })).status, 400);
  assert.equal((await call('PATCH', '/api/memories/999999', { text: 'x' })).status, 404);
  const s = await call('GET', '/api/memories?q=dark');
  assert.equal(s.json.data[0].text, 'Likes teal and dark mode');
  await db.query("INSERT INTO projects (user_id, name, instructions) VALUES ($1, 'Garden', 'Answer in metric')", [uid]);
  await db.query("INSERT INTO crew_members (user_id, name, notes) VALUES ($1, 'Ada', '[\"prefers short answers\"]'::jsonb)", [uid]).catch(async () => {
    // crew_members may need more columns on this schema version
    const cols = (await db.query("SELECT column_name FROM information_schema.columns WHERE table_name = 'crew_members' AND is_nullable = 'NO' AND column_default IS NULL")).rows.map((r) => r.column_name);
    throw new Error(`crew_members needs ${cols}`);
  });
  const o = await call('GET', '/api/memories/overview');
  assert.equal(o.status, 200);
  assert.equal(o.json.memories.length, 1);
  assert.deepEqual(o.json.projects.map((p) => [p.name, p.instructions]), [['Garden', 'Answer in metric']]);
  assert.deepEqual(o.json.crew.map((c) => [c.name, c.notes]), [['Ada', ['prefers short answers']]]);
  assert.equal((await call('DELETE', `/api/memories/${a.json.id}`)).status, 200);
});

test('history policy setting: defaults to everything word for word; validated', async () => {
  assert.deepEqual((await call('GET', '/api/settings')).json.history, { recent: 0, summarize: false });
  assert.equal((await call('PATCH', '/api/settings', { history: { recent: 2 } })).status, 400);
  const r = await call('PATCH', '/api/settings', { history: { recent: 6, summarize: true } });
  assert.deepEqual(r.json.history, { recent: 6, summarize: true });
  await call('PATCH', '/api/settings', { history: { recent: 0, summarize: false } });
});

async function conversation(turns) {
  const c = (await db.query('INSERT INTO conversations (user_id, title) VALUES ($1, $2) RETURNING *', [uid, 'long chat'])).rows[0];
  for (const m of turns) {
    await db.query('INSERT INTO messages (conversation_id, role, content, tool_calls, tool_call_id, name) VALUES ($1,$2,$3,$4,$5,$6)',
      [c.id, m.role, JSON.stringify(m.content || ''), m.tool_calls ? JSON.stringify(m.tool_calls) : null, m.tool_call_id || null, m.name || null]);
  }
  return c;
}
const turns = (n, from = 0) => Array.from({ length: n }, (_, i) => [{ role: 'user', content: `question ${from + i}` }, { role: 'assistant', content: `answer ${from + i}` }]).flat();

test('recent N word for word, older ones left out; the cut starts at a user message; approvals stay', async () => {
  const c = await conversation([
    ...turns(3),
    { role: 'user', content: 'run ls' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'call_sh', name: 'pc_shell', arguments: { command: 'ls' } }] },
    { role: 'tool', content: 'file-a file-b', tool_call_id: 'call_sh', name: 'pc_shell' },
    { role: 'assistant', content: 'You have two files.' },
    ...turns(4, 10),
  ]);
  const user = { userId: uid };
  const all = await agent.buildMessages(user, c, { history: { recent: 0, summarize: false } });
  assert.equal(all.length, 1 + 6 + 4 + 8);
  const cut = await agent.buildMessages(user, c, { history: { recent: 5, summarize: false } });
  const texts = cut.slice(1).map((m) => m.content);
  assert.equal(cut[1].role, 'assistant', 'the approved shell call comes first, word for word');
  assert.deepEqual(cut[1].tool_calls.map((t) => t.function.name), ['pc_shell']);
  assert.equal(cut[2].role, 'tool'); assert.equal(cut[2].content, 'file-a file-b');
  assert.equal(cut[3].role, 'user', 'the verbatim part starts at a user message');
  assert.deepEqual(texts.slice(2), ['question 11', 'answer 11', 'question 12', 'answer 12', 'question 13', 'answer 13']);
  assert.ok(!JSON.stringify(cut).includes('question 0'), 'older turns left out');
  assert.equal(summaryCalls.length, 0, 'no summary unless it is turned on');
});

test('summarize (opt-in): the Quick model summarizes the older turns once, the summary is cached and rolls forward', async () => {
  summaryCalls.length = 0;
  const c = await conversation(turns(8));
  const user = { userId: uid };
  const policy = { history: { recent: 4, summarize: true } };
  const m1 = await agent.buildMessages(user, c, policy);
  assert.equal(summaryCalls.length, 1);
  assert.equal(summaryCalls[0].model, 'quick');
  assert.match(summaryCalls[0].messages[1].content, /Owner: question 0[\s\S]*Assistant: answer 5/);
  assert.match(m1[0].content, /Summary of the earlier part of this chat[\s\S]*SUMMARY 1/);
  assert.deepEqual(m1.slice(1).map((m) => m.content), ['question 6', 'answer 6', 'question 7', 'answer 7']);
  const row = (await db.query('SELECT upto_message_id, summary, model FROM conversation_summaries WHERE conversation_id = $1', [c.id])).rows[0];
  assert.equal(row.summary, 'SUMMARY 1'); assert.equal(row.model, 'quick-model');
  // Same history again: the cached summary, no new call.
  await agent.buildMessages(user, c, policy);
  assert.equal(summaryCalls.length, 1);
  // Two more turns: only the new older messages are sent, with the summary so far.
  for (const m of turns(2, 8)) await db.query('INSERT INTO messages (conversation_id, role, content) VALUES ($1,$2,$3)', [c.id, m.role, JSON.stringify(m.content)]);
  const m3 = await agent.buildMessages(user, c, policy);
  assert.equal(summaryCalls.length, 2);
  assert.match(summaryCalls[1].messages[1].content, /Summary so far:\nSUMMARY 1/);
  assert.ok(!summaryCalls[1].messages[1].content.includes('question 0'), 'already summarized turns are not sent again');
  assert.match(m3[0].content, /SUMMARY 2/);
});

test('if the Quick model is offline the chat still works: older turns are left out, nothing is cached', async () => {
  summaryCalls.length = 0; summaryFails = true;
  const c = await conversation(turns(6));
  const m = await agent.buildMessages({ userId: uid }, c, { history: { recent: 4, summarize: true } });
  summaryFails = false;
  assert.equal(summaryCalls.length, 1);
  assert.ok(!/Summary of the earlier part/.test(m[0].content));
  assert.equal(m.length, 5);
  assert.equal((await db.query('SELECT 1 FROM conversation_summaries WHERE conversation_id = $1', [c.id])).rowCount, 0);
});

test('the stored policy is used when none is passed', async () => {
  await settings.patch(uid, { history: { recent: 4, summarize: false } });
  const c = await conversation(turns(5));
  const m = await agent.buildMessages({ userId: uid }, c);
  assert.equal(m.length, 5);
  await settings.patch(uid, { history: { recent: 0 } });
});
