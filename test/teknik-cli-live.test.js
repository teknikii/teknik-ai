'use strict';
// `teknik chat --share` / `/share` and `teknik live` (packages/cli, WP-R5b; docs/contracts.md section 35) against a
// real Teknik Core with the mock model from test/cli-mock-model.js. Database: in-memory PGlite; the live .env is
// never read.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { PassThrough } = require('stream');
process.env.TEKNIK_DB = 'pglite'; process.env.TEKNIK_PGLITE_DIR = 'memory://'; process.env.NODE_ENV = 'test';
process.env.TEKNIK_FILES_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-files-cli-live-'));
process.env.TEKNIK_SECRET_KEY = crypto.randomBytes(32).toString('base64');
process.env.TEKNIK_ENV_FILE = path.join(os.tmpdir(), `teknik-cli-live-no-env-${process.pid}`);

const db = require('../core/db');
const auth = require('../core/auth');
const live = require('../core/live');
const mockModel = require('./cli-mock-model');
const { createServer } = require('../core/server');
const { main } = require('../packages/cli/router');

let core; let base; let mock; let key;

function tmpDirs() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-cli-live-'));
  return { config: path.join(d, 'config'), home: path.join(d, 'home'), root: d };
}
const D = tmpDirs();
function cleanEnv(extra = {}) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^TEKNIK_/.test(k) && k !== 'NO_COLOR') env[k] = v;
  return { ...env, TEKNIK_CONFIG_DIR: D.config, TEKNIK_HOME: D.home, NO_COLOR: '1', TEKNIK_CORE: base, TEKNIK_API_KEY: key, TEKNIK_POLL_MS: '100', ...extra };
}
function sink() { const s = { text: '', write(c) { s.text += c; return true; }, isTTY: false }; return s; }
async function run(argv, { env = {}, stdin, interactive = false, signal } = {}) {
  const stdout = sink(); const stderr = sink();
  const code = await main(argv, { env: cleanEnv(env), stdout, stderr, interactive, signal, stdin: stdin || new PassThrough().end() });
  let json = null; try { json = JSON.parse(stdout.text); } catch { /* not json */ }
  return { code, out: stdout.text, err: stderr.text, json };
}
// A REPL left running: write lines to it, read what it printed, end it.
const running = new Set(); // REPLs and watchers a failed test left open, closed after each test
function repl(argv, { interactive = true, env = {} } = {}) {
  const stdin = new PassThrough(); const stdout = sink(); const stderr = sink();
  const done = main(argv, { env: cleanEnv(env), stdout, stderr, interactive, stdin });
  running.add(() => stdin.end());
  return { stdin, stdout, stderr, done, say(l) { stdin.write(`${l}\n`); }, async end() { stdin.end(); return done; } };
}
// Runs a command in the background (watch), with a stop switch.
function background(argv) {
  const ac = new AbortController(); const stdout = sink(); const stderr = sink();
  const done = main(argv, { env: cleanEnv(), stdout, stderr, signal: ac.signal, stdin: new PassThrough().end() });
  running.add(() => ac.abort());
  return { stdout, stderr, done, stop: () => ac.abort() };
}

async function call(method, p, body) {
  const r = await fetch(base + p, { method, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: r.status, json, text };
}
async function waitFor(fn, what, ms = 8000) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 40));
  }
}
const openSessions = async () => ((await call('GET', '/api/live')).json.data || []).filter((s) => s.state !== 'ended');
const eventsOf = async (id) => (await call('GET', `/api/live/${id}`)).json.events || [];
const textOf = (events) => events.filter((e) => e.type === 'text').map((e) => e.delta).join('');

test.before(async () => {
  await db.migrate();
  key = await auth.createApiKey('owner', 'cli live test');
  // Permission modes: new chats default to Auto; these checks are about approvals as Ask mode (today's behaviour) makes them.
  await require('../core/settings').patch((await db.query("SELECT id FROM users WHERE name = 'owner'")).rows[0].id, { permissions: { default_mode: 'ask' } });
  mock = await mockModel.start(0);
  core = createServer();
  await new Promise((r) => core.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${core.address().port}`;
  const p = await call('POST', '/api/providers', { name: 'Mock', kind: 'openai', base_url: `${mock.base}/v1`, default_model: 'mock-coder', models: ['mock-coder'] });
  assert.equal(p.status, 201, p.text);
});
test.afterEach(() => { for (const f of running) f(); running.clear(); live._reset(); });
test.after(async () => { live._reset(); mock.server.close(); core.closeAllConnections?.(); core.close(); await auth.stopRevokeListener().catch(() => {}); await db.pool.end(); });

test('chat --share: the app sees the chat live, its messages are answered in the REPL, live watch mirrors it, Stop sharing ends it', async () => {
  const r = repl(['chat', '--share']);
  const [s] = await waitFor(async () => { const l = await openSessions(); return l.length ? l : null; }, 'the shared session');
  assert.equal(s.kind, 'chat'); assert.equal(s.mode, 'full');
  assert.match(s.conversation_id, /^[0-9a-f-]{36}$/);
  assert.equal(s.agent.name, 'teknik chat');
  assert.match(r.stderr.text, /Shared with http:\/\/127\.0\.0\.1:\d+ \(your account\)\. The app can send messages and approve\. \/unshare stops\./);

  // A second terminal mirrors it (by the start of the id), as JSON lines.
  const w = background(['live', 'watch', s.id.slice(0, 6), '--json']);
  const humanWatch = background(['live', 'watch', s.id]);

  // Typed here: the app sees the message and the streamed answer.
  r.say('hello from the terminal');
  let ev = await waitFor(async () => { const e = await eventsOf(s.id); return /You said: hello from the terminal/.test(textOf(e)) && e.some((x) => x.type === 'status' && x.state === 'idle' && x.seq > 3) ? e : null; }, 'the terminal turn');
  assert.ok(ev.some((e) => e.type === 'hello' && e.agent === 'teknik chat'));
  assert.ok(ev.some((e) => e.type === 'user_message' && e.text === 'hello from the terminal' && e.from === 'terminal'));
  assert.ok(ev.some((e) => e.type === 'text_end'));
  assert.ok(ev.some((e) => e.type === 'status' && e.state === 'busy'));
  assert.match(r.stdout.text, /You said: hello from the terminal/);

  // From the phone: submitted as if typed; the REPL shows it and the answer.
  const inp = await call('POST', `/api/live/${s.id}/input`, { type: 'message', text: 'hi from the phone' });
  assert.equal(inp.status, 202, inp.text);
  await waitFor(() => /You said: hi from the phone/.test(r.stdout.text), 'the phone message answered in the REPL');
  assert.match(r.stderr.text, /> hi from the phone {2}\(from the app\)/);
  ev = await waitFor(async () => { const e = await eventsOf(s.id); return /You said: hi from the phone/.test(textOf(e)) ? e : null; }, 'the app turn');
  assert.ok(ev.some((e) => e.type === 'user_message' && e.text === 'hi from the phone' && e.from === 'app'));
  // The conversation holds both turns (the app's message too).
  const conv = await call('GET', `/api/conversations/${s.conversation_id}`);
  assert.deepEqual(conv.json.messages.filter((m) => m.role === 'user').map((m) => m.content), ['hello from the terminal', 'hi from the phone']);

  // teknik live send: the same as the app's composer.
  const sent = await run(['live', 'send', s.id.slice(0, 8), 'and from another terminal', '--json']);
  assert.equal(sent.code, 0, sent.err); assert.deepEqual(sent.json, { id: s.id, sent: true });
  await waitFor(() => /You said: and from another terminal/.test(r.stdout.text), 'the live send answered');

  // teknik live lists it.
  const l = await run(['live', '--json']);
  assert.equal(l.code, 0, l.err);
  assert.deepEqual(l.json.data.map((x) => x.id), [s.id]);
  const lh = await run(['live']);
  assert.match(lh.out, /ID\s+KIND\s+MODE\s+STATE/); assert.match(lh.out, new RegExp(`${s.id.slice(0, 8)}\\s+chat\\s+full`));

  // "Stop sharing" in the app: the REPL says so and keeps working; the watchers end.
  const del = await call('DELETE', `/api/live/${s.id}`);
  assert.equal(del.status, 200, del.text);
  await waitFor(() => /Sharing was stopped from the Teknik app\. This chat keeps running here\./.test(r.stderr.text), 'the stop notice');
  const wcode = await w.done;
  assert.equal(wcode, 0, w.stderr.text);
  const lines = w.stdout.text.trim().split('\n').map((x) => JSON.parse(x));
  const summary = lines.pop();
  assert.equal(summary.id, s.id); assert.equal(summary.ended, 'stopped');
  assert.ok(lines.some((e) => e.type === 'user_message' && e.from === 'app' && e.text === 'hi from the phone'), 'watch saw the app message');
  assert.match(textOf(lines), /You said: hello from the terminal/, 'watch saw the answer');
  assert.equal(await humanWatch.done, 0);
  assert.match(humanWatch.stdout.text, /> hello from the terminal\n/);
  assert.match(humanWatch.stdout.text, /> hi from the phone {2}\(from the app\)\n/);
  assert.match(humanWatch.stdout.text, /You said: hi from the phone/);
  assert.match(humanWatch.stderr.text, /Sharing was stopped\. The session keeps running in its terminal\./);

  r.say('after the stop');
  await waitFor(() => /You said: after the stop/.test(r.stdout.text), 'the chat going on');
  assert.equal((await openSessions()).length, 0, 'not shared again on its own');
  assert.equal(await r.end(), 0, r.stderr.text);
});

test('approvals: answered in the app, the REPL stops asking; interrupt from the app stops the answer', async () => {
  const r = repl(['chat', '--hands-on', '--share']);
  const [s] = await waitFor(async () => { const l = await openSessions(); return l.length ? l : null; }, 'the shared session');

  // The app sends a Hands-on request; the REPL asks; the phone answers in the approvals inbox first.
  await call('POST', `/api/live/${s.id}/input`, { type: 'message', text: 'please run make' });
  const item = await waitFor(async () => ((await call('GET', '/api/approvals')).json.data || []).find((a) => a.id.startsWith(`conv:${s.conversation_id}:`)), 'the approval');
  await waitFor(() => /Allow\? \(o\)nce, \(a\)lways, \(r\)efuse: /.test(r.stderr.text), 'the REPL question');
  // The live page sees the call and that it waits (the answer itself is the conversation's approval item).
  await waitFor(async () => {
    const e = await eventsOf(s.id);
    return e.some((x) => x.type === 'tool' && x.name === 'pc_shell' && x.status === 'running' && /make/.test(x.input_preview))
      && e.some((x) => x.type === 'status' && /waiting for your OK: pc_shell/.test(x.step || ''));
  }, 'the tool and waiting events');
  const d = await call('POST', `/api/approvals/${encodeURIComponent(item.id)}/decide`, { decision: 'once' });
  assert.equal(d.status, 200, d.text);
  await waitFor(() => /answered in the app/.test(r.stderr.text), 'the REPL noticing');
  await waitFor(async () => (await eventsOf(s.id)).some((e) => e.type === 'tool' && e.name === 'pc_shell' && e.status !== 'running'), 'the tool result event');

  // The REPL still answers its own questions afterwards (typed o).
  r.say('please run ls');
  await waitFor(() => (r.stderr.text.match(/Allow\? \(o\)nce/g) || []).length === 2, 'the second question');
  r.say('o');
  await waitFor(() => /allowed once/.test(r.stderr.text), 'allowed in the terminal');

  // Interrupt from the app while the REPL is asking: the turn stops and the call is refused.
  await waitFor(async () => (await eventsOf(s.id)).filter((e) => e.type === 'status' && e.state === 'idle').length >= 3, 'idle again');
  await call('POST', `/api/live/${s.id}/input`, { type: 'message', text: 'please run sleep 100' });
  await waitFor(() => (r.stderr.text.match(/Allow\? \(o\)nce/g) || []).length === 3, 'the third question');
  const it = await call('POST', `/api/live/${s.id}/input`, { type: 'interrupt' });
  assert.equal(it.status, 202);
  await waitFor(() => /\(stopped from the app\)/.test(r.stderr.text), 'the interrupt');
  await waitFor(() => /\(stopped\)/.test(r.stderr.text), 'the turn stopped');

  // /exit ends sharing (reason exit), the session shows as ended.
  r.say('/exit');
  assert.equal(await r.done, 0, r.stderr.text);
  const g = await call('GET', `/api/live/${s.id}`);
  assert.equal(g.json.state, 'ended');
  assert.ok(g.json.events.some((e) => e.type === 'ended' && e.reason === 'exit'));
});

test('/share view, /unshare, /share again, /new keeps sharing; view-only refuses input', async () => {
  const r = repl(['chat'], { interactive: false });
  r.say('first message');
  await waitFor(() => /You said: first message/.test(r.stdout.text), 'the first turn');
  assert.equal((await openSessions()).length, 0, 'not shared without asking');

  r.say('/share view');
  const [v] = await waitFor(async () => { const l = await openSessions(); return l.length ? l : null; }, 'the view-only session');
  assert.equal(v.mode, 'view');
  assert.match(r.stderr.text, /The app can watch\. \/unshare stops\./);
  const conv = v.conversation_id;
  const no = await call('POST', `/api/live/${v.id}/input`, { type: 'message', text: 'x' });
  assert.equal(no.status, 409); assert.equal(no.json.error.type, 'view_only');
  const cli = await run(['live', 'send', v.id, 'x', '--json']);
  assert.equal(cli.code, 1); assert.equal(cli.json.error.type, 'view_only');

  r.say('/unshare');
  await waitFor(async () => (await call('GET', `/api/live/${v.id}`)).json.state === 'ended', 'unshared');
  assert.ok((await eventsOf(v.id)).some((e) => e.type === 'ended' && e.reason === 'unshared'));
  assert.match(r.stderr.text, /Stopped sharing\. The chat goes on here\./);

  r.say('/share');
  const [f] = await waitFor(async () => { const l = await openSessions(); return l.length ? l : null; }, 'the full session');
  assert.equal(f.mode, 'full'); assert.equal(f.conversation_id, conv, 'the same conversation');
  r.say('/share');
  await waitFor(() => /Already shared\. \/unshare stops\./.test(r.stderr.text), 'already shared');

  r.say('/new');
  const [n] = await waitFor(async () => { const l = (await openSessions()).filter((x) => x.id !== f.id); return l.length ? l : null; }, 'the new chat shared');
  assert.notEqual(n.conversation_id, conv);
  assert.equal((await call('GET', `/api/live/${f.id}`)).json.state, 'ended');
  assert.match(r.stderr.text, /New conversation, shared like the last one\./);

  // teknik live stop from another terminal.
  const st = await run(['live', 'stop', n.id]);
  assert.equal(st.code, 0, st.err); assert.match(st.out, /Stopped sharing/);
  const again = await run(['live', 'stop', n.id, '--json']);
  assert.equal(again.code, 1); assert.equal(again.json.error.type, 'not_found');
  await waitFor(() => /Sharing was stopped from the Teknik app/.test(r.stderr.text), 'the REPL told');
  assert.equal(await r.end(), 0, r.stderr.text);
});

test('a Core that forgot the session (restart): the REPL shares again under a new id', async () => {
  const r = repl(['chat', '--share'], { interactive: false });
  const [s] = await waitFor(async () => { const l = await openSessions(); return l.length ? l : null; }, 'the shared session');
  // What a restart looks like to the host: its stream drops and the id is unknown.
  const sess = live._sessions.get(s.id);
  await waitFor(() => sess.hostRes, 'the host stream');
  live._sessions.delete(s.id);
  sess.hostRes.destroy();
  const [n] = await waitFor(async () => { const l = await openSessions(); return l.length ? l : null; }, 'shared again', 15000);
  assert.notEqual(n.id, s.id); assert.equal(n.conversation_id, s.conversation_id);
  await waitFor(() => /Sharing again \(the Core restarted\)\./.test(r.stderr.text), 'the note');
  r.say('still here');
  await waitFor(async () => /You said: still here/.test(textOf(await eventsOf(n.id))), 'events on the new id');
  assert.equal(await r.end(), 0, r.stderr.text);
});

test('own-AI profiles: sharing and teknik live need a Core (exit 4); bad --share and ids are usage errors', async () => {
  const d = tmpDirs();
  fs.mkdirSync(d.config, { recursive: true });
  fs.writeFileSync(path.join(d.config, 'cli.json'), JSON.stringify({ version: 1, current: 'mine', profiles: { mine: { kind: 'local', provider: { preset: 'custom', base_url: 'http://127.0.0.1:1/v1', model: 'm' } } } }));
  const env = { TEKNIK_CORE: '', TEKNIK_API_KEY: '', TEKNIK_CONFIG_DIR: d.config, TEKNIK_HOME: d.home };
  for (const argv of [['chat', '--share'], ['chat', '--share=view'], ['live'], ['live', 'watch', 'abcdef']]) {
    const x = await run([...argv, '--json'], { env });
    assert.equal(x.code, 4, argv.join(' ')); assert.equal(x.json.error.type, 'needs_core');
  }
  const sh = await run(['chat', '--share'], { env });
  assert.match(sh.err, /Sharing a chat needs a Teknik Core/);
  // /share inside an own-AI chat says the same and the chat goes on.
  const bad = await run(['chat', '--share=everyone', '--json']);
  assert.equal(bad.code, 2); assert.match(bad.json.error.message, /--share is --share or --share=view/);
  const none = await run(['live', 'watch', 'zzzzzz', '--json']);
  assert.equal(none.code, 1); assert.equal(none.json.error.type, 'not_found');
  const evil = await run(['live', 'watch', '../x', '--json']);
  assert.equal(evil.code, 2);
  const empty = await run(['live']);
  assert.equal(empty.code, 0); assert.match(empty.out, /Nothing is shared right now/);
});
