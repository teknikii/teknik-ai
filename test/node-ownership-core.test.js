'use strict';
// Node ownership beyond Hands-on (docs/contracts.md section 31, WP-R1b) against a real Core on in-memory PGlite, with
// two users and two fake computers dialling in over the node WebSocket: a user's stdio MCP servers start only on that
// user's own computer (never another user's, even when theirs is offline), and the owner's /api/engines lists and
// manages only the owner's own computers. The live .env is never read.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
process.env.TEKNIK_DB = 'pglite'; process.env.TEKNIK_PGLITE_DIR = 'memory://'; process.env.NODE_ENV = 'test';
process.env.TEKNIK_FILES_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-files-ownership-'));
process.env.TEKNIK_SECRET_KEY = crypto.randomBytes(32).toString('base64');
process.env.TEKNIK_ENV_FILE = path.join(os.tmpdir(), `teknik-ownership-no-env-${process.pid}`);
delete process.env.TEKNIK_OWNER; delete process.env.TEKNIK_PUBLIC_URL;

const WebSocket = require('ws');
const db = require('../core/db');
const auth = require('../core/auth');
const nodes = require('../core/nodes');
const dyntools = require('../core/dyntools');
const { createServer } = require('../core/server');

let core; let base; let laptopToken; let ownerKey; let bobKey; let ownerId; let bobId;
const pcs = {}; // name -> {ws, mcpStarts:[], admin:[]}

async function call(method, p, body, key = ownerKey) {
  const r = await fetch(base + p, { method, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: r.status, json, text };
}

// A fake computer: runs stdio MCP servers (answers initialize and tools/list) and Engine admin ops.
function startPc(name, token) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${base.replace('http', 'ws')}/node/connect`, { headers: { authorization: `Bearer ${token}` } });
    const pc = { ws, mcpStarts: [], admin: [] };
    ws.on('open', () => {
      ws.send(JSON.stringify({ t: 'hello', name, version: '9.9.9', models: [`${name}-model`], capabilities: { tools: ['pc_shell'], mcp: true, models_admin: true, admin_ops: ['models.list'] } }));
      setTimeout(() => resolve(pc), 150);
    });
    ws.on('error', reject);
    ws.on('message', (raw) => {
      const m = JSON.parse(raw);
      if (m.t === 'mcp_start') pc.mcpStarts.push(m);
      else if (m.t === 'mcp_msg') {
        const rpc = JSON.parse(m.data);
        if (rpc.id === undefined) return;
        const result = rpc.method === 'initialize' ? { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: `${name}-mcp`, version: '1' } }
          : rpc.method === 'tools/list' ? { tools: [{ name: `on_${name.replace(/\W/g, '_')}`, description: `runs on ${name}`, inputSchema: { type: 'object', properties: {} } }] } : {};
        ws.send(JSON.stringify({ t: 'mcp_msg', id: m.id, data: JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }) }));
      } else if (m.t === 'engine_admin') {
        pc.admin.push(m);
        ws.send(JSON.stringify({ t: 'engine_admin_result', id: m.id, ok: true, result: { models: [], computer: name } }));
      }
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
const stdioServer = (name) => ({ name, transport: 'stdio', command: 'my-mcp-server', args: ['--flag'], env: { SECRET_TOKEN: `secret-of-${name}` } });

test.before(async () => {
  await db.migrate();
  ownerKey = await auth.createApiKey('owner', 'ownership test');
  bobKey = await auth.createApiKey('bob', 'bob key');
  ownerId = String((await db.query("SELECT id FROM users WHERE name = 'owner'")).rows[0].id);
  bobId = String((await db.query("SELECT id FROM users WHERE name = 'bob'")).rows[0].id);
  core = createServer();
  await new Promise((r) => core.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${core.address().port}`;
  laptopToken = await auth.createNodeToken('laptop');
  await startPc('laptop', laptopToken); // the owner's
});
test.after(async () => {
  for (const n of Object.keys(pcs)) await stopPc(n);
  await require('../core/mcp/manager').closeAll();
  nodes.closeAll(); core.closeAllConnections?.(); core.close();
  await auth.stopRevokeListener().catch(() => {}); await db.pool.end();
});

test('pickMcpNode only ever picks the given user\'s own computer', () => {
  assert.equal(nodes.pickMcpNode(ownerId).name, 'laptop');
  assert.equal(nodes.pickMcpNode(bobId), null, 'bob owns no computer: none, not the owner\'s');
  assert.equal(nodes.pickMcpNode(), null, 'no user: none');
  assert.equal(nodes.pickMcpNode(null), null);
});

test('another user\'s stdio MCP server never starts on the owner\'s computer; it starts on their own once it is online', async () => {
  pcs.laptop.mcpStarts.length = 0;
  const created = await call('POST', '/api/mcp/servers', stdioServer('bob-tools'), bobKey);
  assert.equal(created.status, 201, created.text);
  assert.match(created.json.last_error || '', /offline/, 'bob\'s own computer is offline, so it does not run');
  assert.equal(pcs.laptop.mcpStarts.length, 0, 'nothing was started on the owner\'s computer');
  assert.ok(!(await dyntools.forUser(bobId)).some((t) => t.source && t.source.kind === 'mcp'), 'no MCP tools for bob while his computer is offline');

  await startPc('bob-pc', await auth.createNodeToken('bob-pc', bobId));
  const refreshed = await call('POST', `/api/mcp/servers/${created.json.id}/refresh`, {}, bobKey);
  assert.equal(refreshed.status, 200, refreshed.text);
  assert.equal(pcs['bob-pc'].mcpStarts.length, 1, 'started on bob\'s own computer');
  assert.equal(pcs['bob-pc'].mcpStarts[0].env.SECRET_TOKEN, 'secret-of-bob-tools');
  assert.equal(pcs.laptop.mcpStarts.length, 0, 'still nothing on the owner\'s computer');
  assert.deepEqual((refreshed.json.tools || []).map((t) => t.name), ['on_bob_pc']);
  await stopPc('bob-pc');
});

test('the owner\'s stdio MCP server starts on the owner\'s computer, not on another user\'s', async () => {
  // Bob's computer connects first, so "the first computer that runs MCP" would be his.
  await stopPc('laptop');
  await startPc('bob-pc', await auth.createNodeToken('bob-pc-2', bobId));
  await startPc('laptop', laptopToken);
  const created = await call('POST', '/api/mcp/servers', stdioServer('owner-tools'));
  assert.equal(created.status, 201, created.text);
  assert.equal(pcs.laptop.mcpStarts.length, 1);
  assert.equal(pcs['bob-pc'].mcpStarts.length, 0, 'the owner\'s secrets never reach bob\'s computer');
  await stopPc('bob-pc');
});

test('/api/engines lists and manages only the owner\'s own computers', async () => {
  await startPc('bob-pc', await auth.createNodeToken('bob-pc-3', bobId));
  const list = await call('GET', '/api/engines');
  assert.equal(list.status, 200, list.text);
  assert.deepEqual(list.json.data.map((e) => e.name), ['laptop']);
  const theirs = await call('GET', '/api/engines/bob-pc/models');
  assert.equal(theirs.status, 404, theirs.text);
  assert.equal(pcs['bob-pc'].admin.length, 0, 'no admin op reached bob\'s computer');
  const mine = await call('GET', '/api/engines/laptop/models');
  assert.equal(mine.status, 200, mine.text);
  assert.equal(mine.json.computer, 'laptop');
  assert.equal((await call('GET', '/api/engines', undefined, bobKey)).status, 403, 'other users still get 403');
  await stopPc('bob-pc');
});
