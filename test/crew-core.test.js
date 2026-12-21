'use strict';
// Teknik Crew core: members, threads, the crew room (addressing + routing), hand-offs and their limits,
// notes, approvals on the task board (Allow once / Always allow / Refuse, live and after the fact),
// routines, trigger(), and the Morning brief without connectors. A scriptable OpenAI-compatible mock
// plays the model; commands in the user text (#note, #handoff, #shell, #task) make it call tools.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const fs = require('fs');
const http = require('http');
const crypto = require('crypto');

const envFile = fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8');
process.env.DATABASE_URL = envFile.match(/DATABASE_URL=(.*)/)[1].replace(/\/teknik_ai$/, '/teknik_ai_test_crew');
process.env.NODE_ENV = 'test';
process.env.TEKNIK_SECRET_KEY = crypto.randomBytes(32).toString('base64');
process.env.TEKNIK_FILES_DIR = path.join(require('os').tmpdir(), `teknik-files-crew-${process.pid}`);

const db = require('../core/db');
const auth = require('../core/auth');
const tools = require('../core/tools');
const crew = require('../core/crew');
const { createServer } = require('../core/server');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let core, base, key, otherKey, mock, mockBase;
const seen = []; // chat requests the mock received
let routeAnswer = 'Max';

// ---------- scriptable model ----------
function lastUserText(msgs) {
  const u = [...msgs].reverse().find((m) => m.role === 'user');
  if (!u) return '';
  return typeof u.content === 'string' ? u.content : u.content.filter((p) => p.type === 'text').map((p) => p.text).join(' ');
}
function whoAmI(msgs) { const m = String(msgs[0].content).match(/In this conversation you are ([^,.\n]+)/); return m ? m[1].trim() : 'Teknik'; }
function reply(body) {
  const msgs = body.messages;
  const me = whoAmI(msgs);
  const last = msgs.at(-1);
  if (last.role === 'tool') return { text: `${me} done: ${String(last.content).slice(0, 80)}` };
  const t = lastUserText(msgs);
  const tool = (name, args) => ({ tool: { name, args } });
  let m;
  if ((m = t.match(/#note (.+)$/m))) return tool('crew_note_add', { text: m[1] });
  if ((m = t.match(/#handoff (\w+): (.+)$/m))) return tool('hand_to_crewmate', { name: m[1], message: m[2] });
  if ((m = t.match(/#shell (.+)$/m))) return tool('pc_shell', { command: m[1] });
  if ((m = t.match(/#task (.+)$/m))) return tool('crew_task_add', { title: m[1] });
  return { text: `I am ${me}. You said: ${t.slice(0, 200)}` };
}
function sse(r) {
  const ev = [];
  if (r.tool) ev.push({ choices: [{ delta: { tool_calls: [{ index: 0, id: `call_${crypto.randomUUID().slice(0, 8)}`, type: 'function', function: { name: r.tool.name, arguments: JSON.stringify(r.tool.args) } }] } }] });
  else for (const w of r.text.match(/[\s\S]{1,12}/g) || ['']) ev.push({ choices: [{ delta: { content: w } }] });
  ev.push({ choices: [], usage: { prompt_tokens: 3, completion_tokens: 2 } });
  return ev.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('') + 'data: [DONE]\n\n';
}
function startMock() {
  return new Promise((resolve) => {
    mock = http.createServer((req, res) => {
      if (req.url.endsWith('/models')) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ data: [{ id: 'crew-model' }] })); }
      let b = ''; req.on('data', (c) => { b += c; });
      req.on('end', () => {
        const body = JSON.parse(b || '{}');
        seen.push(body);
        if (!body.stream) {
          const sys = String(body.messages[0].content);
          const text = /Pick who on the crew/.test(sys) ? routeAnswer : reply(body).text || 'ok';
          res.writeHead(200, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: text } }] }));
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(sse(reply(body)));
      });
    });
    mock.listen(0, '127.0.0.1', () => { mockBase = `http://127.0.0.1:${mock.address().port}`; resolve(); });
  });
}

async function call(method, p, body, k = key) {
  const r = await fetch(base + p, { method, headers: { authorization: `Bearer ${k}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* sse */ }
  return { status: r.status, json, text };
}
const events = (text) => text.split('\n\n').filter(Boolean).map((b) => ({ ev: b.match(/^event: (\w+)/)[1], data: JSON.parse(b.split('\ndata: ')[1]) }));

// Stream a message and react to events as they arrive (for approvals).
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
async function thread(memberId) { return (await call('GET', `/api/crew/members/${memberId}`)).json.thread_id; }
const ids = {};

test.before(async () => {
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await db.migrate();
  tools._setSearchOk(false);
  key = await auth.createApiKey('owner', 'test');
  // Permission modes: new chats default to Auto; these checks are about approvals as Ask mode (today's behaviour) makes them.
  await require('../core/settings').patch((await db.query("SELECT id FROM users WHERE name = 'owner'")).rows[0].id, { permissions: { default_mode: 'ask' } });
  otherKey = await auth.createApiKey('someone-else', 'k');
  await startMock();
  core = createServer();
  await new Promise((r) => core.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${core.address().port}`;
  const p = await call('POST', '/api/providers', { name: 'Mock', kind: 'openai', base_url: `${mockBase}/v1`, default_model: 'crew-model', models: ['crew-model'] });
  assert.equal(p.status, 201, p.text);
});
test.after(async () => { mock.close(); core.closeAllConnections?.(); core.close(); await db.pool.end(); });

test('hire from templates, name rules, faces, notes limits, rename follows the thread', async () => {
  const ov = (await call('GET', '/api/crew')).json;
  assert.ok(ov.templates.some((t) => t.id === 'inbox' && t.tools.includes('mail_*')));
  assert.ok(ov.faces.length >= 6);
  const ava = await call('POST', '/api/crew/members', { template: 'researcher' });
  assert.equal(ava.status, 201); assert.equal(ava.json.name, 'Ava'); assert.ok(ava.json.tools.includes('web_search'));
  ids.ava = ava.json.id;
  ids.max = (await call('POST', '/api/crew/members', { template: 'inbox' })).json.id;
  assert.equal((await call('POST', '/api/crew/members', { name: 'ava', role: 'x' })).status, 409, 'names are unique, any case');
  assert.equal((await call('POST', '/api/crew/members', { name: 'Crew' })).status, 400, 'reserved word');
  assert.equal((await call('POST', '/api/crew/members', { name: 'Zed', face: 'moon' })).status, 400, 'unknown face');
  assert.equal((await call('PATCH', `/api/crew/members/${ids.ava}`, { notes: Array.from({ length: 21 }, (_, i) => `n${i}`) })).status, 400);
  assert.equal((await call('PATCH', `/api/crew/members/${ids.ava}`, { notes: ['x'.repeat(301)] })).status, 400);
  const t = await thread(ids.ava);
  const tmp = (await call('POST', '/api/crew/members', { name: 'Temp', role: 'Tester', face: 'ring' })).json;
  const tt = await thread(tmp.id);
  await call('PATCH', `/api/crew/members/${tmp.id}`, { name: 'Tempo' });
  assert.equal((await call('GET', `/api/conversations/${tt}`)).json.title, 'Tempo');
  await call('DELETE', `/api/crew/members/${tmp.id}`);
  assert.equal((await call('GET', `/api/conversations/${tt}`)).status, 404, 'thread goes with the member');
  assert.ok(t);
  assert.equal((await call('GET', `/api/crew/members/${ids.ava}`, undefined, otherKey)).status, 404, 'private to the owner');
});

test('a member thread uses the persona, notes and allowed tools, and saves who spoke', async () => {
  await call('PATCH', `/api/crew/members/${ids.ava}`, { notes: ['Owner prefers short answers.'] });
  const t = await thread(ids.ava);
  const ev = events((await call('POST', `/api/conversations/${t}/messages`, { content: 'hello there' })).text);
  assert.equal(ev[0].ev, 'start'); assert.equal(ev[0].data.member.name, 'Ava');
  assert.equal(ev.at(-1).ev, 'done'); assert.match(ev.at(-1).data.content, /^I am Ava\. You said: hello there/);
  const req = seen.at(-1);
  assert.match(req.messages[0].content, /you are Ava, the owner's Researcher/);
  assert.match(req.messages[0].content, /1\. Owner prefers short answers\./);
  const names = req.tools.map((x) => x.function.name);
  assert.ok(names.includes('crew_note_add') && names.includes('hand_to_crewmate'));
  assert.ok(!names.includes('pc_shell'), 'only the allowed tools');
  const msgs = (await call('GET', `/api/conversations/${t}`)).json.messages;
  assert.equal(String(msgs.at(-1).crew_id ?? (await db.query('SELECT crew_id FROM messages WHERE conversation_id = $1 ORDER BY id DESC LIMIT 1', [t])).rows[0].crew_id), String(ids.ava));
  const list = (await call('GET', '/api/conversations')).json.data;
  assert.ok(!list.some((c) => c.id === t), 'crew threads stay out of the main chat list');
});

test('members keep their own notes with crew_note_add', async () => {
  const t = await thread(ids.ava);
  await call('POST', `/api/conversations/${t}/messages`, { content: '#note Owner has an RX 6900 XT' });
  const m = (await call('GET', `/api/crew/members/${ids.ava}`)).json;
  assert.deepEqual(m.notes, ['Owner prefers short answers.', 'Owner has an RX 6900 XT']);
});

test('crew room: names at the start pick who answers, in order, and they see each other', async () => {
  const room = (await call('GET', '/api/crew/room')).json.id;
  const ev = events((await call('POST', `/api/conversations/${room}/messages`, { content: 'Ava and Max, what do you each do?' })).text);
  assert.deepEqual(ev.filter((e) => e.ev === 'speaker').map((e) => e.data.name), ['Ava', 'Max']);
  assert.equal(ev.at(-1).ev, 'room_done');
  const maxReq = seen.at(-1);
  assert.match(maxReq.messages[0].content, /you are Max/);
  assert.ok(maxReq.messages.some((m) => m.role === 'assistant' && /^\[Ava said\] I am Ava/.test(m.content)), 'Max sees what Ava said, labelled');
  const all = events((await call('POST', `/api/conversations/${room}/messages`, { content: 'crew, roll call' })).text);
  assert.equal(all.filter((e) => e.ev === 'speaker').length, 2);
  assert.equal(crew.parseAddress('Avalanche warning today', [{ id: 1, name: 'Ava', enabled: true }]), null, 'a name inside a word is not an address');
  assert.equal(crew.parseAddress('Ava is great, right?', [{ id: 1, name: 'Ava', enabled: true }]), null, 'a sentence that starts with a name is not an address');
});

test('crew room: an unaddressed message goes through one routing call', async () => {
  const room = (await call('GET', '/api/crew/room')).json.id;
  routeAnswer = 'Max';
  const before = seen.length;
  const ev = events((await call('POST', `/api/conversations/${room}/messages`, { content: 'any new mail worth reading?' })).text);
  assert.deepEqual(ev.filter((e) => e.ev === 'speaker').map((e) => e.data.name), ['Max']);
  const routing = seen.slice(before).filter((b) => !b.stream);
  assert.equal(routing.length, 1); assert.match(routing[0].messages[0].content, /Pick who on the crew should answer/);
  routeAnswer = 'nobody I know';
  const ev2 = events((await call('POST', `/api/conversations/${room}/messages`, { content: 'hmm' })).text);
  assert.deepEqual(ev2.filter((e) => e.ev === 'speaker').map((e) => e.data.name), ['Ava'], 'falls back to the first member');
});

test('hand-offs: the crewmate answers in their own thread, at most 2 hops, never back to someone in the chain', async () => {
  ids.june = (await call('POST', '/api/crew/members', { template: 'planner' })).json.id;
  const t = await thread(ids.ava);
  const ev = events((await call('POST', `/api/conversations/${t}/messages`, { content: '#handoff Max: #handoff June: plan my week' })).text);
  const res = ev.find((e) => e.ev === 'tool_result' && e.data.name === 'hand_to_crewmate').data;
  assert.equal(res.ok, true); assert.match(res.result, /^Max answered: Max done: June answered: I am June/);
  const maxThread = (await call('GET', `/api/conversations/${await thread(ids.max)}`)).json.messages;
  assert.ok(maxThread.some((m) => m.role === 'user' && /^\[Ava handed this to you\] #handoff June/.test(m.content)));
  const juneReq = seen.filter((b) => b.stream && /you are June/.test(b.messages[0].content)).at(-1);
  assert.ok(!juneReq.tools.some((x) => x.function.name === 'hand_to_crewmate'), 'third member in a chain cannot hand off again');
  const maxReq = seen.filter((b) => b.stream && /you are Max/.test(b.messages[0].content) && b.messages.some((m) => m.role === 'user' && /\[Ava handed this to you\]/.test(typeof m.content === 'string' ? m.content : ''))).find((b) => b.tools.some((x) => x.function.name === 'hand_to_crewmate'));
  const desc = maxReq.tools.find((x) => x.function.name === 'hand_to_crewmate').function.description;
  assert.ok(!/Ava/.test(desc), 'no hand-off back to Ava');
});

test('approvals: Allow once asks again next time, Always allow stops asking, Refuse never runs', async () => {
  ids.rio = (await call('POST', '/api/crew/members', { template: 'coder' })).json.id;
  const t = await thread(ids.rio);
  const decideOn = (decision) => async (e) => {
    if (e.ev !== 'approval_required') return;
    const tasks = (await call('GET', '/api/crew/tasks?status=waiting_approval')).json.data;
    assert.equal(tasks[0].approval.tool, 'pc_shell'); assert.equal(tasks[0].member_name, 'Rio');
    const r = await call('POST', '/api/crew/approvals', { conversation_id: t, call_id: e.data.call_id, decision });
    assert.equal(r.status, 200, r.text);
  };
  let ev = await streamSend(t, '#shell ls', decideOn('once'));
  assert.ok(ev.some((e) => e.ev === 'approval_required'));
  assert.match(ev.find((e) => e.ev === 'tool_result').data.result, /Your computer is offline/, 'approved, so it ran (no computer here)');
  ev = await streamSend(t, '#shell ls -la', decideOn('always'));
  assert.ok(ev.some((e) => e.ev === 'approval_required'), 'once did not stick');
  assert.deepEqual((await call('GET', `/api/crew/members/${ids.rio}`)).json.always_allow, ['pc_shell']);
  ev = await streamSend(t, '#shell pwd');
  assert.ok(!ev.some((e) => e.ev === 'approval_required'), 'always allow skips the question');
  // Max never got always-allow: refuse it
  const mt = await thread(ids.max);
  await call('PATCH', `/api/crew/members/${ids.max}`, { tools: ['pc_shell', 'mail_*'] });
  ev = await streamSend(mt, '#shell rm -rf /', async (e) => {
    if (e.ev === 'approval_required') await call('POST', '/api/crew/approvals', { conversation_id: mt, call_id: e.data.call_id, decision: 'refuse' });
  });
  const tr = ev.find((e) => e.ev === 'tool_result').data;
  assert.equal(tr.ok, false); assert.match(tr.result, /denied/);
  const refused = (await call('GET', '/api/crew/tasks?status=refused')).json.data;
  assert.equal(refused[0].member_name, 'Max');
  assert.equal((await call('POST', `/api/crew/tasks/${refused[0].id}/decide`, { decision: 'once' })).status, 409, 'decided tasks stay decided');
  assert.equal((await call('POST', `/api/crew/tasks/${refused[0].id}/decide`, { decision: 'once' }, otherKey)).status, 404);
});

test('approvals in the background: a routine waits for the board, and stale approvals still run', async () => {
  const r = (await call('POST', '/api/crew/routines', { member_id: ids.max, name: 'Cleanup', kind: 'schedule', when: 'every day at 3am', prompt: '#shell du -sh .' })).json;
  const row = (await db.query('SELECT * FROM crew_routines WHERE id = $1', [r.id])).rows[0];
  const running = crew.runRoutine(row, { manual: true });
  let task;
  for (let i = 0; i < 50 && !task; i++) { await sleep(100); task = (await call('GET', '/api/crew/tasks?status=waiting_approval')).json.data[0]; }
  assert.ok(task, 'the routine put its approval on the board');
  assert.equal((await call('GET', `/api/crew/members/${ids.max}`)).json.status, 'waiting');
  assert.equal((await call('POST', `/api/crew/tasks/${task.id}/decide`, { decision: 'once' })).json.live, true);
  const out = await running;
  assert.equal(out.ok, true);
  assert.equal((await call('GET', `/api/crew/members/${ids.max}`)).json.status, 'idle');
  // A stale one (nobody waiting any more): approving runs the action and the member picks the thread up again.
  const mt = await thread(ids.max);
  const stale = await crew.addTask(1, ids.max, { title: 'Max wants to use pc_list_dir', status: 'waiting_approval', created_by: 'member',
    approval: { tool: 'pc_list_dir', arguments: { path: '.' }, call_id: 'call_old', conversation_id: mt, live: false }, conversation_id: mt });
  const d = (await call('POST', `/api/crew/tasks/${stale.id}/decide`, { decision: 'once' })).json;
  assert.equal(d.live, false); assert.match(d.result, /offline/);
  for (let i = 0; i < 30; i++) { await sleep(100); if ((await call('GET', `/api/crew/members/${ids.max}`)).json.status === 'idle') break; }
  const msgs = (await call('GET', `/api/conversations/${mt}`)).json.messages;
  assert.ok(msgs.some((m) => m.role === 'user' && /^\[The owner approved pc_list_dir/.test(m.content)));
});

test('routines: plain English schedules in the owner time zone, due ones run on tick', async () => {
  assert.equal((await call('POST', '/api/crew/routines', { member_id: ids.ava, name: 'x', kind: 'schedule', when: 'whenever', prompt: 'hi' })).status, 400);
  const r = (await call('POST', '/api/crew/routines', { member_id: ids.ava, name: 'Digest', kind: 'schedule', when: 'weekdays at 7:30am', tz: 'America/Chicago', prompt: 'Give me a one line digest.' })).json;
  assert.equal(r.cron, '30 7 * * 1-5');
  const next = new Date(r.next_run_at);
  const local = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', hour: 'numeric', minute: '2-digit', hourCycle: 'h23' }).format(next);
  assert.equal(local, '07:30');
  await db.query(`UPDATE crew_routines SET next_run_at = now() - interval '1 minute' WHERE id = $1`, [r.id]);
  await crew.tick();
  for (let i = 0; i < 40; i++) { await sleep(100); const x = (await db.query('SELECT last_status FROM crew_routines WHERE id = $1', [r.id])).rows[0]; if (x.last_status) break; }
  const after = (await db.query('SELECT * FROM crew_routines WHERE id = $1', [r.id])).rows[0];
  assert.equal(after.last_status, 'ok'); assert.ok(new Date(after.next_run_at) > new Date());
  const msgs = (await call('GET', `/api/conversations/${await thread(ids.ava)}`)).json.messages;
  assert.ok(msgs.some((m) => m.role === 'user' && /^\[Routine: Digest\]\nGive me a one line digest\./.test(m.content)));
});

test('trigger(): watch routines wake on matching events only', async () => {
  await call('POST', '/api/crew/routines', { member_id: ids.max, template: 'inbox_watch' });
  const no = await crew.trigger(1, ids.max, { type: 'calendar', summary: 'Standup at 10' });
  assert.equal(no.ran, false); assert.match(no.reason, /no watch routine for calendar/);
  const yes = await crew.trigger(1, ids.max, { type: 'mail', summary: 'Invoice from ACME', data: { from: 'billing@acme.test', subject: 'Invoice 42' } });
  assert.equal(yes.ran, true); assert.equal(yes.routines[0].ok, true);
  const req = seen.filter((b) => b.stream && /you are Max/.test(b.messages[0].content)).at(-1);
  const u = req.messages.filter((m) => m.role === 'user').at(-1).content;
  assert.match(u, /\[Event: mail\] Invoice from ACME/); assert.match(u, /billing@acme\.test/); assert.match(u, /draft a reply for my approval/);
  assert.equal((await call('POST', `/api/crew/members/${ids.max}/trigger`, { type: 'tweet', summary: 'x' })).status, 400);
  const wh = await call('POST', `/api/crew/members/${ids.ava}/trigger`, { summary: 'build failed' });
  assert.equal(wh.status, 202); assert.equal(wh.json.ran, false);
});

test('Morning brief without connectors: skips mail and calendar, lists open tasks', async () => {
  const t = (await call('POST', '/api/crew/tasks', { title: 'Renew the domain' })).json;
  assert.equal(t.created_by, 'owner');
  const r = (await call('POST', '/api/crew/routines', { member_id: ids.june, template: 'morning_brief', tz: 'Europe/London' })).json;
  assert.equal(r.cron, '0 8 * * *'); assert.equal(r.template, 'morning_brief');
  const row = (await db.query('SELECT * FROM crew_routines WHERE id = $1', [r.id])).rows[0];
  const out = await crew.runRoutine(row, { manual: true });
  assert.equal(out.ok, true);
  const req = seen.filter((b) => b.stream && /you are June/.test(b.messages[0].content)).at(-1);
  const u = req.messages.filter((m) => m.role === 'user').at(-1).content;
  assert.match(u, /^\[Routine: Morning brief, run now\]\nWrite my morning brief for/);
  assert.match(u, /#\d+ Renew the domain/);
  assert.ok(!/- Mail:/.test(u) && !/- Today:/.test(u), 'no mail or calendar section without connector tools');
});
