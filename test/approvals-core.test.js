'use strict';
// Approvals inbox in Core (docs/contracts.md section 26): GET /api/approvals lists Hands-on tool calls held by a live
// stream and Crew tasks waiting for the owner; POST /api/approvals/:id/decide answers them (refuse, once, always).
// The model is test/cli-mock-model.js ("please run <cmd>" asks for pc_shell). Database: in-memory PGlite.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
process.env.TEKNIK_DB = 'pglite'; process.env.TEKNIK_PGLITE_DIR = 'memory://'; process.env.NODE_ENV = 'test';
process.env.TEKNIK_FILES_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-files-approvals-'));
process.env.TEKNIK_SECRET_KEY = crypto.randomBytes(32).toString('base64');
process.env.TEKNIK_ENV_FILE = path.join(os.tmpdir(), `teknik-approvals-no-env-${process.pid}`); // never read this machine's .env

const db = require('../core/db');
const auth = require('../core/auth');
const agent = require('../core/agent');
const crew = require('../core/crew');
const mockModel = require('./cli-mock-model');
const { createServer } = require('../core/server');

let core; let base; let mock; let key; let convKey; let otherKey; let uid;

async function call(method, p, body, k = key) {
  const r = await fetch(base + p, { method, headers: { authorization: `Bearer ${k}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* sse */ }
  return { status: r.status, json, text };
}
const decide = (id, decision, k = key) => call('POST', `/api/approvals/${encodeURIComponent(id)}/decide`, { decision }, k);

// Streams a message and calls onEvent for each event as it arrives (approvals happen while the stream waits).
async function streamSend(convId, content, onEvent, { signal } = {}) {
  const r = await fetch(`${base}/api/conversations/${convId}/messages`, { method: 'POST', signal, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify({ content }) });
  assert.equal(r.status, 200);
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
async function handsOnChat(title = 'Fix the build') {
  const c = await call('POST', '/api/conversations', { mode: 'hands-on', title });
  assert.equal(c.status, 201, c.text);
  return c.json.id;
}

test.before(async () => {
  await db.migrate();
  key = await auth.createApiKey('owner', 'full');
  // Permission modes: new chats default to Auto; these checks are about approvals as Ask mode (today's behaviour) makes them.
  await require('../core/settings').patch((await db.query("SELECT id FROM users WHERE name = 'owner'")).rows[0].id, { permissions: { default_mode: 'ask' } });
  convKey = await auth.createApiKey('owner', 'chats only', ['conversations']);
  otherKey = await auth.createApiKey('someone-else', 'other');
  uid = (await db.query("SELECT id FROM users WHERE name = 'owner'")).rows[0].id;
  mock = await mockModel.start(0);
  core = createServer();
  await new Promise((r) => core.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${core.address().port}`;
  const p = await call('POST', '/api/providers', { name: 'Mock', kind: 'openai', base_url: `${mock.base}/v1`, default_model: 'mock-coder', models: ['mock-coder'] });
  assert.equal(p.status, 201, p.text);
});
test.after(async () => { mock.server.close(); core.closeAllConnections?.(); core.close(); await auth.stopRevokeListener().catch(() => {}); await db.pool.end(); });

test('a waiting Hands-on call is listed with its tool and arguments, and Allow once lets it run', async () => {
  const conv = await handsOnChat();
  let seenItem = null;
  const ev = await streamSend(conv, 'please run ls -la', async (e) => {
    if (e.ev !== 'approval_required') return;
    const l = await call('GET', '/api/approvals');
    assert.equal(l.status, 200, l.text);
    assert.equal(l.json.count, 1);
    seenItem = l.json.data[0];
    assert.equal(seenItem.id, `conv:${conv}:${e.data.call_id}`);
    assert.equal(seenItem.kind, 'conversation');
    assert.equal(seenItem.tool, 'pc_shell');
    assert.deepEqual(seenItem.arguments, { command: 'ls -la' });
    assert.equal(seenItem.title, 'Fix the build');
    assert.equal(seenItem.conversation_id, conv);
    assert.equal(seenItem.call_id, e.data.call_id);
    assert.equal(seenItem.task_id, null); assert.equal(seenItem.member, null);
    assert.equal(seenItem.live, true);
    const ttl = Date.parse(seenItem.expires_at) - Date.parse(seenItem.created_at);
    assert.equal(ttl, 10 * 60 * 1000, 'expires 10 minutes after the request');
    assert.deepEqual(seenItem.decisions, ['refuse', 'once', 'always']);
    // Same list for a key with only the conversations scope; nothing for another user; kind filter works.
    assert.equal((await call('GET', '/api/approvals', undefined, convKey)).json.count, 1);
    assert.equal((await call('GET', '/api/approvals', undefined, otherKey)).json.count, 0);
    assert.equal((await call('GET', '/api/approvals?kind=crew_task')).json.count, 0);
    assert.equal((await call('GET', '/api/approvals?kind=conversation')).json.count, 1);
    // Another user cannot decide it.
    assert.equal((await decide(seenItem.id, 'once', otherKey)).status, 404);
    const d = await decide(seenItem.id, 'once', convKey);
    assert.equal(d.status, 200, d.text);
    assert.deepEqual(d.json, { id: seenItem.id, decision: 'once', status: 'allowed' });
  });
  assert.ok(seenItem, 'the approval was listed');
  const res = ev.find((e) => e.ev === 'tool_result');
  assert.match(res.data.result, /offline|no computer|not connected/i, 'approved, so it tried to run (no computer here)');
  assert.equal((await call('GET', '/api/approvals')).json.count, 0, 'gone once decided');
  assert.equal((await decide(seenItem.id, 'once')).status, 404, 'deciding again: not found');
  const a = await db.query(`SELECT details FROM audit_log WHERE action = 'approval.decided' ORDER BY id DESC LIMIT 1`);
  assert.deepEqual(a.rows[0].details, { decision: 'once', id: seenItem.id, via: 'inbox' });
});

test('Refuse tells the model the owner said no; Always adds the tool to auto-approve and stops asking', async () => {
  const conv = await handsOnChat('Refuse and always');
  let ev = await streamSend(conv, 'please run rm -rf build', async (e) => {
    if (e.ev === 'approval_required') assert.equal((await decide(`conv:${conv}:${e.data.call_id}`, 'refuse')).json.status, 'refused');
  });
  assert.match(ev.find((e) => e.ev === 'tool_result').data.result, /owner denied/i);

  ev = await streamSend(conv, 'please run make', async (e) => {
    if (e.ev !== 'approval_required') return;
    const d = await decide(`conv:${conv}:${e.data.call_id}`, 'always');
    assert.equal(d.status, 200, d.text); assert.equal(d.json.status, 'allowed');
  });
  assert.ok(ev.some((e) => e.ev === 'approval_required'));
  assert.deepEqual((await call('GET', '/api/settings')).json.auto_approve, ['pc_shell']);
  ev = await streamSend(conv, 'please run make test');
  assert.ok(!ev.some((e) => e.ev === 'approval_required'), 'always: no question any more');
  assert.ok(ev.some((e) => e.ev === 'tool_result' && e.data.name === 'pc_shell'));
  await call('PATCH', '/api/settings', { auto_approve: [] });
});

test('bad requests: decision word, malformed ids, unknown kind', async () => {
  const conv = await handsOnChat('Bad requests');
  await streamSend(conv, 'please run whoami', async (e) => {
    if (e.ev !== 'approval_required') return;
    const id = `conv:${conv}:${e.data.call_id}`;
    for (const word of ['allow', 'yes', '', 'ONCE']) {
      const r = await decide(id, word);
      assert.equal(r.status, 400); assert.equal(r.json.error.type, 'invalid_request');
    }
    assert.equal((await call('GET', '/api/approvals')).json.count, 1, 'a bad word changes nothing');
    await decide(id, 'refuse');
  });
  for (const id of ['conv:nope:1', 'task:abc', 'call_1', `conv:${conv}`]) {
    const r = await decide(id, 'once');
    assert.equal(r.status, 400, id); assert.equal(r.json.error.type, 'invalid_request');
  }
  assert.equal((await decide(`conv:${crypto.randomUUID()}:call_9`, 'once')).status, 404);
  assert.equal((await call('GET', '/api/approvals?kind=other')).status, 400);
  assert.equal((await call('GET', '/api/approvals', undefined, 'tk_nope')).status, 401);
});

test('long arguments are cut to 4000 characters of JSON; a tool that cannot be auto-approved has no always', async () => {
  const conv = await handsOnChat('Long');
  await streamSend(conv, `please run echo ${'x'.repeat(4100)}`, async (e) => {
    if (e.ev !== 'approval_required') return;
    const item = (await call('GET', '/api/approvals')).json.data[0];
    assert.equal(item.arguments.truncated, true);
    assert.equal(item.arguments.preview.length, 4000);
    assert.ok(item.arguments.preview.startsWith('{"command":"echo xxx'));
    await decide(item.id, 'refuse');
  });
  // An MCP-style tool waiting in a real conversation (as core/agent.js holds it).
  const waiting = agent.waitApproval(conv, 'call_mcp', null, { name: 'mcp_files_delete', arguments: { path: '/tmp/x' } });
  const item = (await call('GET', '/api/approvals')).json.data.find((x) => x.call_id === 'call_mcp');
  assert.deepEqual(item.decisions, ['refuse', 'once']);
  const d = await decide(item.id, 'always');
  assert.equal(d.status, 400); assert.equal(d.json.error.type, 'always_not_available');
  assert.deepEqual((await call('GET', '/api/settings')).json.auto_approve, [], 'nothing saved');
  assert.equal((await decide(item.id, 'once')).json.status, 'allowed');
  assert.equal(await waiting, true);
});

test('a closed stream drops its item', async () => {
  const conv = await handsOnChat('Closed');
  const ctrl = new AbortController();
  await streamSend(conv, 'please run sleep 1', async (e) => {
    if (e.ev !== 'approval_required') return;
    assert.equal((await call('GET', '/api/approvals')).json.count, 1);
    ctrl.abort();
  }, { signal: ctrl.signal }).catch((e) => { if (e.name !== 'AbortError') throw e; });
  for (let i = 0; i < 50 && (await call('GET', '/api/approvals')).json.count; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal((await call('GET', '/api/approvals')).json.count, 0);
});

test('crew tasks waiting for approval: listed (not live without a stream), crew scope needed to decide', async () => {
  const member = await crew.createMember(uid, { template: 'coder' });
  const conv = await handsOnChat('Crew thread stand-in');
  const t = await crew.addTask(uid, member.id, {
    title: `${member.name} wants to use pc_shell`, status: 'waiting_approval', created_by: 'member',
    approval: { tool: 'pc_shell', arguments: { command: 'git push' }, call_id: 'call_77', conversation_id: conv, live: true }, conversation_id: conv,
  });
  const l = await call('GET', '/api/approvals');
  assert.equal(l.json.count, 1);
  const item = l.json.data[0];
  assert.equal(item.id, `task:${t.id}`);
  assert.equal(item.kind, 'crew_task');
  assert.equal(item.tool, 'pc_shell');
  assert.deepEqual(item.arguments, { command: 'git push' });
  assert.equal(item.task_id, Number(t.id));
  assert.deepEqual(item.member, { id: Number(member.id), name: member.name, face: member.face });
  assert.equal(item.live, false, 'nobody is waiting on it');
  assert.equal(item.expires_at, null);
  assert.deepEqual(item.decisions, ['refuse', 'once', 'always']);
  assert.equal((await call('GET', '/api/approvals?kind=conversation')).json.count, 0);

  // A key without crew sees no crew items and cannot decide them.
  assert.equal((await call('GET', '/api/approvals', undefined, convKey)).json.count, 0);
  const no = await decide(item.id, 'refuse', convKey);
  assert.equal(no.status, 403); assert.equal(no.json.error.type, 'insufficient_scope');
  assert.equal((await decide(item.id, 'refuse', otherKey)).status, 404);

  const d = await decide(item.id, 'refuse');
  assert.equal(d.status, 200, d.text);
  assert.equal(d.json.id, item.id); assert.equal(d.json.decision, 'refuse'); assert.equal(d.json.status, 'refused');
  assert.equal((await db.query('SELECT status FROM crew_tasks WHERE id = $1', [t.id])).rows[0].status, 'refused');
  assert.equal((await decide(item.id, 'once')).status, 404, 'decided already');
  assert.equal((await call('GET', '/api/approvals')).json.count, 0);
  const a = await db.query(`SELECT target, details FROM audit_log WHERE action = 'approval.decided' ORDER BY id DESC LIMIT 1`);
  assert.equal(a.rows[0].target, `task:${t.id}`);
  assert.equal(a.rows[0].details.via, 'inbox');
});
