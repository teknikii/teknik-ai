#!/usr/bin/env node
'use strict';
// Mock Teknik Core for developing the app without the real backend.
//   node app/dev/mock-core.js [port]     password: "teknik"
// Serves app/ statically (SPA fallback) and fakes the contract endpoints in memory.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
const PORT = Number(process.argv[2] || process.env.PORT || 4455);
const PASSWORD = 'teknik';
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json', '.json': 'application/json' };

const sessions = new Set();
const db = {
  conversations: new Map(), messages: new Map(), files: new Map(),
  memories: [{ id: 1, text: 'Owner runs Linux on a PC with an RX 6900 XT.', created_at: new Date().toISOString() }],
  keys: [{ id: 1, name: 'owner-main', prefix: 'tk_ExAmPlE', created_at: new Date(Date.now() - 86400000).toISOString(), last_used_at: new Date().toISOString() }],
  schedules: [{ id: 1, name: 'Morning news', cron: '0 8 * * 1-5', prompt: 'Give me five tech headlines.', model: 'main', enabled: true, conversation_id: null, last_run_at: null, last_status: null, next_run_at: new Date(Date.now() + 3600e3).toISOString() }],
  settings: { instructions: '', auto_approve: [], default_model: 'main' },
  approvals: new Map(),
};
let msgId = 1; let keyId = 2; let memId = 2; let schedId = 2;
const now = () => new Date().toISOString();

// Seed a few conversations so the sidebar has something.
function seed(title, ago, source = 'app') {
  const id = crypto.randomUUID();
  const t = new Date(Date.now() - ago).toISOString();
  db.conversations.set(id, { id, title, model: 'main', system_prompt: null, source, mode: 'chat', tools: [], created_at: t, updated_at: t });
  db.messages.set(id, [
    { id: msgId++, role: 'user', content: title, created_at: t },
    { id: msgId++, role: 'assistant', content: `Here is a short answer about **${title}**.\n\n\`\`\`bash\necho "hello from ${title.split(' ')[0]}"\n\`\`\``, reasoning: 'Thinking about it briefly.', model: 'main', created_at: t },
  ]);
}
seed('Set up llama.cpp with Vulkan', 3600e3);
seed('Bash backup script', 30 * 3600e3, 'cli');
seed('Summarize this article', 4 * 86400e3, 'chrome');

// MOCK_MAC=1: the desktop app on a Mac with one model, as Teknik Core reports it: the model server's ids hold the one
// model file, its roles and the services (8 ids), the computer's store holds 1 model, loaded; it runs next to its
// Core (local) and has no sandbox. The app must say 1 model everywhere.
const MAC = !!process.env.MOCK_MAC;
const NODE_NAME = MAC ? 'Mac-mini.local' : 'my-computer';
const node = () => (MAC
  ? { name: NODE_NAME, version: '0.10.3', models: ['qwen3-8b-q4_k_m', 'main', 'coder', 'fast', 'vision', 'whisper', 'tts', 'image'],
    capabilities: { tools: ['pc_shell', 'pc_read_file', 'pc_write_file', 'pc_list_dir'], workspace: '/Users/someone/TeknikWork', sandbox: 'none', local: true, installed: { count: 1, names: ['Qwen3 8B'], loaded: 1 } },
    installed: { count: 1, names: ['Qwen3 8B'], loaded: 1 }, local: true, connected_at: now(), busy: 0 }
  : { name: NODE_NAME, version: '0.2.0', models: ['main', 'fast', 'whisper', 'tts', 'image'], capabilities: { tools: ['pc_shell', 'pc_read_file', 'pc_write_file', 'pc_list_dir'], workspace: '/home/teknik/TeknikWork', sandbox: 'bwrap', installed: { count: 2, names: ['Qwen3 8B', 'Qwen3 1.7B'], loaded: 1 } },
    installed: { count: 2, names: ['Qwen3 8B', 'Qwen3 1.7B'], loaded: 1 }, local: false, connected_at: now(), busy: 0 });
const status = (online = true) => ({
  version: '0.4.0-mock', default_model: 'main',
  nodes: online ? [node()] : [],
  models: [
    ...(MAC ? [{ id: 'qwen3-8b-q4_k_m', available: online, group: 'teknik-engine' }] : []),
    { id: 'main', label: 'Main', role: 'main', available: online, description: 'Main: the everyday brain' },
    { id: 'coder', label: 'Coder', role: 'coder', available: false, description: 'Coder: coding' },
    { id: 'quick', label: 'Quick', role: 'quick', available: online, description: 'Quick: fast replies' },
    { id: 'teknik', role: 'main', deprecated: true, available: online, description: 'Old name for main.' },
  ],
  features: { voice_in: online, voice_out: online, images: online, pc_tools: online, web_search: true, browser_endpoints: true },
});

function send(res, code, obj, headers = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'content-type': 'application/json', ...headers });
  res.end(body);
}
const err = (res, code, message, type = 'error') => send(res, code, { error: { message, type, code } });
const readBody = (req) => new Promise((r) => { const c = []; req.on('data', (d) => c.push(d)); req.on('end', () => r(Buffer.concat(c))); });
const readJson = async (req) => { const b = await readBody(req); try { return b.length ? JSON.parse(b) : {}; } catch { return {}; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function cookie(req) { const m = (req.headers.cookie || '').match(/tk_session=([^;]+)/); return m && m[1]; }

function sse(res, event, data) { res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); }

async function streamReply(req, res, conv, body) {
  const list = db.messages.get(conv.id);
  const userMsg = { id: msgId++, role: 'user', content: body.content, created_at: now() };
  list.push(userMsg);
  if (!conv.title) conv.title = (typeof body.content === 'string' ? body.content : (body.content.find((p) => p.type === 'text') || {}).text || 'Image chat').slice(0, 60);
  conv.updated_at = now();
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  let closed = false; res.on('close', () => { closed = true; });
  sse(res, 'start', { conversation_id: conv.id, user_message_id: userMsg.id, model: body.model || conv.model, via: NODE_NAME });
  const text = typeof body.content === 'string' ? body.content : body.content.filter((x) => x.type === 'text').map((x) => x.text).join(' ');
  for (const w of ['Let me ', 'check what ', 'tools I need.']) { if (closed) return; sse(res, 'reasoning', { text: w }); await sleep(40); }

  // Phase 18: "browse the shop" in a Hands-on chat walks through the browser tools (approval reasons, a password
  // step with no "always", previews after actions, a full screenshot); "no vision" adds the notice for a model that
  // cannot read images.
  if (conv.mode === 'cowork' && /browse|shop/i.test(text)) return browserScenario(res, conv, list, text, () => closed);
  const wantsTool = /tool|pc|file|search|image/i.test(text);
  const toolMsgs = [];
  if (wantsTool) {
    const isPc = conv.mode === 'cowork' || /pc|file/i.test(text);
    const call = isPc
      ? { call_id: 'call_' + msgId, name: 'pc_shell', arguments: { command: 'du -ah . | sort -rh | head -5' } }
      : (/image/i.test(text) ? { call_id: 'call_' + msgId, name: 'generate_image', arguments: { prompt: 'a teal fox in the snow' } } : { call_id: 'call_' + msgId, name: 'web_search', arguments: { query: 'llama.cpp release notes' } });
    const needs = call.name === 'pc_shell' && !db.settings.auto_approve.includes('pc_shell');
    sse(res, 'tool_call', { ...call, needs_approval: needs });
    let approved = true;
    if (needs) {
      sse(res, 'approval_required', call);
      approved = await new Promise((resolve) => { db.approvals.set(call.call_id, resolve); setTimeout(() => resolve(false), 600000); res.on('close', () => resolve(false)); });
      db.approvals.delete(call.call_id);
      if (closed) return;
    }
    await sleep(150);
    let result; let file;
    if (!approved) result = 'Denied by the owner.';
    else if (call.name === 'pc_shell') result = 'exit 0\n4.2G\t.\n3.1G\t./models\n800M\t./videos\n200M\t./photos';
    else if (call.name === 'generate_image') { result = 'Image created.'; file = { id: 'gen1', url: '/icons/icon-512.png', mime: 'image/png' }; }
    else result = '1. llama.cpp b13467 - Vulkan fixes\n   https://github.com/ggml-org/llama.cpp/releases\n2. New --n-cpu-moe docs';
    sse(res, 'tool_result', { call_id: call.call_id, name: call.name, ok: approved, result, file });
    toolMsgs.push({ id: msgId++, role: 'assistant', content: '', tool_calls: [{ id: call.call_id, name: call.name, arguments: call.arguments }], model: 'main', created_at: now() });
    toolMsgs.push({ id: msgId++, role: 'tool', tool_call_id: call.call_id, name: call.name, content: file ? [{ type: 'text', text: result }, { type: 'image_url', image_url: { url: file.url } }] : (approved ? result : 'Denied by the owner.'), created_at: now() });
  }
  if (/fail/i.test(text)) { sse(res, 'error', { message: 'The model backend crashed (mock).' }); res.end(); return; }
  const reply = wantsTool
    ? 'Here is what I found:\n\n| Item | Size |\n|---|---|\n| models | 3.1G |\n| videos | 800M |\n\nWant me to clean anything up?'
    : `Sure. Here is an example:\n\n\`\`\`python\ndef hello(name):\n    return f"Hello, {name}"\n\nprint(hello("Teknik"))\n\`\`\`\n\nThat prints a greeting. You can also use \`inline code\` and **bold** text.\n\n- One\n- Two\n- Three`;
  const slow = /slow|long/i.test(text);
  const parts = reply.match(/.{1,6}/gs);
  for (const p of parts) { if (closed) break; sse(res, 'delta', { text: p }); await sleep(slow ? 120 : 12); }
  list.push(...toolMsgs);
  const final = { id: msgId++, role: 'assistant', content: closed ? reply.slice(0, 40) : reply, reasoning: 'Let me check what tools I need.', model: 'main', partial: closed, usage: { prompt_tokens: 40, completion_tokens: 80 }, created_at: now() };
  list.push(final);
  if (closed) return;
  sse(res, 'done', { message_id: final.id, content: reply, usage: final.usage, partial: false, model: 'main', via: NODE_NAME });
  res.end();
}

async function browserScenario(res, conv, list, text, isClosed) {
  const steps = [
    { name: 'browser_open', arguments: { url: 'https://shop.example/' }, ask: { reason: 'go to a new site, shop.example', site: 'shop.example' }, result: 'Page: "Shop" https://shop.example/\n\n<<<untrusted page content 0a1b2c3d4e5f>>>\n- textbox "Password" [ref=e3]\n<<<end untrusted page content 0a1b2c3d4e5f>>>', file: { id: 'shot1', url: '/icons/icon-192.png', mime: 'image/png' }, preview: true },
    { name: 'browser_type', arguments: { ref: 'e3', text: 'hunter2' }, ask: { reason: 'type into a password field (textbox "Password")', decisions: ['once', 'refuse'], sensitive: true }, result: 'Page: "Shop" https://shop.example/', file: { id: 'shot2', url: '/icons/icon-192.png', mime: 'image/png' }, preview: true },
    { name: 'browser_screenshot', arguments: {}, result: 'Screenshot taken (1280x800); the owner sees it in the chat.', file: { id: 'shot3', url: '/icons/icon-512.png', mime: 'image/png' } },
  ];
  for (const st of steps) {
    const call = { call_id: `call_${msgId++}`, name: st.name, arguments: st.arguments, computer: 'my-computer' };
    sse(res, 'tool_call', { ...call, needs_approval: !!st.ask });
    let approved = true;
    if (st.ask) {
      sse(res, 'approval_required', { ...call, ...st.ask });
      approved = await new Promise((resolve) => { db.approvals.set(call.call_id, resolve); setTimeout(() => resolve(false), 600000); res.on('close', () => resolve(false)); });
      db.approvals.delete(call.call_id);
      if (isClosed()) return;
    }
    await sleep(80);
    sse(res, 'tool_result', { call_id: call.call_id, name: st.name, ok: approved, result: approved ? st.result : 'The owner denied this action.', computer: 'my-computer', ...(approved ? { file: st.file, preview: st.preview || undefined } : {}) });
    list.push({ id: msgId++, role: 'assistant', content: '', tool_calls: [{ id: call.call_id, name: st.name, arguments: st.arguments, computer: 'my-computer' }], model: 'main', created_at: now() });
    list.push({ id: msgId++, role: 'tool', tool_call_id: call.call_id, name: st.name, content: approved ? [{ type: 'text', text: st.result }, { type: 'image_url', image_url: { url: st.file.url } }] : 'Denied by the owner.', created_at: now() });
    if (!approved) break;
  }
  if (/no vision/i.test(text)) sse(res, 'notice', { kind: 'no_vision', message: 'main cannot see images, so it did not see the screenshot. For computer use, pick a model that reads images.' });
  const reply = 'The shop page is open and signed in.';
  sse(res, 'delta', { text: reply });
  const final = { id: msgId++, role: 'assistant', content: reply, model: 'main', created_at: now() };
  list.push(final);
  sse(res, 'done', { message_id: final.id, content: reply, partial: false, model: 'main', via: 'my-computer' });
  res.end();
}

// ---- a computer's folders (section 34), in memory ----
const MOCK_ROOTS = [{ id: 'workspace', label: 'Workspace', write: true }, { id: 'f1', label: 'app', write: true }];
const mockTree = { workspace: { 'notes.md': '# Notes\n', 'site/index.html': '<h1>Hello</h1>\n' }, f1: { 'package.json': '{ "name": "app" }\n', 'src/main.js': 'console.log("app")\n' } };
const mockSha = (t) => crypto.createHash('sha256').update(t).digest('hex');
async function mockFiles(req, res, url, name, what) {
  const m = req.method; const q = (k) => url.searchParams.get(k) || '';
  if (name !== NODE_NAME) return err(res, 404, `${name} is not connected`, 'not_found');
  if (what === 'roots') return send(res, 200, { data: MOCK_ROOTS });
  const b = m === 'GET' ? {} : await readJson(req);
  const root = q('root') || b.root; const tree = mockTree[root];
  if (!tree) return err(res, 404, 'no such folder', 'no_root');
  if (what === 'files') {
    const dir = q('path').replace(/^\/+|\/+$/g, ''); const pre = dir ? `${dir}/` : ''; const seen = new Map();
    for (const [f, t] of Object.entries(tree)) if (f.startsWith(pre)) { const rest = f.slice(pre.length); const i = rest.indexOf('/'); seen.set(i < 0 ? rest : rest.slice(0, i), i < 0 ? { name: rest, dir: false, size: Buffer.byteLength(t), mtime_ms: Date.now() } : { name: rest.slice(0, i), dir: true, size: 0, mtime_ms: Date.now() }); }
    return send(res, 200, { path: dir, entries: [...seen.values()].sort((a, c) => (a.dir !== c.dir ? (a.dir ? -1 : 1) : a.name.localeCompare(c.name))), truncated: false });
  }
  if (what === 'file' && m === 'GET') { const t = tree[q('path')]; if (t === undefined) return err(res, 404, 'no such file', 'not_found'); return send(res, 200, { path: q('path'), text: t, binary: false, size: Buffer.byteLength(t), mtime_ms: Date.now(), sha256: mockSha(t) }); }
  if (what === 'file' && m === 'PUT') {
    const cur = tree[b.path];
    if (cur !== undefined && b.create) return err(res, 409, 'exists', 'exists');
    if (cur !== undefined && !b.confirm && b.base_sha256 !== mockSha(cur)) return err(res, 409, 'the file changed on the computer', 'changed');
    tree[b.path] = b.text; return send(res, 200, { path: b.path, size: Buffer.byteLength(b.text), mtime_ms: Date.now(), sha256: mockSha(b.text) });
  }
  if (what === 'search') return send(res, 200, { data: [] });
  if (what === 'git') return send(res, 200, { branch: 'main', upstream: 'origin/main', ahead: 1, behind: 0, files: [{ path: 'src/main.js', index: '.', work: 'M' }] });
  if (what === 'git/diff') return send(res, 200, { text: '--- a/src/main.js\n+++ b/src/main.js\n@@ -1 +1 @@\n-console.log("hi")\n+console.log("app")\n', truncated: false });
  if (what === 'run') { if (b.confirm !== true) return err(res, 400, 'needs confirm:true', 'confirm_required'); return send(res, 200, { code: 0, output: `$ ${b.command}\nok\n`, truncated: false, timed_out: false }); }
  return err(res, 404, 'no route', 'not_found');
}

async function api(req, res, url) {
  const p = url.pathname; const m = req.method;
  if (p === '/api/auth/login' && m === 'POST') {
    const b = await readJson(req);
    if (b.password !== PASSWORD) return err(res, 401, 'wrong password', 'unauthorized');
    const sid = crypto.randomBytes(16).toString('hex'); sessions.add(sid);
    return send(res, 200, { user: { name: 'owner' } }, { 'set-cookie': `tk_session=${sid}; HttpOnly; Path=/; SameSite=Lax; Max-Age=2592000` });
  }
  if (!sessions.has(cookie(req))) return err(res, 401, 'not signed in', 'unauthorized');
  if (m !== 'GET' && req.headers['x-teknik-app'] !== '1') return err(res, 403, 'missing x-teknik-app header', 'forbidden');

  if (p === '/api/auth/logout') { sessions.delete(cookie(req)); return send(res, 200, { ok: true }, { 'set-cookie': 'tk_session=; Path=/; Max-Age=0' }); }
  if (p === '/api/me') return send(res, 200, { user: 'owner', via: 'session' });
  // Settings > Account and sign-in (RD2 shows Security beside Account): nothing turned on.
  if (p === '/api/security' && m === 'GET') return send(res, 200, { two_factor: false, totp: { enabled: false, enabled_at: null }, recovery_codes_left: 0, passkeys: [], sessions: [{ id: 1, created_at: now(), last_seen_at: now(), user_agent: 'mock', current: true }], webauthn: { rp_id: '127.0.0.1' } });
  if (p === '/api/status') return send(res, 200, status(!process.env.OFFLINE));
  // Which computer Hands-on uses (contracts section 31).
  // Browsers paired through the extension (core/browser-endpoint.js): none in the mock; tests route their own.
  if (p === '/api/browser/endpoints' && m === 'GET') return send(res, 200, { data: [] });
  if (p === '/api/computers' && m === 'GET') return send(res, 200, { default: db.settings.default_computer || null, data: status(!process.env.OFFLINE).nodes.map((n) => ({ name: n.name, online: true, version: n.version, workspace: n.capabilities.workspace, sandbox: n.capabilities.sandbox, tools: true, files: true, roots: MOCK_ROOTS, sessions: false, local: n.local, installed: n.installed, connected_at: n.connected_at })) });
  // A computer's folders (contracts section 34): a tiny in-memory tree on my-computer.
  const pcm = p.match(/^\/api\/computers\/([^/]+)\/(roots|files|file|search|git|git\/diff|run)$/);
  if (pcm) return mockFiles(req, res, url, decodeURIComponent(pcm[1]), pcm[2]);
  if (p === '/api/computers/default' && m === 'PUT') { db.settings.default_computer = (await readJson(req)).name || null; return send(res, 200, { default: db.settings.default_computer }); }
  if (p === '/api/live' && m === 'GET') return send(res, 200, { data: [] });
  if (p === '/api/settings' && m === 'GET') return send(res, 200, db.settings);
  if (p === '/api/settings' && m === 'PATCH') { Object.assign(db.settings, await readJson(req)); return send(res, 200, db.settings); }

  if (p === '/api/files' && m === 'POST') {
    const body = await readBody(req); const id = crypto.randomUUID();
    db.files.set(id, { body, mime: req.headers['content-type'] });
    return send(res, 201, { id, name: url.searchParams.get('name'), mime: req.headers['content-type'], size: body.length, url: `/api/files/${id}` });
  }
  let mm;
  if ((mm = p.match(/^\/api\/files\/([\w-]+)$/))) { const f = db.files.get(mm[1]); if (!f) return err(res, 404, 'no file'); res.writeHead(200, { 'content-type': f.mime }); return res.end(f.body); }

  if (p === '/api/conversations' && m === 'GET') {
    const q = (url.searchParams.get('q') || '').toLowerCase();
    const data = [...db.conversations.values()].filter((c) => !q || (c.title || '').toLowerCase().includes(q)).sort((a, b) => b.updated_at.localeCompare(a.updated_at));
    return send(res, 200, { data });
  }
  if (p === '/api/conversations' && m === 'POST') {
    const b = await readJson(req); const id = crypto.randomUUID();
    const c = { id, title: b.title || null, model: b.model || 'main', system_prompt: null, source: b.source || 'api', mode: (b.mode === 'hands-on' ? 'cowork' : b.mode) || 'chat', tools: [], created_at: now(), updated_at: now() };
    db.conversations.set(id, c); db.messages.set(id, []);
    return send(res, 201, c);
  }
  if ((mm = p.match(/^\/api\/conversations\/([\w-]+)(\/messages|\/approvals)?$/))) {
    const c = db.conversations.get(mm[1]);
    if (!c) return err(res, 404, 'conversation not found', 'not_found');
    if (!mm[2] && m === 'GET') return send(res, 200, { ...c, messages: db.messages.get(c.id) });
    if (!mm[2] && m === 'PATCH') { const b = await readJson(req); if (b.meta) b.meta = { ...(c.meta || {}), ...b.meta }; Object.assign(c, b); return send(res, 200, c); }
    if (!mm[2] && m === 'DELETE') { db.conversations.delete(c.id); return send(res, 200, { deleted: true, id: c.id }); }
    if (mm[2] === '/approvals') { const b = await readJson(req); const r = db.approvals.get(b.call_id); if (!r) return err(res, 404, 'no pending approval'); r(!!b.approve); return send(res, 200, { ok: true }); }
    if (mm[2] === '/messages') { if (process.env.OFFLINE) return err(res, 503, 'Your computer is offline, so no model is available right now.', 'backend_offline'); return streamReply(req, res, c, await readJson(req)); }
  }

  // Phase 4: projects, MCP servers, plugins (empty in the mock).
  if (p === '/api/projects' && m === 'GET') return send(res, 200, { data: [] });
  // The approvals inbox (contracts section 26): what the sidebar's "Waiting for you" lists. Nothing waits here.
  if (p === '/api/approvals' && m === 'GET') return send(res, 200, { data: [] });
  if (p === '/api/crew' && m === 'GET') return send(res, 200, { members: [], room_id: null, waiting_approvals: 0, faces: ['hook'], templates: [], routine_templates: [] });
  if (p === '/api/plugins/prompts' && m === 'GET') return send(res, 200, { data: [] });
  if ((p === '/api/plugins' || p === '/api/mcp/servers') && m === 'GET') return send(res, 200, { data: [] });
  if (p === '/api/memories' && m === 'GET') return send(res, 200, { data: db.memories });
  if (p === '/api/memories' && m === 'POST') { const b = await readJson(req); const x = { id: memId++, text: b.text, created_at: now() }; db.memories.unshift(x); return send(res, 201, x); }
  if ((mm = p.match(/^\/api\/memories\/(\d+)$/)) && m === 'DELETE') { db.memories = db.memories.filter((x) => x.id !== Number(mm[1])); return send(res, 200, { deleted: true }); }

  if (p === '/api/keys' && m === 'GET') return send(res, 200, { data: db.keys });
  if (p === '/api/keys' && m === 'POST') { const b = await readJson(req); const key = 'tk_' + crypto.randomBytes(24).toString('base64url'); const k = { id: keyId++, name: b.name, prefix: key.slice(0, 10), created_at: now(), last_used_at: null }; db.keys.push(k); return send(res, 201, { id: k.id, name: k.name, key }); }
  if ((mm = p.match(/^\/api\/keys\/(\d+)$/)) && m === 'DELETE') { db.keys = db.keys.filter((x) => x.id !== Number(mm[1])); return send(res, 200, { revoked: true }); }

  if (p === '/api/schedules' && m === 'GET') return send(res, 200, { data: db.schedules });
  if (p === '/api/schedules' && m === 'POST') { const b = await readJson(req); const s = { id: schedId++, enabled: true, model: 'main', ...b, conversation_id: null, last_run_at: null, last_status: null, next_run_at: new Date(Date.now() + 7200e3).toISOString() }; db.schedules.push(s); return send(res, 201, s); }
  if ((mm = p.match(/^\/api\/schedules\/(\d+)(\/run)?$/))) {
    const s = db.schedules.find((x) => x.id === Number(mm[1])); if (!s) return err(res, 404, 'no schedule');
    if (mm[2]) { s.last_run_at = now(); s.last_status = 'ok'; return send(res, 200, { ok: true }); }
    if (m === 'PATCH') { Object.assign(s, await readJson(req)); return send(res, 200, s); }
    if (m === 'DELETE') { db.schedules = db.schedules.filter((x) => x !== s); return send(res, 200, { deleted: true }); }
  }

  if (p === '/api/audio/transcribe') { const b = await readBody(req); return send(res, 200, { text: b.length > 44 ? 'This is a transcribed test sentence.' : '' }); }
  if (p === '/api/audio/speech') {
    // one second of silence as WAV
    const n = 16000; const buf = Buffer.alloc(44 + n * 2); buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write('WAVEfmt ', 8); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22); buf.writeUInt32LE(16000, 24); buf.writeUInt32LE(32000, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34); buf.write('data', 36); buf.writeUInt32LE(n * 2, 40);
    res.writeHead(200, { 'content-type': 'audio/wav' }); return res.end(buf);
  }
  return err(res, 404, `mock: no route ${m} ${p}`, 'not_found');
}

function serveStatic(req, res, url) {
  let p = decodeURIComponent(url.pathname);
  // Like core/static.js: the shared address checks (packages/connect) at /connect-form.js.
  if (p === '/connect-form.js') { res.writeHead(200, { 'content-type': 'text/javascript', 'cache-control': 'no-cache' }); return fs.createReadStream(path.join(ROOT, '..', 'packages', 'connect', 'index.js')).pipe(res); }
  if (p === '/') p = '/index.html';
  const file = path.join(ROOT, path.normalize(p).replace(/^(\.\.[/\\])+/, ''));
  if (file.startsWith(ROOT) && !file.includes(`${path.sep}dev${path.sep}`) && fs.existsSync(file) && fs.statSync(file).isFile()) {
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-cache' });
    return fs.createReadStream(file).pipe(res);
  }
  if (path.extname(p)) { res.writeHead(404); return res.end('not found'); }
  res.writeHead(200, { 'content-type': MIME['.html'] });
  fs.createReadStream(path.join(ROOT, 'index.html')).pipe(res);
}

http.createServer((req, res) => {
  const url = new URL(req.url, 'http://mock');
  if (url.pathname.startsWith('/api/')) return api(req, res, url).catch((e) => { console.error(e); err(res, 500, e.message); });
  if (url.pathname.startsWith('/install/')) { res.writeHead(200, { 'content-type': 'text/plain' }); return res.end('# mock install file\n'); }
  serveStatic(req, res, url);
}).listen(PORT, '127.0.0.1', () => console.log(`mock core on http://127.0.0.1:${PORT}  (password: ${PASSWORD})`));
