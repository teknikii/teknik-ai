'use strict';
// Phase 4 core: MCP servers (Streamable HTTP + stdio on the PC through teknik-node), plugins
// (own endpoint + templated request), Projects. A fake home PC (in-process WebSocket) plays the
// model and hosts stdio MCP servers with the real teknik-node MCP host.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const fs = require('fs');
const os = require('os');
const http = require('http');
const crypto = require('crypto');
const WebSocket = require('ws');

const envFile = fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8');
process.env.DATABASE_URL = envFile.match(/DATABASE_URL=(.*)/)[1].replace(/\/teknik_ai$/, '/teknik_ai_test_p4');
process.env.NODE_ENV = 'test';
process.env.TEKNIK_SECRET_KEY = crypto.randomBytes(32).toString('base64');
process.env.TEKNIK_FILES_DIR = path.join(os.tmpdir(), `teknik-files-p4-${process.pid}`);

const db = require('../core/db');
const auth = require('../core/auth');
const tools = require('../core/tools');
const { createServer } = require('../core/server');
const { createMcpHost } = require('../node/teknik-node.js');
const converter = require('../plugins/examples/unit-converter/server.js');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const listen = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));
let core, base, key, fakePc, mcpHostRef;
let mcpHttp, mcpHttpBase, convPort, tmplSrv, tmplBase;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-p4-'));
const seen = { model: [], mcp: [], mcpHeaders: [], tmpl: [] };

// ---------- the fake model on the fake PC ----------
function lastUser(msgs) {
  const u = [...msgs].reverse().find((m) => m.role === 'user');
  return !u ? '' : typeof u.content === 'string' ? u.content : u.content.filter((p) => p.type === 'text').map((p) => p.text).join(' ');
}
function reply(body) {
  seen.model.push(body);
  const last = body.messages.at(-1);
  if (last.role === 'tool') return { text: `Finished: ${String(last.content).slice(0, 80)}` };
  const t = lastUser(body.messages);
  const call = (name, args) => ({ tool: { id: `call_${seen.model.length}`, name, args: JSON.stringify(args) } });
  if (t.startsWith('mcp http')) return call('mcp__http-tools__echo', { text: 'hi there' });
  if (t.startsWith('mcp sse')) return call('mcp__http-tools__sse_echo', { text: 'streamed' });
  if (t.startsWith('mcp stdio')) return call('mcp__stdio-tools__add', { a: 2, b: 3 });
  if (t.startsWith('plugin convert')) return call('plugin__unit-converter__convert', { value: 100, from: 'f', to: 'c' });
  if (t.startsWith('plugin template')) return call('plugin__lookup__find', { q: 'blue whale & co' });
  return { text: 'Hello there' };
}
function sse(r) {
  const ev = [];
  if (r.tool) ev.push({ choices: [{ delta: { tool_calls: [{ index: 0, id: r.tool.id, type: 'function', function: { name: r.tool.name, arguments: r.tool.args } }] } }] });
  else ev.push({ choices: [{ delta: { content: r.text } }] });
  return ev.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('') + 'data: [DONE]\n\n';
}

function startFakePc(token) {
  return new Promise((resolve) => {
    const ws = new WebSocket(base.replace('http', 'ws') + '/node/connect', { headers: { authorization: `Bearer ${token}` } });
    const send = (m) => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m)); };
    const host = createMcpHost(send, TMP);
    mcpHostRef = host;
    ws.on('open', () => {
      send({ t: 'hello', name: 'fake-pc', version: 'test', models: ['main'], capabilities: { tools: [], workspace: TMP, sandbox: 'none', mcp: true } });
      setTimeout(resolve, 100);
    });
    ws.on('message', (raw) => {
      const m = JSON.parse(raw);
      if (m.t === 'mcp_start') return host.start(m);
      if (m.t === 'mcp_msg') return host.message(m);
      if (m.t === 'mcp_stop') return host.stop(m.id);
      if (m.t !== 'req') return;
      const body = JSON.parse(Buffer.from(m.body, 'base64'));
      send({ t: 'head', id: m.id, status: 200, headers: { 'content-type': 'text/event-stream' } });
      send({ t: 'chunk', id: m.id, data: Buffer.from(sse(reply(body))).toString('base64') });
      send({ t: 'end', id: m.id });
    });
    ws.on('close', () => host.stopAll());
    fakePc = ws;
  });
}

// ---------- a Streamable HTTP MCP server ----------
function mcpHttpServer() {
  return http.createServer((req, res) => {
    let raw = ''; req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      if (req.method === 'DELETE') { res.writeHead(200); return res.end(); }
      seen.mcpHeaders.push(req.headers);
      const m = JSON.parse(raw); seen.mcp.push(m);
      if (m.id === undefined) { res.writeHead(202); return res.end(); }
      const ok = (result, extra = {}) => { res.writeHead(200, { 'content-type': 'application/json', ...extra }); res.end(JSON.stringify({ jsonrpc: '2.0', id: m.id, result })); };
      if (m.method === 'initialize') return ok({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'mock-http', version: '1' } }, { 'mcp-session-id': 'sess-123' });
      if (m.method === 'tools/list') return ok({ tools: [
        { name: 'echo', description: 'Echo text back', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } },
        { name: 'sse_echo', description: 'Echo over SSE', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } },
        { name: 'danger', description: 'Never offered once disabled', inputSchema: { type: 'object', properties: {} } },
      ] });
      if (m.method === 'tools/call' && m.params.name === 'sse_echo') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: { progress: 1 } })}\n\n`);
        res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: `sse: ${m.params.arguments.text}` }] } })}\n\n`);
        return;
      }
      if (m.method === 'tools/call') return ok({ content: [{ type: 'text', text: `echo: ${m.params.arguments.text}` }] });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'no' } }));
    });
  });
}

// ---------- a stdio MCP server script (spawned by the real teknik-node MCP host) ----------
const STDIO_SCRIPT = path.join(TMP, 'stdio-mcp.js');
fs.writeFileSync(STDIO_SCRIPT, `
const rl = require('readline').createInterface({ input: process.stdin });
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
rl.on('line', (line) => {
  const m = JSON.parse(line);
  if (m.id === undefined) return;
  if (m.method === 'initialize') return out({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'stdio-mock', version: '1' } } });
  if (m.method === 'tools/list') return out({ jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'add', description: 'Add two numbers (env ' + (process.env.MOCK_TAG || '') + ')', inputSchema: { type: 'object', properties: { a: { type: 'number' }, b: { type: 'number' } } } }] } });
  if (m.method === 'tools/call') return out({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: 'sum=' + (m.params.arguments.a + m.params.arguments.b) + ' cwd=' + process.cwd() }] } });
  out({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'no' } });
});
`);

async function call(method, p, body, k = key) {
  const r = await fetch(base + p, { method, headers: { authorization: `Bearer ${k}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* sse */ }
  return { status: r.status, json, text };
}
const events = (text) => text.split('\n\n').filter(Boolean).map((b) => ({ ev: b.match(/^event: (\w+)/)[1], data: JSON.parse(b.split('\ndata: ')[1]) }));
async function streamSend(convId, content, onEvent) {
  const r = await fetch(`${base}/api/conversations/${convId}/messages`, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify({ content }) });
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
const offered = () => (seen.model.at(-1).tools || []).map((t) => t.function.name);

test.before(async () => {
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await db.migrate();
  tools._setSearchOk(false);
  key = await auth.createApiKey('owner', 'test');
  // Permission modes: new chats default to Auto; these checks are about approvals as Ask mode (today's behaviour) makes them.
  await require('../core/settings').patch((await db.query("SELECT id FROM users WHERE name = 'owner'")).rows[0].id, { permissions: { default_mode: 'ask' } });
  core = createServer(); base = `http://127.0.0.1:${await listen(core)}`;
  mcpHttp = mcpHttpServer(); mcpHttpBase = `http://127.0.0.1:${await listen(mcpHttp)}/mcp`;
  convPort = await listen(converter.server);
  tmplSrv = http.createServer((req, res) => {
    if (req.url.endsWith('teknik-plugin.json')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ id: 'lookup', name: 'Lookup', version: '2.0.0', description: 'template tool',
        settings: { fields: [{ key: 'token', label: 'Token', secret: true, required: true }] },
        prompts: [{ name: 'find', title: 'Find something', prompt: 'Find: ' }],
        tools: [{ name: 'find', description: 'find', parameters: { type: 'object', properties: { q: { type: 'string' } } },
          request: { method: 'GET', url: '/search?q={{args.q}}', headers: { authorization: 'Bearer {{settings.token}}' } } }] }));
    }
    seen.tmpl.push({ url: req.url, auth: req.headers.authorization });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ hits: [decodeURIComponent(req.url.split('q=')[1])] }));
  });
  tmplBase = `http://127.0.0.1:${await listen(tmplSrv)}`;
  await startFakePc(await auth.createNodeToken('fake-pc'));
});
test.after(async () => {
  try { fakePc.close(); } catch { /* */ }
  await require('../core/mcp/manager').closeAll();
  core.closeAllConnections?.(); core.close(); mcpHttp.close(); converter.server.close(); tmplSrv.close();
  await db.pool.end();
  fs.rmSync(TMP, { recursive: true, force: true });
});

// ---------------- MCP over HTTP ----------------
let httpServer;
test('MCP http: add a server, secrets stay encrypted, tools are listed', async () => {
  const r = await call('POST', '/api/mcp/servers', { name: 'HTTP Tools', transport: 'http', url: mcpHttpBase, headers: { Authorization: 'Bearer very-secret-mcp-token' } });
  assert.equal(r.status, 201, r.text);
  httpServer = r.json;
  assert.equal(httpServer.slug, 'http-tools');
  assert.deepEqual(httpServer.header_names, ['Authorization']);
  assert.ok(!r.text.includes('very-secret-mcp-token'), 'secret never returned');
  assert.deepEqual(httpServer.tools.map((t) => t.name), ['echo', 'sse_echo', 'danger']);
  assert.equal(httpServer.last_error, null);
  const row = (await db.query('SELECT * FROM mcp_servers WHERE id = $1', [httpServer.id])).rows[0];
  assert.ok(!JSON.stringify(row).includes('very-secret-mcp-token'), 'DB row never has the plain secret');
  assert.equal(seen.mcpHeaders.at(-1).authorization, 'Bearer very-secret-mcp-token');
  assert.ok(seen.mcp.some((m) => m.method === 'notifications/initialized'));
  // after initialize, the session id is sent back
  assert.equal(seen.mcpHeaders.at(-1)['mcp-session-id'], 'sess-123');
});

test('MCP http: tool needs approval by default; approve runs it, deny never reaches the server', async () => {
  const c = await call('POST', '/api/conversations', {});
  const before = seen.mcp.filter((m) => m.method === 'tools/call').length;
  const ev = await streamSend(c.json.id, 'mcp http please', async (e) => {
    if (e.ev === 'approval_required') {
      assert.equal(seen.mcp.filter((m) => m.method === 'tools/call').length, before, 'nothing ran before approval');
      await call('POST', `/api/conversations/${c.json.id}/approvals`, { call_id: e.data.call_id, approve: true });
    }
  });
  assert.deepEqual(ev.map((e) => e.ev).filter((e) => e !== 'delta'), ['start', 'tool_call', 'approval_required', 'tool_result', 'done']);
  assert.deepEqual(ev.find((e) => e.ev === 'tool_call').data.source, { kind: 'mcp', server: 'HTTP Tools', tool: 'echo' });
  const tr = ev.find((e) => e.ev === 'tool_result').data;
  assert.equal(tr.ok, true); assert.equal(tr.result, 'echo: hi there');
  assert.ok(offered().includes('mcp__http-tools__echo'));
  const c2 = await call('POST', '/api/conversations', {});
  const n = seen.mcp.filter((m) => m.method === 'tools/call').length;
  const ev2 = await streamSend(c2.json.id, 'mcp http again', async (e) => {
    if (e.ev === 'approval_required') await call('POST', `/api/conversations/${c2.json.id}/approvals`, { call_id: e.data.call_id, approve: false });
  });
  assert.equal(seen.mcp.filter((m) => m.method === 'tools/call').length, n, 'denied call never reached the MCP server');
  assert.match(ev2.find((e) => e.ev === 'tool_result').data.result, /denied/);
});

test('MCP http: auto tools skip approval, disabled tools are not offered, SSE replies work', async () => {
  const p = await call('PATCH', `/api/mcp/servers/${httpServer.id}`, { tools: { sse_echo: { auto: true }, danger: { enabled: false } } });
  assert.equal(p.status, 200);
  assert.equal(p.json.tools.find((t) => t.name === 'danger').enabled, false);
  const c = await call('POST', '/api/conversations', {});
  const ev = events((await call('POST', `/api/conversations/${c.json.id}/messages`, { content: 'mcp sse now' })).text);
  assert.ok(!ev.some((e) => e.ev === 'approval_required'));
  assert.equal(ev.find((e) => e.ev === 'tool_result').data.result, 'sse: streamed');
  assert.ok(!offered().includes('mcp__http-tools__danger'));
  // a disabled server offers nothing
  await call('PATCH', `/api/mcp/servers/${httpServer.id}`, { enabled: false });
  await call('POST', `/api/conversations/${c.json.id}/messages`, { content: 'hello', stream: false });
  assert.ok(!offered().some((n) => n.startsWith('mcp__http-tools__')));
  await call('PATCH', `/api/mcp/servers/${httpServer.id}`, { enabled: true });
});

test('MCP http: a dead server reports a clear error instead of crashing', async () => {
  const r = await call('POST', '/api/mcp/servers', { name: 'Dead', transport: 'http', url: 'http://127.0.0.1:9/mcp' });
  assert.equal(r.status, 201);
  assert.match(r.json.last_error, /ECONNREFUSED|fetch failed|connect/i);
  assert.deepEqual(r.json.tools, []);
  assert.equal((await call('DELETE', `/api/mcp/servers/${r.json.id}`)).status, 200);
  assert.equal((await call('POST', '/api/mcp/servers', { name: 'x', transport: 'ftp' })).status, 400);
  assert.equal((await call('POST', '/api/mcp/servers', { name: 'x', transport: 'stdio' })).status, 400, 'stdio needs a command');
});

// ---------------- MCP over stdio on the PC ----------------
test('MCP stdio: runs on the home PC through teknik-node, env passed, cwd is the workspace', async () => {
  const r = await call('POST', '/api/mcp/servers', { name: 'Stdio Tools', transport: 'stdio', command: process.execPath, args: [STDIO_SCRIPT], env: { MOCK_TAG: 'from-core' } });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.last_error, null, r.json.last_error);
  assert.deepEqual(r.json.env_names, ['MOCK_TAG']);
  assert.match(r.json.tools[0].description, /env from-core/);
  await call('PATCH', `/api/mcp/servers/${r.json.id}`, { tools: { add: { auto: true } } });
  const c = await call('POST', '/api/conversations', {});
  const ev = events((await call('POST', `/api/conversations/${c.json.id}/messages`, { content: 'mcp stdio add' })).text);
  const tr = ev.find((e) => e.ev === 'tool_result').data;
  assert.equal(tr.ok, true);
  assert.equal(tr.result, `sum=5 cwd=${fs.realpathSync(TMP)}`);
  assert.ok(mcpHostRef.procs.size >= 1, 'the process runs on the PC side');
  assert.equal((await call('DELETE', `/api/mcp/servers/${r.json.id}`)).status, 200);
  await sleep(300);
  assert.equal(mcpHostRef.procs.size, 0, 'deleting the server stops the process on the PC');
});

// ---------------- plugins ----------------
let convPlugin;
test('plugins: install from a folder, read-only tool runs without approval, settings apply', async () => {
  const dir = path.join(TMP, 'conv-plugin'); fs.mkdirSync(dir);
  const m = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'plugins/examples/unit-converter/teknik-plugin.json'), 'utf8'));
  m.base_url = `http://127.0.0.1:${convPort}/`;
  fs.writeFileSync(path.join(dir, 'teknik-plugin.json'), JSON.stringify(m));
  const r = await call('POST', '/api/plugins', { path: dir });
  assert.equal(r.status, 201, r.text);
  convPlugin = r.json;
  assert.equal(convPlugin.slug, 'unit-converter');
  const c = await call('POST', '/api/conversations', {});
  let ev = events((await call('POST', `/api/conversations/${c.json.id}/messages`, { content: 'plugin convert' })).text);
  assert.ok(!ev.some((e) => e.ev === 'approval_required'), 'read_only tool needs no approval');
  assert.match(ev.find((e) => e.ev === 'tool_result').data.result, /^100 f = 37\.7778 c/);
  await call('PATCH', `/api/plugins/${convPlugin.id}`, { settings: { decimals: 1 } });
  ev = events((await call('POST', `/api/conversations/${c.json.id}/messages`, { content: 'plugin convert again' })).text);
  assert.match(ev.find((e) => e.ev === 'tool_result').data.result, /^100 f = 37\.8 c/);
  const pr = await call('GET', '/api/plugins/prompts');
  assert.ok(pr.json.data.some((p) => p.plugin === 'unit-converter' && p.name === 'convert'));
  await call('PATCH', `/api/plugins/${convPlugin.id}`, { enabled: false });
  await call('POST', `/api/conversations/${c.json.id}/messages`, { content: 'hello', stream: false });
  assert.ok(!offered().includes('plugin__unit-converter__convert'));
  assert.ok(!(await call('GET', '/api/plugins/prompts')).json.data.some((p) => p.plugin === 'unit-converter'));
});

test('plugins: install from a URL, templated request, secret settings encrypted and required', async () => {
  const r = await call('POST', '/api/plugins', { url: `${tmplBase}/plugins/lookup/` });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.base_url, `${tmplBase}/plugins/lookup/`);
  const c = await call('POST', '/api/conversations', {});
  // required setting missing: approval then a clear message
  let ev = await streamSend(c.json.id, 'plugin template', async (e) => { if (e.ev === 'approval_required') await call('POST', `/api/conversations/${c.json.id}/approvals`, { call_id: e.data.call_id, approve: true }); });
  assert.match(ev.find((e) => e.ev === 'tool_result').data.result, /needs Token in Settings/);
  const p = await call('PATCH', `/api/plugins/${r.json.id}`, { settings: { token: 'tok-ABC-123' }, tools: { find: { auto: true } } });
  assert.ok(!JSON.stringify(p.json).includes('tok-ABC-123'), 'secret setting never returned');
  assert.equal(p.json.settings[0].has_value, true);
  const row = (await db.query('SELECT * FROM plugins WHERE id = $1', [r.json.id])).rows[0];
  assert.ok(!JSON.stringify(row).includes('tok-ABC-123'));
  ev = events((await call('POST', `/api/conversations/${c.json.id}/messages`, { content: 'plugin template' })).text);
  assert.match(ev.find((e) => e.ev === 'tool_result').data.result, /blue whale & co/);
  const hit = seen.tmpl.at(-1);
  assert.equal(hit.url, '/plugins/lookup/search?q=blue%20whale%20%26%20co', 'arguments are URL-encoded into the template');
  assert.equal(hit.auth, 'Bearer tok-ABC-123');
});

test('plugins: bad manifests are rejected with a clear message', async () => {
  const dir = path.join(TMP, 'bad'); fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'teknik-plugin.json'), JSON.stringify({ id: 'Bad Id!', name: 'x', tools: [] }));
  const r = await call('POST', '/api/plugins', { path: dir });
  assert.equal(r.status, 400); assert.match(r.json.error.message, /id/);
  assert.equal((await call('POST', '/api/plugins', { path: '/etc/passwd' })).status, 400, 'only teknik-plugin.json files are read');
  assert.equal((await call('POST', '/api/plugins', {})).status, 400);
});

// ---------------- projects ----------------
test('projects: instructions and text files reach the system prompt; images are listed', async () => {
  const p = await call('POST', '/api/projects', { name: 'Garden', instructions: 'Always answer as a gardener.' });
  assert.equal(p.status, 201);
  const up = async (name, mime, data) => (await fetch(`${base}/api/files?name=${name}`, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': mime }, body: data })).json();
  const notes = await up('notes.md', 'text/markdown', Buffer.from('# Beds\nTomatoes go in bed 3.'));
  const img = await up('plot.png', 'image/png', Buffer.from('PNG'));
  assert.equal((await call('POST', `/api/projects/${p.json.id}/files`, { file_id: notes.id })).status, 201);
  const f2 = await call('POST', `/api/projects/${p.json.id}/files`, { file_id: img.id });
  assert.deepEqual(f2.json.files.map((f) => f.kind), ['text', 'image']);
  const c = await call('POST', '/api/conversations', { project_id: p.json.id });
  assert.equal(c.json.project_id, p.json.id);
  await call('POST', `/api/conversations/${c.json.id}/messages`, { content: 'hello', stream: false });
  const sys = seen.model.at(-1).messages[0].content;
  assert.match(sys, /part of the project "Garden"/);
  assert.match(sys, /Always answer as a gardener\./);
  assert.match(sys, /<project_file name="notes.md">\n# Beds\nTomatoes go in bed 3\./);
  assert.match(sys, /images the owner can attach to a message: plot\.png/);
  const g = await call('GET', `/api/projects/${p.json.id}`);
  assert.deepEqual(g.json.conversations.map((x) => x.id), [c.json.id]);
  const list = await call('GET', '/api/projects');
  assert.equal(list.json.data[0].chat_count, 1); assert.equal(list.json.data[0].file_count, 2);
  assert.ok((await call('GET', `/api/conversations?project_id=${p.json.id}`)).json.data.every((x) => x.project_id === p.json.id));
  assert.ok((await call('GET', '/api/conversations?project_id=none')).json.data.every((x) => x.project_id === null));
  // moving a chat out of the project
  const moved = await call('PATCH', `/api/conversations/${c.json.id}`, { project_id: null });
  assert.equal(moved.json.project_id, null);
  await call('PATCH', `/api/conversations/${c.json.id}`, { project_id: p.json.id });
  // removing a file, renaming, deleting the project keeps its chats
  assert.equal((await call('DELETE', `/api/projects/${p.json.id}/files/${img.id}`)).json.files.length, 1);
  assert.equal((await call('PATCH', `/api/projects/${p.json.id}`, { name: 'Allotment' })).json.name, 'Allotment');
  assert.equal((await call('DELETE', `/api/projects/${p.json.id}`)).status, 200);
  const after = await call('GET', `/api/conversations/${c.json.id}`);
  assert.equal(after.status, 200); assert.equal(after.json.project_id, null);
});

test('projects: other users cannot see or use them', async () => {
  const p = await call('POST', '/api/projects', { name: 'Private' });
  const other = await auth.createApiKey('someone-else', 'k');
  assert.equal((await call('GET', `/api/projects/${p.json.id}`, undefined, other)).status, 404);
  assert.equal((await call('POST', '/api/conversations', { project_id: p.json.id }, other)).status, 404);
  assert.equal((await call('GET', '/api/projects', undefined, other)).json.data.length, 0);
  assert.equal((await call('GET', '/api/mcp/servers', undefined, other)).json.data.length, 0);
  assert.equal((await call('GET', '/api/plugins', undefined, other)).json.data.length, 0);
  assert.equal((await call('POST', '/api/projects', { name: '' })).status, 400);
});

test('MCP stdio tools disappear when the PC goes offline', async () => {
  const r = await call('POST', '/api/mcp/servers', { name: 'Stdio Two', transport: 'stdio', command: process.execPath, args: [STDIO_SCRIPT] });
  assert.equal(r.json.tools.length, 1);
  fakePc.close();
  await sleep(300);
  const c = await call('POST', '/api/conversations', {});
  const res = await call('POST', `/api/conversations/${c.json.id}/messages`, { content: 'hello', stream: false });
  assert.equal(res.status, 503, 'no PC, no model here');
  assert.equal(mcpHostRef.procs.size, 0, 'PC-side MCP processes stop when the link drops');
});
