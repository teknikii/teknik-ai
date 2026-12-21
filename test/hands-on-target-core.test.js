'use strict';
// Which computer Hands-on uses (docs/contracts.md section 31, WP-R1) against a real Core on in-memory PGlite, with
// two fake computers dialling in over the node WebSocket with tn_ tokens. Routing by meta.computer and the default,
// no fallback when the chosen one is offline, "pick one" when several are online, another user sees none of the
// owner's computers and gets no pc_* tools, the computer name on SSE events, stored tool calls and approvals, and
// per-computer auto-approve. The live .env is never read.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
process.env.TEKNIK_DB = 'pglite'; process.env.TEKNIK_PGLITE_DIR = 'memory://'; process.env.NODE_ENV = 'test';
process.env.TEKNIK_FILES_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-files-target-'));
process.env.TEKNIK_SECRET_KEY = crypto.randomBytes(32).toString('base64');
process.env.TEKNIK_ENV_FILE = path.join(os.tmpdir(), `teknik-target-no-env-${process.pid}`);
delete process.env.TEKNIK_OWNER; delete process.env.TEKNIK_PUBLIC_URL;

const WebSocket = require('ws');
const db = require('../core/db');
const auth = require('../core/auth');
const nodes = require('../core/nodes');
const mockModel = require('./cli-mock-model');
const { createServer } = require('../core/server');

let core; let base; let mock; let ownerKey; let bobKey; let convKey; let ownerId;
const pcs = {}; // name -> {ws, frames}

async function call(method, p, body, key = ownerKey) {
  const r = await fetch(base + p, { method, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* sse */ }
  return { status: r.status, json, text };
}
// A streamed turn: resolves with the SSE events. onApproval(data) may decide a held call.
async function stream(convId, content, { key = ownerKey, onApproval } = {}) {
  const r = await fetch(`${base}/api/conversations/${convId}/messages`, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify({ content }) });
  assert.equal(r.status, 200);
  const events = []; const reader = r.body.getReader(); const dec = new TextDecoder(); let buf = '';
  for (;;) {
    const { value, done } = await reader.read(); if (done) break;
    buf += dec.decode(value, { stream: true });
    let i; while ((i = buf.indexOf('\n\n')) >= 0) {
      const blk = buf.slice(0, i); buf = buf.slice(i + 2);
      const m = blk.match(/^event: (\w+)/); if (!m) continue;
      const e = { ev: m[1], data: JSON.parse(blk.split('\ndata: ')[1]) };
      events.push(e);
      if (e.ev === 'approval_required' && onApproval) await onApproval(e.data);
    }
  }
  return events;
}
const ev = (events, name) => events.find((e) => e.ev === name);
const lastModelRequest = () => mock.seen.filter((x) => x.stream).at(-1);
const toolNames = (req) => (req.tools || []).map((t) => t.function.name);
const framesTotal = () => Object.values(pcs).reduce((n, p) => n + p.frames.length, 0);

function startPc(name, token, { tools = ['pc_shell', 'pc_read_file', 'pc_write_file', 'pc_list_dir'] } = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${base.replace('http', 'ws')}/node/connect`, { headers: { authorization: `Bearer ${token}` } });
    const pc = { ws, frames: [] };
    ws.on('open', () => {
      ws.send(JSON.stringify({ t: 'hello', name, version: '9.9.9', models: [], capabilities: { tools, workspace: `/home/me/${name}-work`, sandbox: 'bwrap' } }));
      setTimeout(() => resolve(pc), 150);
    });
    ws.on('error', reject);
    ws.on('message', (raw) => {
      const m = JSON.parse(raw);
      if (m.t !== 'tool') return;
      pc.frames.push(m);
      ws.send(JSON.stringify({ t: 'tool_result', id: m.id, ok: true, result: `ran on ${name}: ${m.args.command || m.args.path || ''}` }));
    });
    pcs[name] = pc;
  });
}
async function stopPc(name) {
  const pc = pcs[name]; if (!pc) return;
  await new Promise((r) => { pc.ws.once('close', r); pc.ws.close(); });
  delete pcs[name];
  for (let i = 0; i < 50 && nodes.list().some((n) => n.name === name); i++) await new Promise((r) => setTimeout(r, 20));
}
async function newConv(meta, mode = 'cowork', key = ownerKey) {
  const r = await call('POST', '/api/conversations', { mode, ...(meta ? { meta } : {}) }, key);
  assert.equal(r.status, 201, r.text);
  return r.json;
}
const setSettings = (body, key = ownerKey) => call('PATCH', '/api/settings', body, key);

test.before(async () => {
  await db.migrate();
  ownerKey = await auth.createApiKey('owner', 'target test');
  // Permission modes: new chats default to Auto; these checks are about approvals as Ask mode (today's behaviour) makes them.
  await require('../core/settings').patch((await db.query("SELECT id FROM users WHERE name = 'owner'")).rows[0].id, { permissions: { default_mode: 'ask' } });
  convKey = await auth.createApiKey('owner', 'chat picker only', ['conversations']);
  bobKey = await auth.createApiKey('bob', 'bob key');
  ownerId = String((await db.query("SELECT id FROM users WHERE name = 'owner'")).rows[0].id);
  mock = await mockModel.start(0);
  core = createServer();
  await new Promise((r) => core.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${core.address().port}`;
  for (const k of [ownerKey, bobKey]) {
    const p = await call('POST', '/api/providers', { name: 'Mock', kind: 'openai', base_url: `${mock.base}/v1`, default_model: 'mock-coder', models: ['mock-coder'] }, k);
    assert.equal(p.status, 201, p.text);
  }
  await startPc('laptop', await auth.createNodeToken('laptop'));
  await startPc('vps', await auth.createNodeToken('vps'));
});
test.beforeEach(async () => {
  await setSettings({ auto_approve: ['pc_shell'], default_computer: null });
  await setSettings({ auto_approve: ['pc_shell'] }, bobKey);
  for (const p of Object.values(pcs)) p.frames.length = 0;
});
test.after(async () => {
  for (const n of Object.keys(pcs)) await stopPc(n);
  mock.server.close(); nodes.closeAll(); core.closeAllConnections?.(); core.close();
  await auth.stopRevokeListener().catch(() => {}); await db.pool.end();
});

test('node tokens belong to a user: the owner by default, the code maker when paired; old tokens read as the owner', async () => {
  const rows = (await db.query('SELECT name, user_id FROM node_tokens ORDER BY id')).rows;
  assert.deepEqual(rows.map((r) => [r.name, String(r.user_id)]), [['laptop', ownerId], ['vps', ownerId]]);
  // Bob pairs a computer with his own code: it is his.
  const code = await call('POST', '/api/nodes/pair-codes', { name: 'bob-pc' }, bobKey);
  assert.equal(code.status, 201, code.text);
  const paired = await call('POST', '/api/nodes/pair', { code: code.json.code, name: 'x' });
  assert.equal(paired.status, 201, paired.text);
  const bobId = String((await db.query("SELECT id FROM users WHERE name = 'bob'")).rows[0].id);
  const t = await auth.checkNodeToken({ headers: { authorization: `Bearer ${paired.json.token}` } });
  assert.equal(t.name, 'bob-pc'); assert.equal(String(t.user_id), bobId);
  await db.query('UPDATE node_tokens SET revoked_at = now() WHERE name = $1', ['bob-pc']);
  // A token from before migration 019 (no user) is the owner's.
  const old = 'tn_' + crypto.randomBytes(32).toString('base64url');
  await db.query('INSERT INTO node_tokens (name, prefix, hash) VALUES ($1, $2, $3)', ['old-pc', old.slice(0, 10), auth.sha256(old)]);
  const o = await auth.checkNodeToken({ headers: { authorization: `Bearer ${old}` } });
  assert.equal(String(o.user_id), ownerId);
  assert.equal(String((await db.query("SELECT user_id FROM node_tokens WHERE name = 'old-pc'")).rows[0].user_id), ownerId, 'filled in on first use');
  await db.query("DELETE FROM node_tokens WHERE name = 'old-pc'");
});

test('two computers and nothing chosen: no pc_* tools, the model is told to ask, a call that still comes fails, nothing runs', async () => {
  const c = await newConv();
  const r = await call('POST', `/api/conversations/${c.id}/messages`, { content: 'please run uname', stream: false });
  assert.equal(r.status, 200, r.text);
  const req = lastModelRequest();
  assert.ok(!toolNames(req).some((n) => n.startsWith('pc_')), 'no pc_* tools offered');
  assert.match(req.messages[0].content, /more than one of the owner's computers is online/);
  assert.match(req.messages[0].content, /pick a computer for Hands-on first/);
  assert.equal(r.json.tool_events[0].name, 'pc_shell');
  assert.match(r.json.tool_events[0].result, /^pick a computer for Hands-on first/);
  assert.equal(r.json.tool_events[0].computer, null);
  assert.equal(framesTotal(), 0, 'neither computer ran anything');
});

test('meta.computer routes each chat to its computer; the name is on SSE events, stored calls and in the prompt', async () => {
  const onVps = await newConv({ computer: 'vps' });
  assert.equal(onVps.meta.computer, 'vps');
  const events = await stream(onVps.id, 'please run hostname');
  assert.equal(ev(events, 'tool_call').data.computer, 'vps');
  assert.equal(ev(events, 'tool_call').data.needs_approval, false);
  assert.equal(ev(events, 'tool_result').data.computer, 'vps');
  assert.match(ev(events, 'tool_result').data.result, /^ran on vps: hostname/);
  assert.equal(pcs.vps.frames.length, 1); assert.equal(pcs.laptop.frames.length, 0);
  const req = mock.seen.filter((x) => x.stream).at(-2); // the request that asked for the tool
  assert.ok(toolNames(req).includes('pc_shell'));
  assert.match(req.messages[0].content, /computer "vps"/);
  assert.match(req.messages[0].content, /\/home\/me\/vps-work/);
  const stored = (await call('GET', `/api/conversations/${onVps.id}`)).json.messages.find((m) => m.tool_calls);
  assert.equal(stored.tool_calls[0].computer, 'vps');

  // Another chat, moved to the laptop with PATCH.
  const other = await newConv();
  const p = await call('PATCH', `/api/conversations/${other.id}`, { meta: { computer: 'laptop' } });
  assert.equal(p.json.meta.computer, 'laptop');
  await stream(other.id, 'please run whoami');
  assert.equal(pcs.laptop.frames.length, 1); assert.equal(pcs.vps.frames.length, 1);
  // null goes back to "use the default".
  assert.equal((await call('PATCH', `/api/conversations/${other.id}`, { meta: { computer: null } })).json.meta.computer, undefined);
  // Bad names are refused.
  const bad = await call('PATCH', `/api/conversations/${other.id}`, { meta: { computer: 'my pc; rm' } });
  assert.equal(bad.status, 400); assert.equal(bad.json.error.type, 'invalid_request');
});

test('the default computer: settings and PUT /api/computers/default, listed by GET /api/computers, used by new chats', async () => {
  let r = await call('PUT', '/api/computers/default', { name: 'laptop' });
  assert.equal(r.status, 200, r.text); assert.deepEqual(r.json, { default: 'laptop' });
  assert.equal((await call('GET', '/api/settings')).json.default_computer, 'laptop');
  r = await call('GET', '/api/computers');
  assert.equal(r.status, 200);
  assert.equal(r.json.default, 'laptop');
  assert.deepEqual(r.json.data.map((c) => [c.name, c.online, c.tools, c.workspace, c.version]), [['laptop', true, true, '/home/me/laptop-work', '9.9.9'], ['vps', true, true, '/home/me/vps-work', '9.9.9']]);
  assert.deepEqual(Object.keys(r.json.data[0]).sort(), ['browser', 'computer_use', 'connected_at', 'files', 'installed', 'local', 'name', 'online', 'roots', 'sandbox', 'sessions', 'tools', 'version', 'workspace']);
  // A key with only the conversations scope can read the list (the chat picker) but not change the default.
  assert.equal((await call('GET', '/api/computers', undefined, convKey)).status, 200);
  const denied = await call('PUT', '/api/computers/default', { name: 'vps' }, convKey);
  assert.equal(denied.status, 403); assert.equal(denied.json.error.type, 'insufficient_scope');

  const c = await newConv();
  await stream(c.id, 'please run date');
  assert.equal(pcs.laptop.frames.length, 1); assert.equal(pcs.vps.frames.length, 0);
  // The chat's own choice wins over the default.
  const v = await newConv({ computer: 'vps' });
  await stream(v.id, 'please run date');
  assert.equal(pcs.vps.frames.length, 1);

  // Validation: a name that is not connected is fine, a bad one is 400; null clears it.
  assert.equal((await setSettings({ default_computer: 'not-here-yet' })).status, 200);
  for (const badName of ['has space', '', 'x'.repeat(81), 12]) {
    const b = await setSettings({ default_computer: badName });
    assert.equal(b.status, 400, String(badName)); assert.equal(b.json.error.type, 'invalid_request');
  }
  assert.equal((await call('PUT', '/api/computers/default', { name: 'bad name' })).status, 400);
  assert.equal((await call('PUT', '/api/computers/default', {})).status, 400);
  r = await call('PUT', '/api/computers/default', { name: null });
  assert.deepEqual(r.json, { default: null });
});

test('the chosen computer is offline: no fallback to the other one, the prompt and the result say so', async () => {
  // Chosen but never connected.
  const c = await newConv({ computer: 'desktop' });
  let events = await stream(c.id, 'please run ls');
  assert.match(ev(events, 'tool_result').data.result, /^your computer desktop is offline/);
  assert.equal(ev(events, 'tool_result').data.ok, false);
  assert.equal(ev(events, 'tool_call').data.computer, 'desktop');
  assert.ok(!toolNames(mock.seen.filter((x) => x.stream).at(-2)).includes('pc_shell'));
  assert.match(mock.seen.filter((x) => x.stream).at(-2).messages[0].content, /"desktop", but it is offline/);
  assert.equal(framesTotal(), 0);

  // The default goes offline while another computer is online: still no fallback, and the list shows it offline.
  await setSettings({ default_computer: 'vps' });
  await stopPc('vps');
  const list = await call('GET', '/api/computers');
  assert.deepEqual(list.json.data.map((x) => [x.name, x.online]), [['laptop', true], ['vps', false]]);
  assert.deepEqual(list.json.data[1], { name: 'vps', online: false, version: null, workspace: null, sandbox: null, tools: false, files: false, roots: [], sessions: false, local: false, installed: null, browser: null, computer_use: null, connected_at: null });
  const d = await newConv();
  events = await stream(d.id, 'please run ls');
  assert.match(ev(events, 'tool_result').data.result, /^your computer vps is offline/);
  assert.equal(framesTotal(), 0, 'the laptop was not used instead');

  // Only one computer online and nothing chosen: that one is used.
  await setSettings({ default_computer: null });
  const one = await newConv();
  events = await stream(one.id, 'please run ls');
  assert.equal(ev(events, 'tool_result').data.computer, 'laptop');
  assert.equal(pcs.laptop.frames.length, 1);
  await startPc('vps', await auth.createNodeToken('vps'));
});

test('another user sees none of the owner\'s computers and gets no pc_* tools; /api/computers is owner only', async () => {
  const st = await call('GET', '/api/status', undefined, bobKey);
  assert.equal(st.status, 200);
  assert.deepEqual(st.json.nodes, []); assert.deepEqual(st.json.engines, []);
  assert.equal(st.json.features.pc_tools, false);
  const own = await call('GET', '/api/status');
  assert.deepEqual(own.json.nodes.map((n) => n.name).sort(), ['laptop', 'vps']);
  assert.equal(own.json.features.pc_tools, true);
  const comp = await call('GET', '/api/computers', undefined, bobKey);
  assert.equal(comp.status, 403); assert.equal(comp.json.error.type, 'forbidden');
  assert.equal((await call('PUT', '/api/computers/default', { name: 'vps' }, bobKey)).status, 403);

  // Even naming the owner's computer does not reach it.
  for (const meta of [null, { computer: 'vps' }]) {
    const c = await newConv(meta, 'cowork', bobKey);
    const events = await stream(c.id, 'please run cat /etc/shadow', { key: bobKey });
    assert.ok(!toolNames(lastModelRequestBefore(1)).some((n) => n.startsWith('pc_')), 'no pc_* tools offered to bob');
    assert.equal(ev(events, 'tool_result').data.ok, false);
    assert.match(ev(events, 'tool_result').data.result, meta ? /^your computer vps is offline/ : /Your computer is offline/);
  }
  assert.equal(framesTotal(), 0, 'nothing ran on the owner\'s computers');
});
const lastModelRequestBefore = (n) => mock.seen.filter((x) => x.stream).at(-1 - n);

test('approvals carry the computer; always stores tool@computer, which auto-approves on that computer only', async () => {
  await setSettings({ auto_approve: [] });
  const onLaptop = await newConv({ computer: 'laptop' });
  let inbox = null;
  let events = await stream(onLaptop.id, 'please run make', {
    onApproval: async (d) => {
      assert.equal(d.computer, 'laptop');
      inbox = (await call('GET', '/api/approvals')).json.data;
      const r = await call('POST', `/api/approvals/${encodeURIComponent(inbox[0].id)}/decide`, { decision: 'always' });
      assert.equal(r.status, 200, r.text);
    },
  });
  assert.equal(inbox.length, 1);
  assert.equal(inbox[0].computer, 'laptop'); assert.equal(inbox[0].tool, 'pc_shell');
  assert.equal(ev(events, 'tool_result').data.ok, true);
  assert.deepEqual((await call('GET', '/api/settings')).json.auto_approve, ['pc_shell@laptop']);

  // Now the laptop runs without asking; the vps still asks.
  // (Refuse at once if it asks anyway, so a broken auto-approve fails here instead of hanging.)
  events = await stream(onLaptop.id, 'please run make test', { onApproval: (d) => call('POST', `/api/approvals/${encodeURIComponent(`conv:${onLaptop.id}:${d.call_id}`)}/decide`, { decision: 'refuse' }) });
  assert.equal(ev(events, 'tool_call').data.needs_approval, false);
  assert.equal(ev(events, 'approval_required'), undefined);
  const onVps = await newConv({ computer: 'vps' });
  events = await stream(onVps.id, 'please run make', {
    onApproval: async (d) => { assert.equal(d.computer, 'vps'); await call('POST', `/api/approvals/${encodeURIComponent(`conv:${onVps.id}:${d.call_id}`)}/decide`, { decision: 'refuse' }); },
  });
  assert.equal(ev(events, 'tool_call').data.needs_approval, true);
  assert.equal(pcs.vps.frames.length, 0, 'refused, so it did not run');

  // PATCH /api/settings keeps valid tool@computer entries and drops the rest.
  const s = await setSettings({ auto_approve: ['pc_shell@vps', 'pc_write_file', 'pc_read_file@vps', 'pc_shell@bad name', 'pc_shell@', 'nope@vps', 'pc_shell@vps'] });
  assert.deepEqual(s.json.auto_approve, ['pc_shell@vps', 'pc_write_file']);
});
