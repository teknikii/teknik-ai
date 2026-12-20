'use strict';
// Unit tests for packages/opencode-plugin (the Teknik plugin for OpenCode). The event fixture was recorded from a real
// OpenCode 2.6.4 session (a prompt, one plugin tool call, the tool result, the final answer).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const EVENTS = [{"type": "session.inbox.enqueued", "data": {"sessionID": "ses_d74aecac3ffe7aVtzVilZe9SiZ", "inboxID": "msg_28b513566001bsBP1r6WFIiFwu", "item": {"type": "user", "payload": {"text": "please remember I like tabs", "files": []}, "delivery": "steer"}}}, {"type": "session.renamed", "data": {"sessionID": "ses_d74aecac3ffe7aVtzVilZe9SiZ", "title": "tool teknik_remember was not offered; tools:"}}, {"type": "session.tool.input.started", "data": {"sessionID": "ses_d74aecac3ffe7aVtzVilZe9SiZ", "assistantMessageID": "msg_28b5138b000151TSqOsxhauA6Q", "id": "call_6", "name": "teknik_remember"}}, {"type": "session.tool.called", "data": {"sessionID": "ses_d74aecac3ffe7aVtzVilZe9SiZ", "assistantMessageID": "msg_28b5138b000151TSqOsxhauA6Q", "id": "call_6", "input": {"text": "The owner prefers tabs over spaces."}, "executed": false}}, {"type": "session.tool.success", "data": {"sessionID": "ses_d74aecac3ffe7aVtzVilZe9SiZ", "assistantMessageID": "msg_28b5138b000151TSqOsxhauA6Q", "id": "call_6", "content": [{"type": "text", "text": "Saved to memory: The owner prefers tabs over spaces."}], "metadata": {"truncated": false}, "executed": false}}, {"type": "session.step.ended", "data": {"sessionID": "ses_d74aecac3ffe7aVtzVilZe9SiZ", "assistantMessageID": "msg_28b5138b000151TSqOsxhauA6Q", "finish": "tool-calls", "tokens": {"input": 10, "output": 5, "reasoning": 0, "cache": {"read": 0, "write": 0}}}}, {"type": "session.text.ended", "data": {"sessionID": "ses_d74aecac3ffe7aVtzVilZe9SiZ", "assistantMessageID": "msg_28b513926001leiwDG3EV1Pupn", "ordinal": 0, "text": "Done: Saved to memory: The owner prefers tabs over spaces."}}, {"type": "session.step.ended", "data": {"sessionID": "ses_d74aecac3ffe7aVtzVilZe9SiZ", "assistantMessageID": "msg_28b513926001leiwDG3EV1Pupn", "finish": "stop", "tokens": {"input": 10, "output": 5, "reasoning": 0, "cache": {"read": 0, "write": 0}}}}];
let lib;
test.before(async () => { lib = await import('../packages/opencode-plugin/lib.js'); });

function run(events) {
  const flushed = []; const renamed = [];
  const m = lib.createMirror({ flush: (sid, msgs) => flushed.push({ sid, msgs }), rename: (sid, t) => renamed.push({ sid, t }) });
  for (const e of events) m.onEvent(e);
  return { flushed, renamed, m };
}

test('a real OpenCode 2.6.4 session becomes Core messages in order', () => {
  const { flushed, renamed, m } = run(EVENTS);
  const msgs = flushed.flatMap((f) => f.msgs);
  assert.deepEqual(msgs.map((x) => x.role), ['user', 'assistant', 'tool', 'assistant']);
  assert.equal(msgs[0].content, 'please remember I like tabs');
  assert.equal(msgs[1].content, '');
  assert.deepEqual(msgs[1].tool_calls, [{ id: 'call_6', name: 'teknik_remember', arguments: { text: 'The owner prefers tabs over spaces.' } }]);
  assert.equal(msgs[2].tool_call_id, 'call_6');
  assert.equal(msgs[2].name, 'teknik_remember');
  assert.equal(msgs[2].ok, true);
  assert.match(msgs[2].content, /Saved to memory/);
  assert.match(msgs[3].content, /^Done: /);
  assert.deepEqual(msgs[3].usage, { prompt_tokens: 10, completion_tokens: 5 });
  const sid = EVENTS[0].data.sessionID;
  for (const x of msgs) assert.ok(x.external_id.startsWith(`oc:${sid}:`), x.external_id);
  assert.equal(new Set(msgs.map((x) => x.external_id)).size, msgs.length, 'external ids are unique');
  assert.equal(renamed.length, 1);
  assert.equal(m._steps.size, 0, 'nothing left buffered');
});

test('tool results that arrive before the step ends wait for the assistant message', () => {
  const { flushed } = run(EVENTS.filter((e) => e.type !== 'session.step.ended'));
  assert.deepEqual(flushed.flatMap((f) => f.msgs).map((x) => x.role), ['user'], 'only the prompt is written until the step ends');
});

test('failed tools, reasoning, attachments and empty steps', () => {
  const sid = 'ses_x'; const a = 'msg_a';
  const { flushed } = run([
    { type: 'session.inbox.enqueued', data: { sessionID: sid, inboxID: 'in1', item: { type: 'user', payload: { text: 'look', files: [{ name: 'shot.png' }] } } } },
    { type: 'session.reasoning.ended', data: { sessionID: sid, assistantMessageID: a, text: 'thinking' } },
    { type: 'session.tool.called', data: { sessionID: sid, assistantMessageID: a, id: 'c1', name: 'shell', input: { command: 'ls' } } },
    { type: 'session.tool.failed', data: { sessionID: sid, assistantMessageID: a, id: 'c1', error: { message: 'denied' } } },
    { type: 'session.step.ended', data: { sessionID: sid, assistantMessageID: a, tokens: {} } },
    { type: 'session.step.ended', data: { sessionID: sid, assistantMessageID: 'msg_empty' } },
    { type: 'session.text.delta', data: { sessionID: sid, assistantMessageID: a, delta: 'ignored' } },
    { type: 'other.thing', data: { sessionID: sid } },
  ]);
  const msgs = flushed.flatMap((f) => f.msgs);
  assert.deepEqual(msgs.map((x) => x.role), ['user', 'assistant', 'tool']);
  assert.match(msgs[0].content, /\[attached: shot\.png\]/);
  assert.equal(msgs[1].reasoning, 'thinking');
  assert.equal(msgs[2].ok, false);
  assert.match(msgs[2].content, /denied/);
});

test('tool output is capped at 8 KB', () => {
  const sid = 's'; const a = 'm';
  const { flushed } = run([
    { type: 'session.tool.called', data: { sessionID: sid, assistantMessageID: a, id: 'c', name: 'read', input: {} } },
    { type: 'session.tool.success', data: { sessionID: sid, assistantMessageID: a, id: 'c', content: [{ type: 'text', text: 'x'.repeat(50000) }] } },
    { type: 'session.step.ended', data: { sessionID: sid, assistantMessageID: a } },
  ]);
  const tool = flushed.flatMap((f) => f.msgs).find((x) => x.role === 'tool');
  assert.ok(tool.content.length < 8200);
  assert.match(tool.content, /truncated/);
});

test('context block: instructions, memories, and only history from outside this session', () => {
  const t = lib.contextBlock({
    instructions: 'Be brief.', memories: [{ text: 'Owner has a 6900 XT.' }], sessionID: 'ses_me',
    history: [
      { role: 'user', content: 'What is the capital of France?', external_id: null },
      { role: 'assistant', content: 'Paris.', external_id: null },
      { role: 'user', content: 'mirrored from this session', external_id: 'oc:ses_me:in1' },
      { role: 'user', content: 'from an older terminal session', external_id: 'oc:ses_old:in1' },
    ],
  });
  assert.match(t, /Be brief\./); assert.match(t, /6900 XT/);
  assert.match(t, /capital of France/); assert.match(t, /older terminal session/);
  assert.ok(!t.includes('mirrored from this session'));
  assert.equal(lib.contextBlock({ instructions: '', memories: [], history: [], sessionID: 'x' }), '');
});

test('config: options win, then env, then ~/.config/teknik/code.env', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tkcli-'));
  fs.mkdirSync(path.join(home, '.config', 'teknik'), { recursive: true });
  fs.writeFileSync(path.join(home, '.config', 'teknik', 'code.env'), 'TEKNIK_API_KEY=tk_file\nTEKNIK_CORE=https://file.example/\n');
  assert.deepEqual(lib.resolveConfig({}, {}, home), { core: 'https://file.example', key: 'tk_file', mirror: true, tools: true, context: true, continueId: '',
    mode: 'core', store: null, commands: true, websearch: 'auto' });
  const l = lib.resolveConfig({ mode: 'local', store: '/x/store.js', commands: false, websearch: 'default' }, {}, home);
  assert.equal(l.mode, 'local'); assert.equal(l.store, '/x/store.js'); assert.equal(l.commands, false); assert.equal(l.websearch, 'default');
  assert.equal(lib.resolveConfig({ mode: 'weird', websearch: 'maybe' }, {}, home).mode, 'core');
  assert.equal(lib.resolveConfig({ websearch: false }, {}, home).websearch, false);
  const c = lib.resolveConfig({ core: 'https://opt.example', mirror: false }, { TEKNIK_API_KEY: 'tk_env', TEKNIK_CONTINUE: 'abc' }, home);
  assert.equal(c.core, 'https://opt.example'); assert.equal(c.key, 'tk_env'); assert.equal(c.mirror, false); assert.equal(c.continueId, 'abc');
});

test('the plugin loads with no OpenCode imports and turns itself off without a key', async () => {
  const mod = await import('../packages/opencode-plugin/index.js');
  assert.equal(mod.default.id, 'teknik');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tkcli-'));
  const old = { HOME: process.env.HOME, K: process.env.TEKNIK_API_KEY, C: process.env.TEKNIK_CORE };
  process.env.HOME = home; delete process.env.TEKNIK_API_KEY; delete process.env.TEKNIK_CORE;
  try {
    let hooked = false;
    const r = await mod.default.setup({ options: {}, session: { hook: async () => { hooked = true; } }, tool: { transform: async () => { hooked = true; } }, event: { subscribe: () => { hooked = true; return []; } } });
    assert.equal(r, undefined); assert.equal(hooked, false);
  } finally {
    if (old.HOME === undefined) delete process.env.HOME; else process.env.HOME = old.HOME;
    if (old.K !== undefined) process.env.TEKNIK_API_KEY = old.K;
    if (old.C !== undefined) process.env.TEKNIK_CORE = old.C;
  }
});

// ---- gains for the one-app plan (WP-T5): commands, web search, outward tools, persistent queue, local mode ----

// A fake Core: routes -> handler(body, url). Records every call.
function fakeCore(routes, calls = []) {
  return async (url, opts) => {
    const u = new URL(url); const body = opts.body ? JSON.parse(opts.body) : undefined;
    calls.push({ method: opts.method, path: u.pathname + u.search, body });
    for (const [k, h] of Object.entries(routes)) {
      const [m, p] = k.split(' ');
      if (m === opts.method && (p === u.pathname || (p.endsWith('*') && u.pathname.startsWith(p.slice(0, -1))))) {
        const r = await h(body, u);
        if (r && r.__status) return { ok: false, status: r.__status, text: async () => JSON.stringify({ error: { message: r.message || 'nope' } }) };
        return { ok: true, status: 200, text: async () => (typeof r === 'string' ? r : JSON.stringify(r)) };
      }
    }
    return { ok: false, status: 404, text: async () => JSON.stringify({ error: { message: `no route ${opts.method} ${u.pathname}` } }) };
  };
}
const api = (routes, calls) => lib.createClient({ core: 'http://core.test', key: 'tk_t', fetchImpl: fakeCore(routes, calls) });

test('web search: Core result text becomes OpenCode web search results', () => {
  const text = '1. Result for x\nhttps://a.example/x\nfirst snippet\nsecond line\n\n2. Second\nhttps://b.example/\nmore\n\n3. No url here\njust text';
  assert.deepEqual(lib.parseSearchResults(text), [
    { url: 'https://a.example/x', title: 'Result for x', content: 'first snippet\nsecond line', time: {} },
    { url: 'https://b.example/', title: 'Second', content: 'more', time: {} },
  ]);
  assert.deepEqual(lib.parseSearchResults('No results.'), []);
  assert.deepEqual(lib.parseSearchResults(''), []);
});

test('commands: names match the plan and each has a description', () => {
  assert.deepEqual(Object.keys(lib.COMMANDS), ['teknik', 'memory', 'remember', 'chats', 'crew', 'image', 'approvals']);
  for (const c of Object.values(lib.COMMANDS)) { assert.ok(c.description); assert.ok(!/\u2014/.test(c.description), 'no em dashes'); }
});

test('commands: memory, remember, chats, image talk to the Core', async () => {
  const calls = [];
  const a = api({
    'GET /api/memories': () => ({ data: [{ text: 'likes tabs' }, { text: 'has a 6900 XT' }] }),
    'POST /api/tools/recall/run': (b) => ({ ok: true, result: `- found ${b.args.query}` }),
    'POST /api/tools/remember/run': (b) => ({ ok: true, result: `Saved to memory: ${b.args.text}` }),
    'GET /api/conversations': (b, u) => ({ data: [{ id: 'c1', title: 'Plan', source: 'cli' }, { id: 'c2', title: null, source: 'web', q: u.searchParams.get('q') }] }),
    'POST /api/tools/generate_image/run': () => ({ ok: true, result: 'Image made.', file: { url: '/api/files/f1' } }),
  }, calls);
  const env = { api: a, cfg: { core: 'http://core.test', mirror: true }, local: false, features: {} };
  assert.match((await lib.runCommand('memory', '', env)).body, /- likes tabs\n- has a 6900 XT/);
  assert.match((await lib.runCommand('memory', 'gpu', env)).body, /found gpu/);
  assert.match((await lib.runCommand('remember', '  green tea  ', env)).body, /Saved to memory: green tea/);
  await assert.rejects(lib.runCommand('remember', '', env), /Usage: \/remember/);
  const chats = await lib.runCommand('chats', 'plan', env);
  assert.match(chats.body, /Plan \(terminal\)\n  http:\/\/core\.test\/c\/c1/);
  assert.match(chats.body, /Untitled/);
  assert.match(chats.body, /teknik code --continue/);
  assert.ok(calls.some((c) => c.path === '/api/conversations?limit=15&q=plan'));
  assert.match((await lib.runCommand('image', 'a red fox', env)).body, /Image made\.\nhttp:\/\/core\.test\/api\/files\/f1/);
});

test('commands: /teknik status, /crew and /approvals (list and decide)', async () => {
  const calls = [];
  const list = [{ id: 'conv:c1:call_1', tool: 'pc_shell', title: 'Fix it', arguments: { command: 'ls' }, live: true },
    { id: 'task:7', tool: 'mail_send', member: { name: 'Ava' }, arguments: {}, live: false }];
  const a = api({
    'GET /api/approvals': () => ({ data: list, count: 2 }),
    'POST /api/approvals/*': (b, u) => ({ id: decodeURIComponent(u.pathname.split('/')[3]), decision: b.decision, status: 'allowed' }),
    'GET /api/crew': () => ({ members: [{ name: 'Ava', role: 'mail', status: 'idle' }], waiting_approvals: 1 }),
    'GET /api/crew/room': () => ({ id: 'room1' }),
    'POST /api/conversations/room1/messages': (b) => ({ replies: [{ name: 'Ava', content: `heard: ${b.content}` }] }),
  }, calls);
  const queue = { pending: () => 3 };
  const env = { api: a, cfg: { core: 'http://core.test', mirror: true }, local: false, queue, features: { web_search: true } };
  const st = await lib.runCommand('teknik', '', env);
  assert.match(st.body, /Teknik Core: http:\/\/core\.test/);
  assert.match(st.body, /Web search: on, images: off/);
  assert.match(st.body, /3 waiting to send/);
  assert.match(st.body, /\/approvals/);
  assert.match((await lib.runCommand('crew', '', env)).body, /Ava, mail \(idle\)[\s\S]*1 waiting/);
  assert.match((await lib.runCommand('crew', 'Ava, check mail', env)).body, /Ava: heard: Ava, check mail/);
  const shown = await lib.runCommand('approvals', '', env);
  assert.match(shown.body, /1\. pc_shell in "Fix it"/);
  assert.match(shown.body, /2\. mail_send for Ava \(paused\)/);
  await lib.runCommand('approvals', '2 always', env);
  const d = calls.find((c) => c.method === 'POST' && c.path.startsWith('/api/approvals/'));
  assert.equal(d.path, `/api/approvals/${encodeURIComponent('task:7')}/decide`);
  assert.deepEqual(d.body, { decision: 'always' });
  await lib.runCommand('approvals', '1 allow', env);
  assert.deepEqual(calls.filter((c) => c.method === 'POST' && c.path.startsWith('/api/approvals/')).pop().body, { decision: 'once' });
  await assert.rejects(lib.runCommand('approvals', '1 maybe', env), /Usage/);
  await assert.rejects(lib.runCommand('approvals', '9 allow', env), /No approval 9/);
  const old = api({});
  await assert.rejects(lib.runCommand('approvals', '', { ...env, api: old }), /no approvals inbox yet/);
});

test('commands: Core-only commands say so in own-AI mode', async () => {
  for (const name of ['crew', 'image', 'approvals']) {
    await assert.rejects(lib.runCommand(name, 'x', { local: true, cfg: {} }), /needs a Teknik Core/);
  }
});

test('new tools: crew_ask, project_files and schedule use the Core API; outward ones name their resources', async () => {
  const calls = [];
  const a = api({
    'GET /api/crew/room': () => ({ id: 'room1' }),
    'POST /api/conversations/room1/messages': (b) => ({ replies: [{ name: 'Max', content: `ok ${b.content}` }, { name: 'Ava', error: 'model down' }] }),
    'GET /api/projects': () => ({ data: [{ id: 'p1', name: 'Website', file_count: 2, chat_count: 1 }] }),
    'GET /api/projects/p1': () => ({ id: 'p1', name: 'Website', instructions: 'Use plain CSS.', files: [
      { id: 'f1', name: 'notes.md', mime: 'text/markdown', size: 12, url: '/api/files/f1', kind: 'text' },
      { id: 'f2', name: 'logo.png', mime: 'image/png', size: 99, url: '/api/files/f2', kind: 'image' }] }),
    'GET /api/files/f1': () => '# Notes\nhello',
    'GET /api/schedules': () => ({ data: [{ id: 4, name: 'Morning', cron: '0 8 * * *', enabled: true }] }),
    'POST /api/schedules': (b) => ({ id: 5, ...b, enabled: true }),
    'PATCH /api/schedules/4': (b) => ({ id: 4, name: 'Morning', cron: '0 8 * * *', enabled: b.enabled }),
    'POST /api/schedules/4/run': () => ({ started: true }),
    'DELETE /api/schedules/4': () => ({ deleted: true }),
  }, calls);
  const T = lib.TOOLS;
  const crew = await T.crew_ask.run(a, { message: 'status?', member: 'Max' });
  assert.ok(crew.ok); assert.match(crew.text, /Max: ok Max, status\?/); assert.match(crew.text, /Ava: could not answer \(model down\)/);
  assert.deepEqual(T.crew_ask.ask({ message: 'x' }), ['crew']);
  assert.deepEqual(T.crew_ask.ask({ message: 'x', member: 'Max' }), ['Max']);
  assert.match((await T.project_files.run(a, {})).text, /Website \(id p1, 2 files, 1 chats\)/);
  const p = await T.project_files.run(a, { project: 'website' });
  assert.match(p.text, /Use plain CSS\./); assert.match(p.text, /notes\.md/);
  assert.equal((await T.project_files.run(a, { project: 'p1', file: 'NOTES.md' })).text, '# Notes\nhello');
  const img = await T.project_files.run(a, { project: 'p1', file: 'logo.png' }, { core: 'http://core.test' });
  assert.equal(img.ok, false); assert.match(img.text, /not a text file.*http:\/\/core\.test\/api\/files\/f2/);
  assert.equal((await T.project_files.run(a, { project: 'nope' })).ok, false);
  assert.match((await T.schedule.run(a, { action: 'list' })).text, /Morning \(id 4\): 0 8 \* \* \* UTC, on/);
  assert.equal((await T.schedule.run(a, { action: 'create', name: 'x' })).ok, false);
  assert.match((await T.schedule.run(a, { action: 'create', name: 'Daily', cron: '0 9 * * *', prompt: 'news' })).text, /Created schedule Daily/);
  assert.match((await T.schedule.run(a, { action: 'pause', schedule: 'morning' })).text, /Paused Morning.*paused/);
  assert.match((await T.schedule.run(a, { action: 'run', schedule: '4' })).text, /Started Morning/);
  assert.match((await T.schedule.run(a, { action: 'delete', schedule: 'Morning' })).text, /Deleted Morning/);
  assert.deepEqual(T.schedule.ask({ action: 'delete', schedule: 'Morning' }), ['delete:Morning']);
  assert.ok(!T.web_search.ask && !T.remember.ask, 'the original tools keep working without a prompt');
});

// ---- persistent queue ----
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

test('queue: jobs are kept in storage until sent, in order, and 4xx jobs are dropped', async () => {
  const storage = lib.memoryStorage();
  const sent = []; let down = true;
  const q = lib.createQueue({ storage, target: 'http://core.test', delays: [5, 5], idleMs: 30, send: async (j) => {
    if (down) throw new Error('fetch failed');
    if (j.bad) throw Object.assign(new Error('bad'), { status: 400 });
    sent.push(j.n);
  } });
  for (let n = 1; n <= 3; n++) q.add({ t: 'import', sid: 's', n, bad: n === 2 });
  await tick(60);
  assert.equal(storage._map.size, 3, 'all three wait in storage while the Core is down');
  assert.equal(q.pending(), 3);
  down = false;
  await tick(80); // the idle retry picks them up
  assert.deepEqual(sent, [1, 3]);
  assert.equal(storage._map.size, 0);
  assert.equal(q.pending(), 0);
  await q.close();
});

test('queue: a restart resends what an earlier run left, only for the same Core, and drops very old jobs', async () => {
  const storage = lib.memoryStorage();
  const q1 = lib.createQueue({ storage, target: 'http://core.test', delays: [], idleMs: 100000, send: async () => { throw new Error('offline'); } });
  q1.add({ t: 'import', sid: 'a', n: 1 }); q1.add({ t: 'rename', sid: 'a', n: 2, title: 'T' });
  await tick();
  await q1.close({ drainMs: 0 });
  await storage.set('queue/000000000000001-x-000000', { t: 'import', sid: 'old', target: 'http://core.test', at: 1 });
  await storage.set('queue/999999999999999-y-000000', { t: 'import', sid: 'other', target: 'http://other.test', at: Date.now() });
  assert.equal(storage._map.size, 4);
  const sent = [];
  const q2 = lib.createQueue({ storage, target: 'http://core.test', send: async (j) => { sent.push(`${j.t}:${j.n}`); } });
  assert.equal(await q2.restore(), 2);
  await tick();
  assert.deepEqual(sent, ['import:1', 'rename:2']);
  assert.deepEqual([...storage._map.keys()], ['queue/999999999999999-y-000000'], 'the other Core\'s job stays, the old one is gone');
  await q2.close();
});

test('queue: close waits for storage writes and leaves unsent jobs for next time', async () => {
  const storage = lib.memoryStorage();
  const slow = { ...storage, set: async (k, v) => { await tick(30); return storage.set(k, v); } };
  const q = lib.createQueue({ storage: slow, target: 't', delays: [10000], send: async () => { throw new Error('offline'); } });
  q.add({ t: 'import', sid: 's' });
  const t0 = Date.now();
  await q.close({ drainMs: 50 });
  assert.ok(Date.now() - t0 < 2000, 'close does not wait out the retry delay');
  assert.equal(storage._map.size, 1);
});

// ---- the plugin wired into a fake OpenCode context ----
function fakeOpenCode({ options, storage = lib.memoryStorage(), events = [], assertImpl } = {}) {
  const reg = { tools: [], commands: [], websearch: [], defaultSearch: undefined, synthetic: [], asserts: [] };
  const ctx = {
    options,
    location: { directory: '/home/me/project' },
    storage,
    session: { get: async () => ({}), hook: async () => {}, synthetic: async (x) => { reg.synthetic.push(x); return { data: x }; } },
    event: { subscribe: () => (async function* () { for (const e of events) yield e; })() },
    tool: { transform: async (cb) => { cb({ add: (t) => reg.tools.push(t) }); } },
    command: { transform: async (cb) => { cb({ add: (c) => reg.commands.push(c) }); } },
    websearch: { transform: async (cb) => { cb({ add: (p) => reg.websearch.push(p), default: { get: () => reg.defaultSearch, set: (v) => { reg.defaultSearch = v; } } }); } },
    permission: assertImpl === null ? undefined : { assert: async (x) => { reg.asserts.push(x); if (assertImpl) await assertImpl(x); } },
  };
  return { ctx, reg };
}

function coreRoutes(features, extra = {}) {
  return {
    'GET /api/status': () => ({ features }),
    'PUT /api/conversations/external/*': (b, u) => ({ id: 'conv-' + decodeURIComponent(u.pathname.split('/').pop()) }),
    'POST /api/conversations/*': () => ({ imported: 1 }),
    'POST /api/tools/web_search/run': (b) => ({ ok: true, result: `1. About ${b.args.query}\nhttps://r.example/1\nsnippet` }),
    'GET /api/schedules': () => ({ data: [] }),
    'GET /api/memories': () => ({ data: [{ text: 'm1' }] }),
    ...extra,
  };
}

test('plugin: registers commands, Teknik web search (when the Core has it) and the new tools behind permission.assert', async () => {
  const { createTeknikPlugin } = await import('../packages/opencode-plugin/index.js');
  const calls = [];
  const plugin = createTeknikPlugin({ fetch: fakeCore(coreRoutes({ web_search: true }), calls) });
  const { ctx, reg } = fakeOpenCode({ options: { core: 'http://core.test', key: 'tk_t', mirror: false, context: false } });
  const stop = await plugin.setup(ctx);
  assert.deepEqual(reg.commands.map((c) => c.name), ['teknik', 'memory', 'remember', 'chats', 'crew', 'image', 'approvals']);
  assert.deepEqual(reg.tools.map((t) => t.name), ['teknik_web_search', 'teknik_fetch_url', 'teknik_remember', 'teknik_recall', 'teknik_crew_ask', 'teknik_project_files', 'teknik_schedule']);
  assert.ok(reg.tools.every((t) => t.options && t.options.codemode === false));
  assert.deepEqual(reg.websearch.map((p) => [p.id, p.name]), [['teknik', 'Teknik']]);
  assert.equal(reg.defaultSearch, undefined, 'the user picks the search provider; the plugin does not');
  const results = await reg.websearch[0].execute({ query: 'opencode' }, { signal: new AbortController().signal });
  assert.deepEqual(results, [{ url: 'https://r.example/1', title: 'About opencode', content: 'snippet', time: {} }]);
  assert.ok(calls.some((c) => c.path === '/api/tools/web_search/run' && c.body.args.query === 'opencode'));

  // An outward tool asks OpenCode first, with the call's identity, then runs.
  const sched = reg.tools.find((t) => t.name === 'teknik_schedule');
  const out = await sched.execute({ action: 'list' }, { sessionID: 'ses_1', agent: 'build', messageID: 'msg_1', id: 'call_9' });
  assert.match(out.content, /No schedules yet/);
  assert.deepEqual(reg.asserts, [{ sessionID: 'ses_1', agent: 'build', source: { type: 'tool', messageID: 'msg_1', id: 'call_9' },
    action: 'teknik_schedule', resources: ['list:*'], save: ['*'], metadata: { action: 'list' } }]);
  // The original tools do not ask.
  await reg.tools.find((t) => t.name === 'teknik_web_search').execute({ query: 'x' }, { sessionID: 'ses_1' });
  assert.equal(reg.asserts.length, 1);

  // A command posts a notice into the session without starting the model.
  await reg.commands.find((c) => c.name === 'memory').execute({ sessionID: 'ses_1', prompt: { text: '' }, delivery: 'steer' });
  assert.equal(reg.synthetic.length, 1);
  assert.equal(reg.synthetic[0].sessionID, 'ses_1');
  assert.equal(reg.synthetic[0].resume, false);
  assert.match(reg.synthetic[0].description, /- m1/);
  assert.deepEqual(reg.synthetic[0].metadata, { source: 'teknik', command: 'memory' });
  await stop();
});

test('plugin: a refused permission stops the outward tool before it reaches the Core', async () => {
  const { createTeknikPlugin } = await import('../packages/opencode-plugin/index.js');
  const calls = [];
  const plugin = createTeknikPlugin({ fetch: fakeCore(coreRoutes({}), calls) });
  const { ctx, reg } = fakeOpenCode({ options: { core: 'http://core.test', key: 'tk_t', mirror: false, context: false },
    assertImpl: async () => { throw new Error('Permission denied: teknik_crew_ask'); } });
  await plugin.setup(ctx);
  const crew = reg.tools.find((t) => t.name === 'teknik_crew_ask');
  await assert.rejects(crew.execute({ message: 'hi' }, { sessionID: 's' }), /Permission denied/);
  assert.ok(!calls.some((c) => c.path.startsWith('/api/crew')), 'nothing was sent');
  // Without permission.assert (older OpenCode) the outward tools refuse instead of running unasked.
  const old = fakeOpenCode({ options: { core: 'http://core.test', key: 'tk_t', mirror: false, context: false }, assertImpl: null });
  await createTeknikPlugin({ fetch: fakeCore(coreRoutes({}), calls) }).setup(old.ctx);
  const r = await old.reg.tools.find((t) => t.name === 'teknik_schedule').execute({ action: 'list' }, { sessionID: 's' });
  assert.match(r.content, /needs OpenCode's permission prompts/);
  assert.ok(!calls.some((c) => c.path === '/api/schedules'));
});

test('plugin: web search option: off, forced on, made the default', async () => {
  const { createTeknikPlugin } = await import('../packages/opencode-plugin/index.js');
  const run = async (websearch, features) => {
    const { ctx, reg } = fakeOpenCode({ options: { core: 'http://core.test', key: 'tk_t', mirror: false, context: false, websearch } });
    await createTeknikPlugin({ fetch: fakeCore(coreRoutes(features)) }).setup(ctx);
    return reg;
  };
  assert.equal((await run(undefined, {})).websearch.length, 0, 'auto: not offered when the Core has no search');
  assert.equal((await run(false, { web_search: true })).websearch.length, 0);
  assert.equal((await run(true, {})).websearch.length, 1);
  const d = await run('default', { web_search: true });
  assert.equal(d.websearch.length, 1); assert.equal(d.defaultSearch, 'teknik');
});

const EV = (sid, n) => [
  { type: 'session.inbox.enqueued', data: { sessionID: sid, inboxID: `in${n}`, item: { type: 'user', payload: { text: `prompt ${n}` } } } },
  { type: 'session.text.ended', data: { sessionID: sid, assistantMessageID: `a${n}`, text: `answer ${n}` } },
  { type: 'session.step.ended', data: { sessionID: sid, assistantMessageID: `a${n}`, tokens: {} } },
];

test('plugin: a session mirrored while the Core is down is sent after a restart (shared plugin storage)', async () => {
  const { createTeknikPlugin } = await import('../packages/opencode-plugin/index.js');
  const storage = lib.memoryStorage();
  const options = { core: 'http://core.test', key: 'tk_t', tools: false, context: false, commands: false, websearch: false };
  // Run 1: Core unreachable.
  const down = async () => { throw new TypeError('fetch failed'); };
  const one = fakeOpenCode({ options, storage, events: EV('ses_A', 1) });
  const stop1 = await createTeknikPlugin({ fetch: down }).setup(one.ctx);
  await tick(100);
  await stop1();
  assert.equal(storage._map.size, 2, 'prompt and answer wait in OpenCode storage');
  // Run 2: Core is back; nothing new happens in the session, the old one is sent on start.
  const calls = [];
  const two = fakeOpenCode({ options, storage });
  const stop2 = await createTeknikPlugin({ fetch: fakeCore(coreRoutes({}), calls) }).setup(two.ctx);
  for (let i = 0; i < 50 && storage._map.size; i++) await tick(20);
  await stop2();
  assert.equal(storage._map.size, 0);
  const put = calls.find((c) => c.method === 'PUT');
  assert.equal(decodeURIComponent(put.path.split('/').pop()), 'opencode:ses_A');
  assert.deepEqual(put.body, { meta: { folder: '/home/me/project' } }, 'the folder goes with the link (contracts section 27)');
  const imported = calls.filter((c) => c.path.endsWith('/import')).flatMap((c) => c.body.messages.map((m) => m.content));
  assert.deepEqual(imported, ['prompt 1', 'answer 1']);
});

test('plugin: a --continue link survives a restart', async () => {
  const { createTeknikPlugin } = await import('../packages/opencode-plugin/index.js');
  const storage = lib.memoryStorage();
  const options = { core: 'http://core.test', key: 'tk_t', tools: false, context: false, commands: false, websearch: false };
  process.env.TEKNIK_CONTINUE = 'app-conv-1';
  try {
    const one = fakeOpenCode({ options, storage, events: EV('ses_C', 1) });
    const stop1 = await createTeknikPlugin({ fetch: async () => { throw new TypeError('fetch failed'); } }).setup(one.ctx);
    await tick(100); await stop1();
  } finally { delete process.env.TEKNIK_CONTINUE; }
  const calls = [];
  const two = fakeOpenCode({ options, storage });
  const stop2 = await createTeknikPlugin({ fetch: fakeCore(coreRoutes({}), calls) }).setup(two.ctx);
  for (let i = 0; i < 50 && storage._map.size; i++) await tick(20);
  await stop2();
  assert.equal(calls.find((c) => c.method === 'PUT').body.conversation_id, 'app-conv-1');
});

// ---- own-AI (local) mode with an injected store ----
function fakeStore() {
  const s = { convs: new Map(), memories: [{ id: 1, text: 'local memory' }], log: [] };
  return {
    s,
    linkConversation: async (ext, body) => { s.log.push(['link', ext, body]); if (!s.convs.has(ext)) s.convs.set(ext, { id: `L${s.convs.size}`, messages: [] }); return s.convs.get(ext); },
    getConversation: async (ext) => s.convs.get(ext) || null,
    importMessages: async (id, messages) => { for (const c of s.convs.values()) if (c.id === id) c.messages.push(...messages); return { imported: messages.length }; },
    getSettings: async () => ({ instructions: 'Local rules.' }),
    listMemories: async () => s.memories,
    runTool: async (name, args) => ({ ok: true, result: `${name}:${JSON.stringify(args)}` }),
  };
}

test('local mode: store adapter serves mirror, context and remember/recall; Core-only parts are left out', async () => {
  const { createTeknikPlugin } = await import('../packages/opencode-plugin/index.js');
  const store = fakeStore();
  const fetchCalls = [];
  const { ctx, reg } = fakeOpenCode({ options: { mode: 'local' }, events: EV('ses_L', 1) });
  let contextHook;
  ctx.session.hook = async (name, cb) => { if (name === 'context') contextHook = cb; };
  const stop = await createTeknikPlugin({ store, fetch: async (u) => { fetchCalls.push(u); throw new Error('no network in local mode'); } }).setup(ctx);
  await tick(100);
  assert.deepEqual(reg.tools.map((t) => t.name), ['teknik_remember', 'teknik_recall']);
  assert.equal(reg.websearch.length, 0);
  assert.equal(reg.commands.length, 7, 'commands are listed; Core-only ones explain themselves');
  const conv = store.s.convs.get('opencode:ses_L');
  assert.deepEqual(conv.messages.map((m) => m.content), ['prompt 1', 'answer 1']);
  const ev = { sessionID: 'ses_L', system: [] };
  await contextHook(ev);
  assert.match(ev.system[0].text, /Local rules\./); assert.match(ev.system[0].text, /local memory/);
  const r = await reg.tools[0].execute({ text: 'tea' }, { sessionID: 'ses_L' });
  assert.equal(r.content, 'remember:{"text":"tea"}');
  await assert.rejects(reg.commands.find((c) => c.name === 'crew').execute({ sessionID: 'ses_L', prompt: { text: 'hi' } }), /needs a Teknik Core/);
  await reg.commands.find((c) => c.name === 'memory').execute({ sessionID: 'ses_L', prompt: { text: '' } });
  assert.match(reg.synthetic.pop().text, /local memory/);
  assert.equal(fetchCalls.length, 0, 'nothing went to the network');
  await stop();
});

test('local mode: the store is loaded from a module path; a bad store turns the plugin off', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tkstore-'));
  const file = path.join(dir, 'store.mjs');
  fs.writeFileSync(file, `export function createStore(o) { const m = []; return { tag: o.tag,
    linkConversation: async () => ({ id: 'x' }), getConversation: async () => ({ id: 'x', messages: [] }),
    importMessages: async (id, ms) => { m.push(...ms); return { imported: ms.length }; }, getSettings: async () => ({}),
    listMemories: async () => [], runTool: async () => ({ ok: true, result: 'r' }) }; }`);
  const s = await lib.loadStore(file, { tag: 'hello' });
  assert.equal(s.tag, 'hello');
  await assert.rejects(lib.loadStore({ linkConversation() {} }), /missing getConversation/);
  const { createTeknikPlugin } = await import('../packages/opencode-plugin/index.js');
  const { ctx, reg } = fakeOpenCode({ options: { mode: 'local', store: path.join(dir, 'missing.mjs') } });
  assert.equal(await createTeknikPlugin().setup(ctx), undefined);
  assert.equal(reg.tools.length + reg.commands.length, 0);
  const c = lib.clientFromStore(s);
  await assert.rejects(c.call('GET', '/api/crew'), /needs a Teknik Core/);
  assert.deepEqual(await c.call('GET', '/api/status'), { mode: 'local', features: {} });
});
