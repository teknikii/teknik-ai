'use strict';
// The `teknik` command's feature pages (WP-T2b) against a test Teknik Core: memory, projects (with file upload and
// download), schedules (run --wait), Crew (hire, talk with approvals, the room, notes, routines, the Morning brief,
// the task board, triggers), connectors (IMAP, Google OAuth through a fake provider with the command waiting for the
// sign-in, watch settings, push) and tools (a real MCP server over HTTP, a plugin from a folder, quick prompts, a
// direct tool run). Every action is run with --json; human output is checked where it matters.
// Database: its own in-memory PGlite, so no Postgres server or shared test database is touched.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const fs = require('fs');
const os = require('os');
const http = require('http');
const crypto = require('crypto');
const { Readable } = require('stream');

process.env.TEKNIK_ENV_FILE = path.join(os.tmpdir(), `teknik-no-env-${process.pid}`);
process.env.TEKNIK_DB = 'pglite'; process.env.TEKNIK_PGLITE_DIR = 'memory://'; process.env.NODE_ENV = 'test';
process.env.TEKNIK_FILES_DIR = path.join(os.tmpdir(), `teknik-files-cli-features-${process.pid}`);
process.env.TEKNIK_SECRET_KEY = crypto.randomBytes(32).toString('base64');
process.env.GOOGLE_CLIENT_ID = 'test-client'; process.env.GOOGLE_CLIENT_SECRET = 'test-secret';
delete process.env.MS_CLIENT_ID; delete process.env.MS_CLIENT_SECRET;

const ROOT = path.join(__dirname, '..');
const { main } = require('../packages/cli/router');
const { Config } = require('../packages/cli/config');

let db; let auth; let tools;
let core; let base; let key; let mock; let mockBase; let mcp; let mcpBase; let oauthFake; let oauthBase;
const mcpSeen = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- scriptable model (as in test/crew-core.test.js) ----------
function lastUserText(msgs) {
  const u = [...msgs].reverse().find((m) => m.role === 'user');
  if (!u) return '';
  return typeof u.content === 'string' ? u.content : u.content.filter((p) => p.type === 'text').map((p) => p.text).join(' ');
}
function whoAmI(msgs) { const m = String(msgs[0].content).match(/In this conversation you are ([^,.\n]+)/); return m ? m[1].trim() : 'Teknik'; }
function reply(body) {
  const msgs = body.messages; const me = whoAmI(msgs); const last = msgs.at(-1);
  if (last.role === 'tool') return { text: `${me} done: ${String(last.content).slice(0, 80)}` };
  const t = lastUserText(msgs); let m;
  if ((m = t.match(/#shell (.+)$/m))) return { tool: { name: 'pc_shell', args: { command: m[1] } } };
  return { text: `I am ${me}. You said: ${t.slice(0, 200)}` };
}
function sseOf(r) {
  const ev = [];
  if (r.tool) ev.push({ choices: [{ delta: { tool_calls: [{ index: 0, id: `call_${crypto.randomUUID().slice(0, 8)}`, type: 'function', function: { name: r.tool.name, arguments: JSON.stringify(r.tool.args) } }] } }] });
  else for (const w of r.text.match(/[\s\S]{1,12}/g) || ['']) ev.push({ choices: [{ delta: { content: w } }] });
  ev.push({ choices: [], usage: { prompt_tokens: 3, completion_tokens: 2 } });
  return ev.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('') + 'data: [DONE]\n\n';
}
function listen(server) { return new Promise((r) => server.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${server.address().port}`))); }
function readBody(req) { return new Promise((r) => { let s = ''; req.on('data', (c) => { s += c; }); req.on('end', () => r(s)); }); }

// ---------- a small MCP server (Streamable HTTP, JSON replies) ----------
async function mcpHandler(req, res) {
  const body = JSON.parse((await readBody(req)) || '{}');
  mcpSeen.push({ auth: req.headers.authorization || null, method: body.method });
  if (body.id === undefined) { res.writeHead(202); return res.end(); }
  const out = (result) => { res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'sess-1' }); res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result })); };
  if (body.method === 'initialize') return out({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'test-mcp', version: '1.0.0' } });
  if (body.method === 'tools/list') {
    return out({ tools: [
      { name: 'echo', description: 'Says it back', inputSchema: { type: 'object', properties: { text: { type: 'string' } } }, annotations: { readOnlyHint: true } },
      { name: 'wipe', description: 'Deletes things', inputSchema: { type: 'object', properties: {} } },
    ] });
  }
  return out({});
}

// ---------- fake Google sign-in (token and userinfo endpoints) ----------
async function oauthHandler(req, res) {
  await readBody(req);
  res.writeHead(200, { 'content-type': 'application/json' });
  if (req.url.startsWith('/token')) return res.end(JSON.stringify({ access_token: 'at-1', refresh_token: 'rt-1', expires_in: 3600, token_type: 'Bearer' }));
  if (req.url.startsWith('/userinfo')) return res.end(JSON.stringify({ email: 'owner@example.test' }));
  res.end('{}');
}

function tmpDirs() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-cli-features-'));
  return { config: path.join(d, 'config'), home: path.join(d, 'home'), root: d };
}
function cleanEnv(dirs, extra = {}) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^TEKNIK_/.test(k) && k !== 'NO_COLOR') env[k] = v;
  return { ...env, TEKNIK_CONFIG_DIR: dirs.config, TEKNIK_HOME: dirs.home, NO_COLOR: '1', ...extra };
}
function sink(onWrite) { const s = { text: '', write(c) { s.text += c; if (onWrite) onWrite(s.text); return true; }, isTTY: false }; return s; }

const D = () => tmpDirs();
let dirs;
// In-process run with the one-off Core profile (TEKNIK_CORE + TEKNIK_API_KEY).
async function run(argv, { stdin, env = {}, onStderr, d = dirs, profile = true } = {}) {
  const stdout = sink(); const stderr = sink(onStderr);
  const e = profile ? { TEKNIK_CORE: base, TEKNIK_API_KEY: key, ...env } : env;
  const code = await main(argv, { env: cleanEnv(d, e), stdout, stderr, interactive: false, stdin: stdin || Readable.from([]) });
  let json = null; try { json = JSON.parse(stdout.text); } catch { /* not json */ }
  return { code, out: stdout.text, err: stderr.text, json };
}
async function ok(argv, opts) {
  const r = await run([...argv, '--json'], opts);
  assert.equal(r.code, 0, `teknik ${argv.join(' ')}: ${r.out} ${r.err}`);
  assert.ok(r.json, `teknik ${argv.join(' ')} printed JSON`);
  assert.equal(r.json.error, undefined);
  return r.json;
}
async function call(method, p, body) {
  const r = await fetch(base + p, { method, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: r.status, json, text };
}

test.before(async () => {
  mock = http.createServer(async (req, res) => {
    if (req.url.endsWith('/models')) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ data: [{ id: 'crew-model' }] })); }
    const body = JSON.parse((await readBody(req)) || '{}');
    if (!body.stream) {
      const sys = String(body.messages[0].content);
      const text = /Pick who on the crew/.test(sys) ? 'Ava' : reply(body).text || 'ok';
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }] }));
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(sseOf(reply(body)));
  });
  mockBase = await listen(mock);
  mcp = http.createServer((req, res) => { mcpHandler(req, res).catch((e) => { res.writeHead(500); res.end(String(e)); }); });
  mcpBase = await listen(mcp);
  oauthFake = http.createServer((req, res) => { oauthHandler(req, res).catch(() => res.end()); });
  oauthBase = await listen(oauthFake);
  process.env.TEKNIK_GOOGLE_TOKEN_URL = `${oauthBase}/token`;
  process.env.TEKNIK_GOOGLE_USERINFO_URL = `${oauthBase}/userinfo`;
  process.env.TEKNIK_GOOGLE_AUTH_URL = `${oauthBase}/auth`;

  db = require('../core/db'); auth = require('../core/auth'); tools = require('../core/tools');
  await db.migrate();
  tools._setSearchOk(false);
  key = await auth.createApiKey('owner', 'cli features test');
  // Permission modes: new chats default to Auto; these checks are about approvals as Ask mode (today's behaviour) makes them.
  await require('../core/settings').patch((await db.query("SELECT id FROM users WHERE name = 'owner'")).rows[0].id, { permissions: { default_mode: 'ask' } });
  core = require('../core/server').createServer();
  base = await listen(core);
  const p = await call('POST', '/api/providers', { name: 'Mock', kind: 'openai', base_url: `${mockBase}/v1`, default_model: 'crew-model', models: ['crew-model'] });
  assert.equal(p.status, 201, p.text);
  dirs = D();
});
test.after(async () => {
  for (const s of [mock, mcp, oauthFake, core]) { s.closeAllConnections?.(); s.close(); }
  await db.pool.end();
  fs.rmSync(process.env.TEKNIK_FILES_DIR, { recursive: true, force: true });
});

test('every feature command lists its registry ids and takes --help', async () => {
  for (const name of ['memory', 'projects', 'schedules', 'crew', 'connectors', 'tools']) {
    const r = await run([name, '--help']);
    assert.equal(r.code, 0); assert.match(r.out, new RegExp(`teknik ${name}`));
  }
  const f = await run(['--features', '--json'], { profile: false });
  const by = new Map(f.json.commands.map((c) => [c.name, c.features]));
  assert.deepEqual(by.get('teknik crew'), ['crew.members', 'crew.routines-tasks', 'crew.brief']);
  assert.deepEqual(by.get('teknik memory'), ['settings.memory']);
  assert.deepEqual(by.get('teknik connectors'), ['settings.connections']);
  const bad = await run(['memory', 'nope', '--json']);
  assert.equal(bad.code, 2); assert.equal(bad.json.error.type, 'usage_error'); assert.match(bad.json.error.message, /list, add, edit, forget/);
});

test('memory: add, list, search, edit, overview, export and import, forget', async () => {
  const a = await ok(['memory', 'add', 'I', 'use', 'Arch', 'Linux']);
  assert.equal(a.data[0].text, 'I use Arch Linux');
  const b = await ok(['memory', 'add', '-'], { stdin: Readable.from(['My GPU is an RX 6900 XT\n']) });
  assert.equal(b.data[0].text, 'My GPU is an RX 6900 XT');
  const many = await ok(['memory', 'add', '--lines', '-'], { stdin: Readable.from(['Coffee black\nTea never\n']) });
  assert.equal(many.data.length, 2);
  assert.equal((await ok(['memory'])).data.length, 4);
  const s = await ok(['memory', 'search', 'gpu']);
  assert.deepEqual(s.data.map((m) => m.text), ['My GPU is an RX 6900 XT']);
  assert.equal((await ok(['memory', 'list', '--limit', '1'])).data.length, 1);
  const e = await ok(['memory', 'edit', String(a.data[0].id), 'I', 'use', 'Fedora']);
  assert.equal(e.text, 'I use Fedora');
  const human = await run(['memory']);
  assert.equal(human.code, 0); assert.match(human.out, /ID\s+Saved\s+Memory/); assert.match(human.out, /I use Fedora/);
  const ov = await ok(['memory', 'overview']);
  assert.equal(ov.memories.length, 4); assert.ok(Array.isArray(ov.projects)); assert.ok(Array.isArray(ov.crew));
  const file = path.join(dirs.root, 'mem.md');
  const ex = await ok(['memory', 'export', '--format', 'md', '--output', file]);
  assert.equal(ex.count, 4); assert.match(fs.readFileSync(file, 'utf8'), /^# Memories\n\n- /);
  fs.writeFileSync(path.join(dirs.root, 'more.txt'), '# mine\n- I use Fedora\n- Plants on Sundays\n');
  const im = await ok(['memory', 'import', path.join(dirs.root, 'more.txt')]);
  assert.deepEqual(im, { added: 1, skipped: 1 }, 'already saved ones are skipped');
  const del = await ok(['memory', 'forget', String(b.data[0].id)]);
  assert.deepEqual(del.deleted, [String(b.data[0].id)]);
  const refuse = await run(['memory', 'forget', '--all', '--json']);
  assert.equal(refuse.code, 2, 'forgetting everything needs --yes without a terminal'); assert.match(refuse.json.error.message, /--yes/);
  assert.equal((await ok(['memory', 'forget', '--all', '--yes'])).deleted.length, 4);
  assert.equal((await ok(['memory'])).data.length, 0);
  const empty = await run(['memory', 'add', '--json']);
  assert.equal(empty.code, 2);
});

test('projects: create, show by name, instructions, files up and down, move chats, rename, delete', async () => {
  const p = await ok(['projects', 'create', 'Home', 'lab', '--instructions', 'Answer for Arch Linux.']);
  assert.equal(p.name, 'Home lab'); assert.equal(p.instructions, 'Answer for Arch Linux.');
  await ok(['projects', 'create', 'Garden']);
  assert.deepEqual((await ok(['projects'])).data.map((x) => x.name).sort(), ['Garden', 'Home lab']);
  const amb = await run(['projects', 'show', 'nope', '--json']);
  assert.equal(amb.code, 1); assert.equal(amb.json.error.type, 'not_found');
  const shown = await ok(['projects', 'show', 'home']);
  assert.equal(shown.id, p.id, 'a unique name prefix finds it'); assert.deepEqual(shown.files, []);
  assert.equal((await ok(['projects', 'instructions', 'Home lab'])).instructions, 'Answer for Arch Linux.');
  const instrFile = path.join(dirs.root, 'instr.md');
  fs.writeFileSync(instrFile, 'Keep scripts POSIX.\n');
  assert.equal((await ok(['projects', 'instructions', p.id, '--file', instrFile])).instructions, 'Keep scripts POSIX.');
  const notes = path.join(dirs.root, 'notes.md'); fs.writeFileSync(notes, '# Lab\nThe NAS is at nas.lan.\n');
  const img = path.join(dirs.root, 'pic.png'); const png = crypto.randomBytes(300); fs.writeFileSync(img, png);
  const added = await ok(['projects', 'add-file', 'Home lab', notes, img]);
  assert.equal(added.files.length, 2);
  const files = (await ok(['projects', 'files', 'Home lab'])).data;
  assert.deepEqual(files.map((f) => [f.name, f.kind]).sort(), [['notes.md', 'text'], ['pic.png', 'image']]);
  const out = path.join(dirs.root, 'back.png');
  const dl = await ok(['projects', 'download', 'Home lab', 'pic.png', '--output', out]);
  assert.equal(dl.size, 300); assert.ok(fs.readFileSync(out).equals(png), 'downloaded bytes match');
  const again = await run(['projects', 'download', 'Home lab', 'pic.png', '--output', out, '--json']);
  assert.equal(again.code, 1, 'an existing file is not replaced without --yes');
  const rm = await ok(['projects', 'remove-file', 'Home lab', 'pic.png']);
  assert.deepEqual(rm.files.map((f) => f.name), ['notes.md']);
  const conv = (await call('POST', '/api/conversations', { title: 'NAS question' })).json;
  const mv = await ok(['projects', 'move', conv.id, 'Home lab']);
  assert.equal(mv.project_id, p.id);
  assert.deepEqual((await ok(['projects', 'chats', 'Home lab'])).data.map((c) => c.title), ['NAS question']);
  assert.equal((await ok(['projects', 'move', conv.id, 'none'])).project_id, null);
  await ok(['projects', 'move', conv.id, 'Home lab']);
  assert.equal((await ok(['projects', 'rename', 'Home lab', 'Lab'])).name, 'Lab');
  const human = await run(['projects', 'show', 'Lab']);
  assert.match(human.out, /Instructions\nKeep scripts POSIX\./); assert.match(human.out, /notes\.md/); assert.match(human.out, /NAS question/);
  const no = await run(['projects', 'delete', 'Lab', '--json']);
  assert.equal(no.code, 2); assert.match(no.json.error.message, /--yes/);
  assert.equal((await ok(['projects', 'delete', 'Lab', '--yes'])).deleted, true);
  assert.equal((await call('GET', `/api/conversations/${conv.id}`)).json.project_id, null, 'the chat is kept, out of the project');
});

test('schedules: add, edit, on and off, run --wait shows the result, open, delete', async () => {
  const miss = await run(['schedules', 'add', '--name', 'x', '--json']);
  assert.equal(miss.code, 2); assert.match(miss.json.error.message, /--cron, --prompt/);
  const badCron = await run(['schedules', 'add', '--name', 'x', '--cron', 'nope', '--prompt', 'y', '--json']);
  assert.equal(badCron.code, 1); assert.equal(badCron.json.error.status, 400);
  const s = await ok(['schedules', 'add', '--name', 'Morning summary', '--cron', '0 8 * * 1-5', 'Five', 'headlines', 'please']);
  assert.equal(s.prompt, 'Five headlines please'); assert.equal(s.enabled, true); assert.ok(s.next_run_at);
  assert.equal((await ok(['schedules'])).data.length, 1);
  assert.equal((await ok(['schedules', 'edit', 'morning', '--cron', '30 7 * * *'])).cron, '30 7 * * *');
  assert.equal((await ok(['schedules', 'off', String(s.id)])).enabled, false);
  assert.equal((await ok(['schedules', 'on', 'Morning summary'])).enabled, true);
  const human = await run(['schedules']);
  assert.match(human.out, /Morning summary\s+30 7 \* \* \* UTC/);
  const r = await ok(['schedules', 'run', String(s.id), '--wait', '--timeout', '30']);
  assert.ok(r.last_run_at); assert.ok(r.conversation_id);
  assert.match(r.reply || '', /You said: Five headlines please/, `the run's reply comes back (status ${r.status})`);
  const open = await ok(['schedules', 'open', String(s.id)]);
  assert.equal(open.conversation_id, r.conversation_id);
  assert.ok(open.messages.some((m) => m.role === 'assistant'));
  const started = await ok(['schedules', 'run', String(s.id)]);
  assert.equal(started.started, true);
  for (let i = 0; i < 50; i++) { await sleep(100); if (!(await call('GET', '/api/schedules')).json.data[0].running) break; }
  assert.equal((await ok(['schedules', 'delete', 'Morning summary', '--yes'])).deleted, true);
  assert.equal((await ok(['schedules'])).data.length, 0);
});

test('crew: hire, edit, notes, talk with approvals, the room, thread, always allowed, fire', async () => {
  const empty = await run(['crew']);
  assert.match(empty.out, /No crew yet/);
  const tpl = await ok(['crew', 'templates']);
  assert.ok(tpl.members.some((t) => t.id === 'researcher')); assert.ok(tpl.routines.some((t) => t.id === 'morning_brief')); assert.ok(tpl.faces.length);
  const ava = await ok(['crew', 'hire', '--template', 'researcher']);
  assert.equal(ava.name, 'Ava');
  const rio = await ok(['crew', 'hire', 'coder']);
  assert.equal(rio.name, 'Rio');
  const zed = await ok(['crew', 'hire', '--name', 'Zed', '--role', 'Tester', '--face', tpl.faces[0]]);
  assert.deepEqual(zed.tools, ['web_search', 'fetch_url', 'recall', 'remember'], 'a hand-made member starts with the same tools as the app');
  const dup = await run(['crew', 'hire', '--name', 'ava', '--json']);
  assert.equal(dup.code, 1); assert.equal(dup.json.error.status, 409);
  const list = await ok(['crew']);
  assert.deepEqual(list.data.map((m) => m.name).sort(), ['Ava', 'Rio', 'Zed']);
  const human = await run(['crew']);
  assert.match(human.out, /\[AV\]\s+Ava\s+Researcher\s+idle/, 'faces are shown as initials');
  const ed = await ok(['crew', 'edit', 'Zed', '--role', 'QA', '--add-tools', 'mcp__github__*', '--remove-tools', 'fetch_url']);
  assert.equal(ed.role, 'QA'); assert.ok(ed.tools.includes('mcp__github__*')); assert.ok(!ed.tools.includes('fetch_url'));
  assert.equal((await ok(['crew', 'off', 'Zed'])).enabled, false);
  const offTalk = await run(['crew', 'talk', 'Zed', 'hi', '--json']);
  assert.equal(offTalk.code, 1); assert.equal(offTalk.json.error.type, 'member_off');
  assert.equal((await ok(['crew', 'on', 'Zed'])).enabled, true);
  await ok(['crew', 'notes', 'Ava', 'add', 'Owner', 'likes', 'short', 'answers']);
  const n2 = await ok(['crew', 'notes', 'Ava', 'add', 'Links please']);
  assert.deepEqual(n2.notes, ['Owner likes short answers', 'Links please']);
  assert.deepEqual((await ok(['crew', 'notes', 'Ava', 'remove', '2'])).notes, ['Owner likes short answers']);
  const show = await ok(['crew', 'show', 'Ava']);
  assert.ok(show.thread_id); assert.deepEqual(show.routines, []); assert.ok(Array.isArray(show.available_tools));

  // talk: one message, the reply comes back (JSON and text)
  const t = await ok(['crew', 'talk', 'Ava', 'hello', 'there']);
  assert.equal(t.room, false); assert.equal(t.replies.length, 1);
  assert.equal(t.replies[0].name, 'Ava'); assert.match(t.replies[0].content, /^I am Ava\. You said: hello there/);
  const th = await run(['crew', 'talk', 'Ava', 'again']);
  assert.equal(th.code, 0); assert.match(th.out, /\[AV\] Ava\nI am Ava\. You said: again/);

  // approvals: --approve once, then always (sticks), then left on the board without a terminal and decided there
  const once = await ok(['crew', 'talk', 'Rio', '#shell ls', '--approve', 'once']);
  assert.deepEqual(once.approvals.map((a) => [a.tool, a.decision]), [['pc_shell', 'once']]);
  assert.ok(once.approvals[0].task_id);
  assert.match(once.replies[0].tools[0].result.result, /offline/, 'approved, so it ran (no computer here)');
  await ok(['crew', 'talk', 'Rio', '#shell ls -la', '--approve', 'always']);
  assert.deepEqual((await ok(['crew', 'always', 'Rio'])).always_allow, ['pc_shell']);
  const free = await ok(['crew', 'talk', 'Rio', '#shell pwd']);
  assert.deepEqual(free.approvals, [], 'always allowed: no question');
  assert.deepEqual((await ok(['crew', 'always', 'Rio', 'remove', 'pc_shell'])).always_allow, []);
  const left = await run(['crew', 'talk', 'Rio', '#shell whoami', '--json']);
  assert.equal(left.code, 0, left.out + left.err);
  assert.equal(left.json.waiting, true); assert.match(left.err, /waits on the task board: teknik crew tasks decide \d+/);
  const taskId = left.json.approvals[0].task_id;
  assert.ok(taskId);
  let waiting;
  for (let i = 0; i < 50; i++) { waiting = (await ok(['crew', 'tasks', 'waiting'])).data; if (waiting.length && waiting[0].approval.live === false) break; await sleep(100); }
  assert.equal(waiting[0].id, taskId); assert.equal(waiting[0].member_name, 'Rio');
  const badDecision = await run(['crew', 'tasks', 'decide', String(taskId), 'maybe', '--json']);
  assert.equal(badDecision.code, 2);
  const dec = await ok(['crew', 'tasks', 'decide', String(taskId), 'refuse']);
  assert.equal(dec.decision, 'refuse'); assert.equal(dec.status, 'refused');
  assert.equal((await ok(['crew', 'tasks', '--status', 'refused'])).data[0].id, taskId);

  // the room: names at the start pick who answers
  const room = await ok(['crew', 'room', 'Ava, what is new?']);
  assert.equal(room.room, true);
  assert.deepEqual(room.replies.map((r) => r.name), ['Ava']); assert.match(room.replies[0].content, /I am Ava/);
  const rt = await ok(['crew', 'thread', 'room', '--limit', '5']);
  assert.equal(rt.room, true); assert.ok(rt.messages.some((m) => m.role === 'user' && /what is new/.test(JSON.stringify(m.content))));
  const at = await run(['crew', 'thread', 'Ava']);
  assert.match(at.out, /You .*\nhello there/); assert.match(at.out, /\[AV\] Ava\nI am Ava/);

  const no = await run(['crew', 'fire', 'Zed', '--json']);
  assert.equal(no.code, 2); assert.match(no.json.error.message, /--yes/);
  assert.equal((await ok(['crew', 'fire', 'Zed', '--yes'])).deleted, true);
});

test('crew: routines, the Morning brief, the task board and triggers', async () => {
  const r = await ok(['crew', 'routines', 'add', 'Ava', '--name', 'Daily news', '--when', 'every day at 8am', '--tz', 'UTC', '--prompt', 'News about Linux']);
  assert.equal(r.kind, 'schedule'); assert.equal(r.cron, '0 8 * * *'); assert.ok(r.next_run_at);
  const w = await ok(['crew', 'routines', 'add', 'Ava', '--name', 'Hooks', '--watch', 'webhook', 'Summarise', 'the', 'event']);
  assert.equal(w.kind, 'watch'); assert.deepEqual(w.watch, ['webhook']); assert.equal(w.prompt, 'Summarise the event');
  const bad = await run(['crew', 'routines', 'add', 'Ava', '--name', 'x', '--watch', 'sms', '--json']);
  assert.equal(bad.code, 2);
  assert.equal((await ok(['crew', 'routines'])).data.length, 2);
  assert.equal((await ok(['crew', 'routines', 'list', 'Rio'])).data.length, 0);
  assert.equal((await ok(['crew', 'routines', 'edit', String(r.id), '--when', 'weekdays at 9:30'])).cron, '30 9 * * 1-5');
  assert.equal((await ok(['crew', 'routines', 'off', String(r.id)])).enabled, false);
  assert.equal((await ok(['crew', 'routines', 'on', String(r.id)])).enabled, true);
  const ran = await ok(['crew', 'routines', 'run', String(r.id)]);
  assert.equal(ran.started, true);
  const tr = await ok(['crew', 'trigger', 'Ava', '--summary', 'Build failed on main', '--data', '{"job":7}']);
  assert.equal(tr.ran, 1, 'the webhook watch routine woke');
  const none = await ok(['crew', 'trigger', 'Rio', 'nothing', 'listens']);
  assert.equal(none.ran, 0);
  for (let i = 0; i < 50; i++) { await sleep(100); const m = await ok(['crew', 'show', 'Ava']); if (m.status === 'idle' && m.routines.every((x) => !x.running)) break; }
  assert.equal((await ok(['crew', 'routines', 'delete', String(w.id), '--yes'])).deleted, true);

  assert.deepEqual((await ok(['crew', 'brief'])).data, []);
  const b = await ok(['crew', 'brief', 'setup', 'Ava', '--when', 'every day at 7am', '--topics', 'linux, gpus', '--tz', 'UTC']);
  assert.equal(b.template, 'morning_brief'); assert.equal(b.cron, '0 7 * * *'); assert.deepEqual(b.options.topics, ['linux', 'gpus']);
  assert.equal((await ok(['crew', 'brief'])).data.length, 1);
  const br = await ok(['crew', 'brief', 'run', 'Ava']);
  assert.equal(br.started, true); assert.equal(br.routine_id, b.id);
  const nob = await run(['crew', 'brief', 'run', 'Rio', '--json']);
  assert.equal(nob.code, 1); assert.match(nob.json.error.message, /No Morning brief for Rio/);
  for (let i = 0; i < 50; i++) { await sleep(100); const m = await ok(['crew', 'show', 'Ava']); if (m.routines.every((x) => !x.running)) break; }

  const t = await ok(['crew', 'tasks', 'add', 'Book', 'the', 'flights', '--detail', 'Before Friday', '--member', 'Ava']);
  assert.equal(t.title, 'Book the flights'); assert.equal(t.created_by, 'owner');
  assert.equal((await ok(['crew', 'tasks', 'edit', String(t.id), '--title', 'Book flights'])).title, 'Book flights');
  assert.equal((await ok(['crew', 'tasks', 'done', String(t.id)])).status, 'done');
  assert.equal((await ok(['crew', 'tasks', 'reopen', String(t.id)])).status, 'open');
  const board = await run(['crew', 'tasks', 'open']);
  assert.match(board.out, /Book flights/);
  assert.equal((await ok(['crew', 'tasks', 'delete', String(t.id)])).deleted, true);
});

test('connectors: IMAP with the password on stdin, watch settings, check, push, remove', async () => {
  const noPw = await run(['connectors', 'add', 'imap', '--email', 'me@example.test', '--json']);
  assert.equal(noPw.code, 2); assert.match(noPw.json.error.message, /--password-stdin/);
  const a = await ok(['connectors', 'add', 'imap', '--email', 'me@example.test', '--preset', 'fastmail', '--password-stdin', '--skip-test', '--label', 'Home mail'],
    { stdin: Readable.from(['app-password-1\n']) });
  assert.equal(a.provider, 'imap'); assert.equal(a.label, 'Home mail');
  assert.equal(a.settings.imap.host, 'imap.fastmail.com'); assert.equal(a.settings.caldav.url, 'https://caldav.fastmail.com/');
  assert.deepEqual(a.capabilities, ['mail', 'calendar']);
  assert.doesNotMatch(JSON.stringify(a), /app-password-1/, 'the password never comes back');
  const list = await ok(['connectors']);
  assert.equal(list.data.length, 1); assert.equal(list.providers.google.configured, true); assert.equal(list.providers.microsoft.configured, false);
  const w = await ok(['connectors', 'watch', 'me@example.test', 'on', '--notify', 'all', '--vip', 'boss@work.test,@family.test', '--keywords', 'invoice', '--every', '10', '--ahead', '0']);
  assert.equal(w.watch.enabled, true); assert.equal(w.watch.notify, 'all'); assert.deepEqual(w.watch.vip, ['boss@work.test', '@family.test']);
  assert.equal(w.watch.interval_min, 10); assert.equal(w.watch.events_ahead_min, 0);
  const crewed = await ok(['connectors', 'watch', 'Home mail', '--crew', 'Ava']);
  assert.ok(crewed.watch.crew_member_id);
  assert.equal((await ok(['connectors', 'watch', 'Home mail', '--crew', 'none', '--off'])).watch.crew_member_id, null);
  const badNotify = await run(['connectors', 'watch', 'Home mail', '--notify', 'loud', '--json']);
  assert.equal(badNotify.code, 2);
  assert.equal((await ok(['connectors', 'edit', 'Home mail', '--label', 'Mail'])).label, 'Mail');
  const human = await run(['connectors', 'show', 'Mail']);
  assert.match(human.out, /VIP senders\s+boss@work\.test, @family\.test/);
  const check = await run(['connectors', 'check', 'Mail', '--json']);
  assert.equal(check.code, 1, 'no mail server here, so the check fails with the reason');
  assert.ok(check.json.error.message);
  assert.deepEqual((await ok(['connectors', 'push'])).data, []);
  const pt = await run(['connectors', 'push', 'test', '--json']);
  assert.equal(pt.code, 1); assert.equal(pt.json.error.status, 400);
  assert.equal((await ok(['connectors', 'presets'])).data.length, 5);
  assert.equal((await ok(['connectors', 'remove', 'Mail', '--yes'])).deleted, true);
  assert.equal((await ok(['connectors'])).data.length, 0);
});

test('connectors: Google sign-in prints the address and waits until the account shows up; not set up says how', async () => {
  const ms = await run(['connectors', 'add', 'microsoft', '--json']);
  assert.equal(ms.code, 1); assert.equal(ms.json.error.type, 'not_configured');
  assert.match(ms.json.error.message, /MS_CLIENT_ID/);
  const nw = await ok(['connectors', 'add', 'google', '--no-wait']);
  assert.equal(nw.waited, false); assert.ok(nw.url.startsWith(`${oauthBase}/auth?`));
  let done = false;
  // Plays the browser: when the address appears, finish the sign-in through the Core's callback.
  const browser = (text) => {
    const m = text.match(/(http:\/\/127\.0\.0\.1:\d+\/auth\?\S+)/);
    if (!m || done) return;
    done = true;
    const state = new URL(m[1]).searchParams.get('state');
    setTimeout(() => fetch(`${base}/api/connectors/oauth/google/callback?code=c1&state=${encodeURIComponent(state)}`).then((r) => r.text()), 300);
  };
  const r = await run(['connectors', 'add', 'google', '--interval', '0.1', '--timeout', '20', '--json'], { onStderr: browser });
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.err, /Sign in to Google at this address/); assert.match(r.err, /Waiting for the sign-in/);
  assert.equal(r.json.waited, true); assert.equal(r.json.new, true);
  assert.equal(r.json.account.provider, 'google'); assert.equal(r.json.account.email, 'owner@example.test');
  // Signing in again to the same account: the command notices the refresh (updated_at), not only new accounts.
  done = false;
  const again = await run(['connectors', 'add', 'google', '--interval', '0.1', '--timeout', '20', '--json'], { onStderr: browser });
  assert.equal(again.code, 0, again.out + again.err);
  assert.equal(again.json.new, false); assert.equal(again.json.account.id, r.json.account.id);
  const slow = await run(['connectors', 'add', 'google', '--interval', '0.1', '--timeout', '1', '--json']);
  assert.equal(slow.code, 1); assert.equal(slow.json.error.type, 'timeout');
  await ok(['connectors', 'remove', 'owner@example.test', '--yes']);
});

test('tools: an MCP server with headers, per-tool switches, a plugin from a folder, prompts, a direct run', async () => {
  const s = await ok(['tools', 'mcp', 'add', 'Test MCP', `${mcpBase}/mcp`, '--header', 'Authorization: Bearer secret-1']);
  assert.equal(s.transport, 'http'); assert.equal(s.last_error, null);
  assert.deepEqual(s.tools.map((t) => t.name), ['echo', 'wipe']); assert.deepEqual(s.header_names, ['Authorization']);
  assert.doesNotMatch(JSON.stringify(s), /secret-1/, 'header values never come back');
  assert.ok(mcpSeen.some((x) => x.auth === 'Bearer secret-1'), 'the header reached the server');
  const auto = await ok(['tools', 'mcp', 'tool', 'test mcp', 'wipe', '--auto']);
  assert.equal(auto.auto, true);
  const off = await ok(['tools', 'mcp', 'tool', 'Test MCP', 'echo', '--no-enabled']);
  assert.equal(off.enabled, false);
  const nothing = await run(['tools', 'mcp', 'tool', 'Test MCP', 'echo', '--json']);
  assert.equal(nothing.code, 2);
  assert.equal((await ok(['tools', 'mcp', 'off', 'Test MCP'])).enabled, false);
  assert.equal((await ok(['tools', 'mcp', 'on', 'Test MCP'])).enabled, true);
  const re = await ok(['tools', 'mcp', 'refresh', 'Test MCP']);
  assert.equal(re.tools.length, 2);
  const hs = await ok(['tools', 'mcp', 'edit', 'Test MCP', '--headers-stdin'], { stdin: Readable.from(['X-Team: blue\nAuthorization: Bearer secret-2\n']) });
  assert.deepEqual(hs.header_names.sort(), ['Authorization', 'X-Team']);
  const broken = await ok(['tools', 'mcp', 'add', 'Nowhere', 'http://127.0.0.1:1/mcp']);
  assert.ok(broken.last_error, 'saved, with the reason it did not connect');
  const badUrl = await run(['tools', 'mcp', 'add', 'x', 'ftp://x', '--json']);
  assert.equal(badUrl.code, 2);

  const pl = await ok(['tools', 'plugins', 'install', path.join(ROOT, 'plugins', 'examples', 'unit-converter')]);
  assert.ok(pl.id); pl.id = String(pl.id); assert.ok(pl.tools.length);
  const shown = await ok(['tools', 'plugins', 'show', pl.name]);
  assert.equal(shown.id, pl.id);
  assert.equal((await ok(['tools', 'plugins', 'off', pl.id])).enabled, false);
  assert.equal((await ok(['tools', 'plugins', 'on', pl.id])).enabled, true);
  const field = (pl.settings || []).find((f) => f.type === 'number') || (pl.settings || [])[0];
  if (field) {
    const set = await ok(['tools', 'plugins', 'settings', pl.id, `${field.key}=${field.type === 'number' ? 3 : field.type === 'boolean' ? 'on' : 'x'}`]);
    assert.ok(set.settings.find((f) => f.key === field.key).has_value || set.settings.find((f) => f.key === field.key).value !== undefined);
  }
  const unknown = await run(['tools', 'plugins', 'settings', pl.id, 'nope=1', '--json']);
  assert.equal(unknown.code, 2);
  const all = await ok(['tools']);
  assert.equal(all.mcp_servers.length, 2); assert.equal(all.plugins.length, 1);
  const human = await run(['tools']);
  assert.match(human.out, /MCP servers\n.*Test MCP/); assert.match(human.out, /wipe\s+on\s+no asking/);
  const prompts = await ok(['tools', 'prompts']);
  assert.ok(Array.isArray(prompts.data));
  if (prompts.data.length) assert.equal((await ok(['tools', 'prompts', prompts.data[0].name])).name, prompts.data[0].name);

  await ok(['memory', 'add', 'The NAS is at nas.lan']);
  const recall = await ok(['tools', 'run', 'recall', 'query=NAS']);
  assert.equal(recall.ok, true); assert.match(String(recall.result), /nas\.lan/);
  const pc = await run(['tools', 'run', 'pc_shell', 'command=ls', '--json']);
  assert.equal(pc.code, 5, 'tools that act on a computer cannot be run directly'); assert.equal(pc.json.error.status, 403);

  assert.equal((await ok(['tools', 'plugins', 'remove', pl.id, '--yes'])).deleted, true);
  assert.equal((await ok(['tools', 'mcp', 'remove', 'Nowhere', '--yes'])).deleted, true);
  assert.equal((await ok(['tools', 'mcp', 'remove', 'Test MCP', '--yes'])).deleted, true);
});

test('own-AI profiles: Core-only features exit 4 naming the feature; not set up exits 3', async () => {
  const d = D();
  const c = new Config(cleanEnv(d)).load();
  c.setProfile('mine', { kind: 'local', provider: { preset: 'openai', base_url: 'https://api.example.com/v1', model: 'm' } }, { provider_key: 'sk-x' });
  for (const [argv, feature] of [[['crew'], /Crew needs a Teknik Core/], [['schedules'], /Schedules needs/], [['connectors'], /Connections/], [['tools'], /Tools/]]) {
    const r = await run([...argv, '--json'], { d, profile: false });
    assert.equal(r.code, 4, argv.join(' ')); assert.equal(r.json.error.type, 'needs_core'); assert.match(r.json.error.message, feature);
  }
  const hasLocal = fs.existsSync(path.join(ROOT, 'packages', 'cli', 'local', 'index.js'));
  const mem = await run(['memory', '--json'], { d, profile: false });
  if (!hasLocal) { assert.equal(mem.code, 4); assert.match(mem.json.error.message, /Memory needs a Teknik Core/); } else { assert.equal(mem.code, 0, mem.err); assert.deepEqual(mem.json.data, []); }
  const none = await run(['memory', '--json'], { d: D(), profile: false });
  assert.equal(none.code, 3); assert.equal(none.json.error.type, 'not_set_up');
  const refused = await run(['memory', '--json'], { env: { TEKNIK_API_KEY: 'tk_wrong' } });
  assert.equal(refused.code, 5);
});
