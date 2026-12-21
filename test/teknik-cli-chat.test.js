'use strict';
// `teknik ask`, `chat`, `chats`, `approvals`, `decide` and `open` (packages/cli, WP-T2a) against a test Teknik Core
// with the mock model from test/cli-mock-model.js. Database: in-memory PGlite; the live .env is never read.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { Readable, PassThrough } = require('stream');
const { execFile } = require('child_process');
process.env.TEKNIK_DB = 'pglite'; process.env.TEKNIK_PGLITE_DIR = 'memory://'; process.env.NODE_ENV = 'test';
process.env.TEKNIK_FILES_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-files-cli-chat-'));
process.env.TEKNIK_SECRET_KEY = crypto.randomBytes(32).toString('base64');
process.env.TEKNIK_ENV_FILE = path.join(os.tmpdir(), `teknik-cli-chat-no-env-${process.pid}`);

// fetch_url only reads public pages; in this test one local page stands in for the web.
const safeFetchMod = require('../core/safe-fetch');
const realSafeFetch = safeFetchMod.safeFetch;
let pageBase = null;
safeFetchMod.safeFetch = async (url, ...rest) => {
  if (pageBase && url.startsWith(pageBase)) return { status: 200, type: 'text/html', url, body: Buffer.from('<html><title>Changelog</title><body><p>Version 9 adds dark mode.</p></body></html>') };
  return realSafeFetch(url, ...rest);
};

const ROOT = path.join(__dirname, '..');
const BIN = path.join(ROOT, 'packages', 'cli', 'bin', 'teknik.js');
const db = require('../core/db');
const auth = require('../core/auth');
const crew = require('../core/crew');
const mockModel = require('./cli-mock-model');
const { createServer } = require('../core/server');
const { main } = require('../packages/cli/router');

let core; let base; let mock; let key; let uid;

function tmpDirs() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-cli-chat-'));
  return { config: path.join(d, 'config'), home: path.join(d, 'home'), root: d };
}
const D = tmpDirs();
function cleanEnv(extra = {}) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^TEKNIK_/.test(k) && k !== 'NO_COLOR') env[k] = v;
  return { ...env, TEKNIK_CONFIG_DIR: D.config, TEKNIK_HOME: D.home, NO_COLOR: '1', TEKNIK_CORE: base, TEKNIK_API_KEY: key, TEKNIK_DESKTOP_BIN: path.join(D.root, 'no-desktop'), ...extra };
}
function sink(tty = false) { const s = { text: '', write(c) { s.text += c; return true; }, isTTY: tty }; return s; }
async function run(argv, { env = {}, stdin, interactive = false, signal } = {}) {
  const stdout = sink(); const stderr = sink();
  const code = await main(argv, { env: cleanEnv(env), stdout, stderr, interactive, signal, stdin: stdin || Readable.from([]) });
  let json = null; try { json = JSON.parse(stdout.text); } catch { /* not json */ }
  return { code, out: stdout.text, err: stderr.text, json };
}
const lines = (...l) => Readable.from([l.map((x) => `${x}\n`).join('')]);
// A stdin that says it is a terminal and gets its answers from the test.
function ttyIn(text) { const s = new PassThrough(); s.isTTY = true; s.end(text); return s; }

async function call(method, p, body) {
  const r = await fetch(base + p, { method, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* sse */ }
  return { status: r.status, json, text };
}
// Starts a Hands-on stream that waits for approval; resolves `waiting` with the call id, `done` with all events.
function waitingCall(convId, command) {
  let onWait; const waiting = new Promise((r) => { onWait = r; });
  const done = (async () => {
    const r = await fetch(`${base}/api/conversations/${convId}/messages`, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify({ content: `please run ${command}` }) });
    const text = []; const reader = r.body.getReader(); const dec = new TextDecoder(); let buf = '';
    for (;;) {
      const { value, done: end } = await reader.read(); if (end) break;
      buf += dec.decode(value, { stream: true });
      let i; while ((i = buf.indexOf('\n\n')) >= 0) {
        const blk = buf.slice(0, i); buf = buf.slice(i + 2);
        const e = { ev: blk.match(/^event: (\w+)/)[1], data: JSON.parse(blk.split('\ndata: ')[1]) };
        text.push(e);
        if (e.ev === 'approval_required') onWait(e.data.call_id);
      }
    }
    return text;
  })();
  return { waiting, done };
}
const lastUserContent = () => { const b = mock.seen.filter((x) => x.stream).at(-1); return [...b.messages].reverse().find((m) => m.role === 'user').content; };

test.before(async () => {
  await db.migrate();
  key = await auth.createApiKey('owner', 'cli test');
  // Permission modes: new chats default to Auto; these checks are about approvals as Ask mode (today's behaviour) makes them.
  await require('../core/settings').patch((await db.query("SELECT id FROM users WHERE name = 'owner'")).rows[0].id, { permissions: { default_mode: 'ask' } });
  uid = (await db.query("SELECT id FROM users WHERE name = 'owner'")).rows[0].id;
  mock = await mockModel.start(0);
  core = createServer();
  await new Promise((r) => core.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${core.address().port}`;
  pageBase = 'https://changelog.example.com/';
  const p = await call('POST', '/api/providers', { name: 'Mock', kind: 'openai', base_url: `${mock.base}/v1`, default_model: 'mock-coder', models: ['mock-coder'] });
  assert.equal(p.status, 201, p.text);
});
test.after(async () => { mock.server.close(); core.closeAllConnections?.(); core.close(); await auth.stopRevokeListener().catch(() => {}); await db.pool.end(); });

test('ask: the answer streams to stdout only; --json gives the conversation, which shows in chats as Terminal', async () => {
  const r = await run(['ask', 'hello', 'there']);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out, 'Hello from the Teknik mock model. You said: hello there\n', 'only the answer on stdout');
  const j = await run(['ask', 'second question', '--json']);
  assert.equal(j.code, 0, j.err);
  assert.match(j.json.content, /You said: second question/);
  assert.match(j.json.conversation_id, /^[0-9a-f-]{36}$/);
  assert.ok(j.json.message_id);
  assert.deepEqual(j.json.approvals, []);
  const c = await call('GET', `/api/conversations/${j.json.conversation_id}`);
  assert.equal(c.json.source, 'cli');
  assert.equal(c.json.title, 'second question');
  assert.equal(c.json.messages.length, 2);
});

test('ask: piped stdin joins the question; alone it is the question; nothing at all is a usage error', async () => {
  let r = await run(['ask', 'summarize', '--json'], { stdin: lines('line one from the pipe', 'line two') });
  assert.equal(r.code, 0, r.err);
  assert.equal(lastUserContent(), 'summarize\n\n```\nline one from the pipe\nline two\n```');
  r = await run(['ask', '--json'], { stdin: lines('just the pipe') });
  assert.equal(lastUserContent(), 'just the pipe');
  r = await run(['ask', '--json']);
  assert.equal(r.code, 2); assert.equal(r.json.error.type, 'usage_error');
  // The real command in a child process: a pipe on stdin.
  const child = await new Promise((resolve) => {
    const p = execFile(process.execPath, [BIN, 'ask', 'from', 'the', 'bin', '--json'], { env: cleanEnv(), timeout: 30000 }, (e, stdout, stderr) => resolve({ code: e ? e.code : 0, stdout, stderr }));
    p.stdin.end('piped into the bin');
  });
  assert.equal(child.code, 0, child.stderr);
  assert.match(JSON.parse(child.stdout).content, /You said: from the bin/);
  assert.equal(lastUserContent(), 'from the bin\n\n```\npiped into the bin\n```');
});

test('ask: -f attaches text files and images (uploaded to the Core), --url adds a web page', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-ask-files-'));
  fs.writeFileSync(path.join(dir, 'notes.md'), '# Notes\nbuy milk\n');
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  fs.writeFileSync(path.join(dir, 'dot.png'), png);
  fs.writeFileSync(path.join(dir, 'blob.bin'), Buffer.from([0, 1, 2, 0, 3]));
  let r = await run(['ask', 'what is this', '-f', path.join(dir, 'notes.md'), '-f', path.join(dir, 'dot.png'), '--json']);
  assert.equal(r.code, 0, r.err + r.out);
  assert.match(r.json.content, /\[1 image\]/, 'the model got the image');
  const c = (await call('GET', `/api/conversations/${r.json.conversation_id}`)).json;
  const parts = c.messages[0].content;
  assert.equal(parts[0].text, 'what is this');
  assert.match(parts[1].text, /^File notes\.md:\n```md\n# Notes\nbuy milk\n```$/);
  assert.match(parts[2].image_url.url, /^\/api\/files\/[0-9a-f-]{36}$/);
  const f = await fetch(base + parts[2].image_url.url, { headers: { authorization: `Bearer ${key}` } });
  assert.deepEqual(Buffer.from(await f.arrayBuffer()), png);
  r = await run(['ask', 'x', '-f', path.join(dir, 'blob.bin')]);
  assert.equal(r.code, 2); assert.match(r.err, /not a text file or an image/);
  r = await run(['ask', 'x', '-f', path.join(dir, 'missing.txt')]);
  assert.equal(r.code, 2); assert.match(r.err, /There is no file/);

  r = await run(['ask', 'what changed?', '--url', 'https://changelog.example.com/v9', '--json']);
  assert.equal(r.code, 0, r.err + r.out);
  assert.match(lastUserContent(), /^what changed\?\n\nWeb page https:\/\/changelog\.example\.com\/v9:\nTitle: Changelog[\s\S]*Version 9 adds dark mode\./);
  r = await run(['ask', 'x', '--url', 'http://127.0.0.1:1/private']);
  assert.equal(r.code, 1); assert.match(r.err, /Could not read/);
  r = await run(['ask', 'x', '--url', 'ftp://example.com/']);
  assert.equal(r.code, 2);
});

test('ask --hands-on: approvals by --approve, refused with a note when nobody can answer, asked on a terminal', async () => {
  let r = await run(['ask', '--hands-on', 'please run ls -la', '--approve', 'once', '--json']);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.json.approvals.map((a) => [a.name, a.decision, a.status]), [['pc_shell', 'once', 'allowed']]);
  assert.equal(r.json.tool_events[0].name, 'pc_shell');
  assert.deepEqual(r.json.tool_events[0].arguments, { command: 'ls -la' });
  assert.match(r.json.tool_events[0].result, /offline|no computer|not connected/i, 'it ran (no computer here)');
  assert.match(r.json.content, /^Done: /);
  const conv = (await call('GET', `/api/conversations/${r.json.conversation_id}`)).json;
  assert.equal(conv.mode, 'cowork');

  r = await run(['ask', '--hands-on', 'please run rm -rf /']);
  assert.equal(r.code, 0);
  assert.match(r.err, /Refused pc_shell: there is no terminal to ask in\. Pass --approve once/);
  assert.match(r.err, /\[tool\] pc_shell/);
  assert.match(r.err, /refused/);

  r = await run(['ask', '--hands-on', 'please run make', '--json'], { interactive: true, stdin: ttyIn('3\n') });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json.approvals[0].decision, 'refuse', 'answer 3 = Refuse');
  assert.match(r.err, /Teknik wants to use pc_shell/);

  r = await run(['ask', '--hands-on', 'please run make', '--approve', 'always', '--json']);
  assert.equal(r.json.approvals[0].decision, 'always');
  assert.deepEqual((await call('GET', '/api/settings')).json.auto_approve, ['pc_shell']);
  r = await run(['ask', '--hands-on', 'please run make test', '--json']);
  assert.deepEqual(r.json.approvals, [], 'no question any more');
  assert.equal(r.json.tool_events[0].name, 'pc_shell');
  await call('PATCH', '/api/settings', { auto_approve: [] });
  assert.equal((await run(['ask', 'x', '--approve', 'maybe'])).code, 2);
});

test('ask: --thinking, --forget, --continue and --last', async () => {
  let r = await run(['ask', 'please think about it', '--thinking']);
  assert.equal(r.code, 0);
  assert.match(r.err, /thinking: Thinking it over\./);
  assert.doesNotMatch(r.out, /Thinking it over/, 'thinking stays off stdout');
  r = await run(['ask', 'please think quietly']);
  assert.doesNotMatch(r.err, /Thinking it over/, 'hidden by default');

  r = await run(['ask', 'forget me', '--forget', '--json']);
  assert.equal(r.json.forgotten, true);
  assert.equal((await call('GET', `/api/conversations/${r.json.conversation_id}`)).status, 404);

  const first = (await run(['ask', 'first of a thread', '--json'])).json.conversation_id;
  r = await run(['ask', 'follow up', '--continue', first.slice(0, 8), '--json']);
  assert.equal(r.json.conversation_id, first);
  r = await run(['ask', 'and again', '--last', '--json']);
  assert.equal(r.json.conversation_id, first, 'the most recent one');
  assert.equal((await call('GET', `/api/conversations/${first}`)).json.messages.length, 6);
  assert.equal((await run(['ask', 'x', '--continue', 'zz'])).code, 2);
  assert.equal((await run(['ask', 'x', '--continue', 'ffffffff'])).code, 1);
  assert.equal((await run(['ask', 'x', '--continue', first, '--forget'])).code, 2);
});

test('chat: one message per line without a terminal, slash commands, --json replies', async () => {
  const r = await run(['chat', '--json', '--title', 'Piped chat'], { stdin: lines('hello one', '/title My REPL', '/mode hands-on', 'two lines \\', 'joined', '/nonsense', '//slash kept') });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json.replies.length, 3);
  assert.match(r.json.replies[0].content, /You said: hello one/);
  assert.match(r.json.replies[1].content, /You said: two lines \njoined/);
  assert.match(r.json.replies[2].content, /You said: \/slash kept/);
  assert.match(r.err, /Unknown command \/nonsense/);
  const c = (await call('GET', `/api/conversations/${r.json.conversation_id}`)).json;
  assert.equal(c.title, 'My REPL');
  assert.equal(c.mode, 'cowork');
  assert.equal(c.source, 'cli');

  // Human output: answers on stdout; --continue shows the history first.
  const h = await run(['chat', '--continue', r.json.conversation_id.slice(0, 8), '--history', '2'], { stdin: lines('three') });
  assert.equal(h.code, 0, h.err);
  assert.match(h.out, /^You\n\/slash kept\n\nTeknik\nHello from the Teknik mock model\. You said: \/slash kept\n\nHello from the Teknik mock model\. You said: three\n$/);
  assert.equal((await call('GET', `/api/conversations/${r.json.conversation_id}`)).json.messages.length, 8);
});

test('chat: approvals inline on a terminal (o, a, r), model pick, attachments, quick prompts and history', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-chat-files-'));
  fs.writeFileSync(path.join(dir, 'todo.txt'), 'fix the build\n');
  const input = ['please run make', 'x', 'o', 'please run make', 'r', '/model', '1', `/attach ${path.join(dir, 'todo.txt')}`, 'read this', '/prompts', '/history 2', '/id', '/exit', 'never sent'];
  const r = await run(['chat', '--hands-on', '--json'], { interactive: true, stdin: lines(...input) });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json.replies.length, 3, 'stopped at /exit');
  assert.equal(r.json.replies[0].approvals[0].decision, 'once');
  assert.match(r.err, /Type o, a or r\./, 'a wrong answer asks again');
  assert.equal(r.json.replies[1].approvals[0].decision, 'refuse');
  assert.match(r.json.replies[1].tool_events[0].result, /owner denied/i);
  assert.match(r.err, /Model now: .+\n {2}1\. (\S+)[\s\S]*Model: \1\n/, 'picked number 1');
  assert.match(r.err, /Attached todo\.txt to your next message/);
  assert.match(r.err, /No quick prompts/);
  assert.match(r.err, new RegExp(r.json.conversation_id));
  const c = (await call('GET', `/api/conversations/${r.json.conversation_id}`)).json;
  const last = c.messages.filter((m) => m.role === 'user').at(-1).content;
  assert.match(last, /^read this\n\nFile todo\.txt:\n```txt\nfix the build\n```$/);
  assert.equal(c.model, r.err.match(/\n {2}1\. (\S+)/)[1], 'the picked model is saved on the conversation');
});

test('chats: list, search, show, rename, move, export, delete', async () => {
  const made = (await run(['chats', 'new', 'Invoice', 'questions', '--json'])).json.conversation;
  assert.equal(made.title, 'Invoice questions'); assert.equal(made.source, 'cli');
  await run(['ask', 'where is the invoice from march', '--continue', made.id, '--json']);
  let r = await run(['chats', '--json', '--limit', '3']);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json.data.length, 3);
  assert.equal(r.json.data[0].id, made.id, 'newest first');
  r = await run(['chats']);
  assert.match(r.out, /^ID\s+Changed\s+Kind\s+Title\n/);
  assert.match(r.out, new RegExp(`${made.id.slice(0, 8)}\\s+just now\\s+Terminal\\s+Invoice questions`));
  r = await run(['chats', 'search', 'march', '--json']);
  assert.deepEqual(r.json.data.map((c) => c.id), [made.id]);
  assert.equal((await run(['chats', 'search', 'zebra-nothing'])).out, 'No conversations match "zebra-nothing".\n');

  r = await run(['chats', 'show', made.id.slice(0, 6)]);
  assert.match(r.out, /Title\s+Invoice questions/);
  assert.match(r.out, /You\nwhere is the invoice from march\n\nTeknik\nHello from the Teknik mock model/);
  assert.equal((await run([made.id.slice(0, 8)].length && ['chats', made.id.slice(0, 8), '--json'])).json.id, made.id, 'a bare id shows it');

  r = await run(['chats', 'rename', made.id.slice(0, 8), 'March', 'invoice', '--json']);
  assert.equal(r.json.conversation.title, 'March invoice');
  const proj = await call('POST', '/api/projects', { name: 'Money' });
  assert.equal(proj.status, 201, proj.text);
  r = await run(['chats', 'move', made.id, proj.json.id, '--json']);
  assert.equal(r.json.conversation.project_id, proj.json.id);
  assert.deepEqual((await run(['chats', '--project', proj.json.id, '--json'])).json.data.map((c) => c.id), [made.id]);
  r = await run(['chats', 'move', made.id, 'none', '--json']);
  assert.equal(r.json.conversation.project_id, null);

  r = await run(['chats', 'export', made.id]);
  assert.match(r.out, /^# March invoice\n\n- Conversation: [0-9a-f-]{36}\n- Model: .+\n- Mode: Chat\n- From: Terminal\n/);
  assert.match(r.out, /## You\n\nwhere is the invoice from march\n\n## Teknik\n\nHello from the Teknik mock model/);
  const tool = (await run(['ask', '--hands-on', 'please run ls', '--approve', 'once', '--json'])).json.conversation_id;
  r = await run(['chats', 'export', tool]);
  assert.match(r.out, /> Tool `pc_shell` `\{"command":"ls"\}`\n>\n> (Result|Failed):\n> /);
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-export-')), 'chat.json');
  r = await run(['chats', 'export', made.id, '--out', out, '--json']);
  assert.equal(r.json.format, 'json'); assert.equal(r.json.path, out);
  assert.equal(JSON.parse(fs.readFileSync(out, 'utf8')).id, made.id);
  assert.equal((await run(['chats', 'export', made.id, '--format', 'pdf'])).code, 2);

  r = await run(['chats', 'delete', made.id]);
  assert.equal(r.code, 2, 'no terminal to confirm in'); assert.match(r.err, /--yes/);
  r = await run(['chats', 'delete', made.id], { interactive: true, stdin: ttyIn('n\n') });
  assert.match(r.out, /Kept it/);
  r = await run(['chats', 'delete', made.id, '--yes', '--json']);
  assert.deepEqual(r.json, { action: 'deleted', id: made.id });
  r = await run(['chats', 'show', made.id, '--json']);
  assert.equal(r.code, 1); assert.equal(r.json.error.status, 404);
  assert.equal((await run(['chats', 'frobnicate'])).code, 2);
});

test('approvals: list, allow by number, decide by id, always, deny --all, crew tasks, --watch', async () => {
  const conv = (await call('POST', '/api/conversations', { mode: 'hands-on', title: 'Deploy' })).json.id;
  let w = waitingCall(conv, 'make deploy');
  let callId = await w.waiting;
  let r = await run(['approvals', '--json']);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json.data.length, 1);
  assert.equal(r.json.data[0].id, `conv:${conv}:${callId}`);
  r = await run(['approvals']);
  assert.match(r.out, /^#1 pc_shell \{"command":"make deploy"\}\n {4}Deploy {2}\d+ s ago {2}conv:/);
  r = await run(['approvals', 'allow', '1', '--json']);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json.status, 'allowed'); assert.equal(r.json.tool, 'pc_shell');
  assert.ok((await w.done).some((e) => e.ev === 'tool_result' && !/owner denied/.test(e.data.result)));
  assert.equal((await run(['approvals'])).out, 'Nothing is waiting for your OK.\n');

  w = waitingCall(conv, 'make clean'); callId = await w.waiting;
  r = await run(['decide', `conv:${conv}:${callId}`, 'refuse']);
  assert.match(r.out, /^Refused pc_shell: Deploy/);
  assert.ok((await w.done).some((e) => e.ev === 'tool_result' && /owner denied/.test(e.data.result)));

  w = waitingCall(conv, 'make test'); callId = await w.waiting;
  r = await run(['approvals', 'always', callId, '--json']);
  assert.equal(r.json.decision, 'always');
  assert.deepEqual((await call('GET', '/api/settings')).json.auto_approve, ['pc_shell']);
  await w.done;
  await call('PATCH', '/api/settings', { auto_approve: [] });

  const a = waitingCall(conv, 'one'); await a.waiting;
  const conv2 = (await call('POST', '/api/conversations', { mode: 'hands-on', title: 'Second' })).json.id;
  const b = waitingCall(conv2, 'two'); await b.waiting;
  r = await run(['approvals', 'allow', '2', '--json']);
  assert.equal(r.json.title, 'Second', 'number 2 is the second oldest');
  const c = waitingCall(conv2, 'three'); await c.waiting;
  assert.equal((await run(['approvals', 'deny', '--all'])).code, 2, 'asks first; no terminal');
  r = await run(['approvals', 'deny', '--all', '--yes', '--json']);
  assert.equal(r.json.decided.length, 2);
  assert.ok(r.json.decided.every((d) => d.status === 'refused'));
  await c.done;
  await Promise.all([a.done, b.done]);

  // Crew tasks: listed (with --kind), decided through the same inbox.
  const member = await crew.createMember(uid, { template: 'coder' });
  const t = await crew.addTask(uid, member.id, { title: `${member.name} wants to use pc_shell`, status: 'waiting_approval', created_by: 'member',
    approval: { tool: 'pc_shell', arguments: { command: 'git push' }, call_id: 'call_x', conversation_id: conv, live: true }, conversation_id: conv });
  r = await run(['approvals', '--kind', 'crew', '--json']);
  assert.deepEqual(r.json.data.map((x) => x.id), [`task:${t.id}`]);
  assert.equal((await run(['approvals', '--kind', 'chat', '--json'])).json.data.length, 0);
  r = await run(['approvals']);
  assert.match(r.out, new RegExp(`${member.name}: ${member.name} wants to use pc_shell`));
  assert.match(r.out, /runs when allowed/);
  // --watch: prints what is waiting as JSON lines and stops after --max.
  r = await run(['approvals', '--watch', '--max', '1', '--json']);
  assert.equal(r.code, 0, r.err);
  const out = r.out.trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(out[0].id, `task:${t.id}`);
  assert.deepEqual(out[1], { watched: true, seen: 1, decided: [] });
  assert.equal((await run(['approvals', '--watch', '--interval', '1'])).code, 2);
  // On a terminal --watch asks: 3 = Refuse (Allow once, Always allow, Refuse, Decide later).
  r = await run(['approvals', '--watch', '--max', '1'], { interactive: true, stdin: ttyIn('3\n') });
  assert.match(r.out, /refused/);
  assert.equal((await db.query('SELECT status FROM crew_tasks WHERE id = $1', [t.id])).rows[0].status, 'refused');
  r = await run(['approvals', 'allow', `task:${t.id}`]);
  assert.equal(r.code, 1); assert.match(r.err, /Nothing is waiting/);
  assert.equal((await run(['approvals', 'maybe', '1'])).code, 2);
  assert.equal((await run(['decide', '1', 'perhaps'])).code, 2);
});

test('open: prints the address, hands the id to the desktop app, or says it is not installed', async () => {
  const id = (await run(['ask', 'open me', '--json'])).json.conversation_id;
  let r = await run(['open', id.slice(0, 8), '--print']);
  assert.equal(r.out, `${base}/c/${id}\n`);
  r = await run(['open', '--last', '--print', '--json']);
  assert.deepEqual(r.json, { id, url: `${base}/c/${id}`, opened: null });
  // A stand-in desktop app that writes down its arguments.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-desktop-'));
  const app = path.join(dir, 'teknik-desktop'); const log = path.join(dir, 'args.json');
  fs.writeFileSync(app, `#!${process.execPath}\nrequire('fs').writeFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)));\n`, { mode: 0o755 });
  r = await run(['open', id, '--json'], { env: { TEKNIK_DESKTOP_BIN: app } });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json.opened, 'desktop');
  for (let i = 0; i < 100 && !fs.existsSync(log); i++) await new Promise((res) => setTimeout(res, 20));
  assert.deepEqual(JSON.parse(fs.readFileSync(log, 'utf8')), ['--open', id]);
  r = await run(['open', id, '--desktop']);
  assert.equal(r.code, 1); assert.match(r.err, /desktop app is not installed/);
  assert.equal((await run(['open'])).code, 2);
  assert.equal((await run(['open', id, '--print', '--browser'])).code, 2);
  assert.equal((await run(['open', crypto.randomUUID(), '--print'])).code, 1, 'unknown conversation');
});

test('own-AI profiles: chats work on this computer (WP-T3), Core-only parts get exit 4; no profile is exit 3', async () => {
  const d = tmpDirs();
  fs.mkdirSync(d.config, { recursive: true });
  fs.writeFileSync(path.join(d.config, 'cli.json'), JSON.stringify({ version: 1, current: 'mine', profiles: { mine: { kind: 'local', provider: { preset: 'custom', base_url: 'http://127.0.0.1:1/v1', model: 'm' } } } }));
  const env = { TEKNIK_CORE: '', TEKNIK_API_KEY: '', TEKNIK_CONFIG_DIR: d.config, TEKNIK_HOME: d.home };
  const list = await run(['chats', '--json'], { env });
  assert.equal(list.code, 0, list.err); assert.deepEqual(list.json.data, []);
  for (const argv of [['approvals'], ['decide', '1', 'allow'], ['open', '--last'], ['chat', '--computer', 'vps']]) {
    const r = await run([...argv, '--json'], { env });
    assert.equal(r.code, 4, argv.join(' ')); assert.equal(r.json.error.type, 'needs_core');
  }
  // ask --url reads the page through a Core's tool.
  const url = await run(['ask', 'hi', '--url', 'https://example.com', '--json'], { env });
  assert.equal(url.code, 4); assert.match(url.json.error.message, /Reading a web page needs a Teknik Core/);
  const e = tmpDirs();
  const r = await run(['chats', '--json'], { env: { TEKNIK_CORE: '', TEKNIK_API_KEY: '', TEKNIK_CONFIG_DIR: e.config, TEKNIK_HOME: e.home } });
  assert.equal(r.code, 3);
});

test('shell completion knows the subcommands', async () => {
  const words = async (...w) => (await run(['__complete', '--json', '--', ...w])).json.data;
  assert.deepEqual(await words('chats', ''), ['delete', 'export', 'list', 'move', 'new', 'rename', 'search', 'show']);
  assert.deepEqual(await words('approvals', 'al'), ['allow', 'always']);
  assert.deepEqual(await words('decide', '1', ''), ['allow', 'always', 'refuse']);
  assert.deepEqual(await words('ask', '--approve', ''), ['always', 'ask', 'once', 'refuse']);
});

// ---------- which computer Hands-on uses (WP-R1, docs/contracts.md section 31) ----------
test('chat --computer, /computer, [on <computer>] on tool lines, and teknik computers default', async () => {
  const WebSocket = require('ws');
  const nodes = require('../core/nodes');
  const pcs = {};
  const startPc = (name) => new Promise(async (resolve) => {
    const ws = new WebSocket(`${base.replace('http', 'ws')}/node/connect`, { headers: { authorization: `Bearer ${await auth.createNodeToken(name)}` } });
    const pc = { ws, frames: [] }; pcs[name] = pc;
    ws.on('open', () => { ws.send(JSON.stringify({ t: 'hello', name, version: '9.9.9', models: [], capabilities: { tools: ['pc_shell', 'pc_read_file', 'pc_write_file', 'pc_list_dir'], workspace: `/home/me/${name}`, sandbox: 'bwrap' } })); setTimeout(() => resolve(pc), 150); });
    ws.on('message', (raw) => { const m = JSON.parse(raw); if (m.t !== 'tool') return; pc.frames.push(m); ws.send(JSON.stringify({ t: 'tool_result', id: m.id, ok: true, result: `ran on ${name}` })); });
  });
  await startPc('laptop'); await startPc('vps');
  try {
    // --computer implies Hands-on and stores meta.computer; the card says where it ran.
    let r = await run(['chat', '--computer', 'vps', '--approve', 'once', '--json'], { stdin: lines('please run hostname') });
    assert.equal(r.code, 0, r.err);
    const ev = r.json.replies[0].tool_events[0];
    assert.equal(ev.computer, 'vps'); assert.equal(ev.result, 'ran on vps');
    assert.equal(r.json.replies[0].approvals[0].computer, 'vps');
    assert.equal(pcs.vps.frames.length, 1); assert.equal(pcs.laptop.frames.length, 0);
    // Human output: the tool line says where it runs; the header names the computer on a terminal.
    const human = await run(['chat', '--continue', r.json.conversation_id, '--history', '0', '--approve', 'once'], { stdin: lines('please run hostname') });
    assert.match(human.err, /\[tool\] pc_shell \[on vps\] {2}\{"command":"hostname"\}\n {2}allowed once\n {2}done\n {4}ran on vps/);
    assert.equal(pcs.vps.frames.length, 2);
    pcs.vps.frames.length = 1;
    let c = (await call('GET', `/api/conversations/${r.json.conversation_id}`)).json;
    assert.equal(c.mode, 'cowork'); assert.equal(c.meta.computer, 'vps');
    // The stored conversation shows it too.
    const shown = await run(['chats', 'show', r.json.conversation_id]);
    assert.match(shown.out, /\[tool\] pc_shell \[on vps\]/);

    // /computer in the REPL moves the chat; /computer alone lists them; a bad name is refused.
    r = await run(['chat', '--continue', r.json.conversation_id, '--history', '0', '--approve', 'once', '--json'], { stdin: lines('/computer laptop', 'please run whoami', '/computer', '/computer bad name', '/computer default') });
    assert.equal(r.code, 0, r.err);
    assert.match(r.err, /Hands-on uses laptop in this chat\./);
    assert.match(r.err, /Computer: laptop\n {2}\* laptop {2}online\n {4}vps {2}online/);
    assert.match(r.err, /That is not a computer name/);
    assert.match(r.err, /Hands-on uses your default computer in this chat\./);
    assert.equal(r.json.replies[0].tool_events[0].computer, 'laptop');
    assert.equal(pcs.laptop.frames.length, 1);
    c = (await call('GET', `/api/conversations/${r.json.conversation_id}`)).json;
    assert.equal(c.meta.computer, undefined, '/computer default clears the choice');

    // Nothing chosen with two online: the call fails asking to pick one, nothing runs.
    r = await run(['ask', 'please run ls', '--hands-on', '--approve', 'once', '--json']);
    assert.match(r.json.tool_events[0].result, /^pick a computer for Hands-on first/);
    assert.equal(pcs.laptop.frames.length + pcs.vps.frames.length, 2);

    // teknik computers default [name]
    r = await run(['computers', 'default', 'vps', '--json']);
    assert.equal(r.code, 0, r.err); assert.equal(r.json.default, 'vps');
    assert.equal((await call('GET', '/api/settings')).json.default_computer, 'vps');
    r = await run(['computers', 'default']);
    assert.match(r.out, /^Default computer for Hands-on: vps\n {2}\* vps {2}online\n {4}laptop {2}online|^Default computer for Hands-on: vps\n {4}laptop {2}online\n {2}\* vps {2}online/);
    r = await run(['computers', '--json']);
    assert.equal(r.json.default, 'vps');
    assert.deepEqual(r.json.data.map((x) => [x.name, x.tools]).sort(), [['laptop', true], ['vps', true]]);
    r = await run(['computers']);
    assert.match(r.out, /vps\s+online\s+9\.9\.9.*yes, default/);
    assert.match(r.out, /Hands-on uses vps unless a chat picks another/);
    r = await run(['ask', 'please run uptime', '--hands-on', '--approve', 'once', '--json']);
    assert.equal(r.json.tool_events[0].computer, 'vps');
    assert.equal((await run(['computers', 'default', 'bad name', '--json'])).code, 2);
    assert.equal((await run(['computers', 'default', 'vps', '--clear', '--json'])).code, 2);
    r = await run(['computers', 'default', '--clear', '--json']);
    assert.equal(r.json.default, null);
    assert.equal((await run(['chat', '--computer', 'no good', '--json'], { stdin: lines('hi') })).code, 2);
  } finally {
    for (const pc of Object.values(pcs)) pc.ws.close();
    for (let i = 0; i < 50 && nodes.list().length; i++) await new Promise((res) => setTimeout(res, 20));
  }
});
