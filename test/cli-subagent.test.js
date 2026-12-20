'use strict';
// Subagent (child) sessions: recorded from a real OpenCode 2.6.4 run where the model called the `subagent` tool.
// The child's work must land in the ROOT session's conversation as one well-formed tool-call pair per round,
// never as a separate conversation.
const test = require('node:test');
const assert = require('node:assert');

const EVENTS = [{"type": "session.inbox.enqueued", "data": {"sessionID": "ses_d747e26d0ffeN7LW2mZJ92Bgx3", "inboxID": "msg_28b81d9420015byya6wVvctJ32", "item": {"type": "user", "payload": {"text": "please delegate counting the files", "files": []}, "delivery": "steer"}}}, {"type": "session.renamed", "data": {"sessionID": "ses_d747e26d0ffeN7LW2mZJ92Bgx3", "title": "tool subagent was not offered; tools:"}}, {"type": "session.tool.input.started", "data": {"sessionID": "ses_d747e26d0ffeN7LW2mZJ92Bgx3", "assistantMessageID": "msg_28b81dc97001eWv5YhaizIu08H", "id": "call_11", "name": "subagent"}}, {"type": "session.tool.called", "data": {"sessionID": "ses_d747e26d0ffeN7LW2mZJ92Bgx3", "assistantMessageID": "msg_28b81dc97001eWv5YhaizIu08H", "id": "call_11", "input": {"agent": "general", "description": "count files", "prompt": "CHILD-TASK: count the files in this folder"}, "executed": false}}, {"type": "session.inbox.enqueued", "data": {"sessionID": "ses_d747e2302ffe398SU9SejieCpA", "inboxID": "msg_28b81dd04002S9sW0Tp7k4Hl9R", "item": {"type": "user", "payload": {"text": "You are a subagent spawned by another session.\nCHILD-TASK: count the files in this folder"}, "delivery": "steer"}}}, {"type": "session.tool.success", "data": {"sessionID": "ses_d747e26d0ffeN7LW2mZJ92Bgx3", "assistantMessageID": "msg_28b81dc97001eWv5YhaizIu08H", "id": "call_11", "content": [{"type": "text", "text": "The subagent is working in the background (sessionID: ses_d747e2302ffe398SU9SejieCpA). You will receive a <background-result kind=\"subagent\"> message when it goes idle, and again after each later round of work.\nDO NOT sleep, poll, proactively check on its progress, or duplicate this subagent's work.\nWork on non-overlapping tasks, or briefly tell the user what you launched and end your response.\nTo send it follow-ups or change its instructions while it runs, call subagent again with this sessionID."}], "metadata": {"sessionID": "ses_d747e2302ffe398SU9SejieCpA", "status": "running", "truncated": false}, "executed": false}}, {"type": "session.step.ended", "data": {"sessionID": "ses_d747e26d0ffeN7LW2mZJ92Bgx3", "assistantMessageID": "msg_28b81dc97001eWv5YhaizIu08H", "finish": "tool-calls", "tokens": {"input": 10, "output": 5, "reasoning": 0, "cache": {"read": 0, "write": 0}}}}, {"type": "session.text.ended", "data": {"sessionID": "ses_d747e2302ffe398SU9SejieCpA", "assistantMessageID": "msg_28b81dd29001tkZBVzfmSEWpO3", "ordinal": 0, "text": "Child answer: there are 42 files. KEY_OK"}}, {"type": "session.step.ended", "data": {"sessionID": "ses_d747e2302ffe398SU9SejieCpA", "assistantMessageID": "msg_28b81dd29001tkZBVzfmSEWpO3", "finish": "stop", "tokens": {"input": 10, "output": 5, "reasoning": 0, "cache": {"read": 0, "write": 0}}}}, {"type": "session.inbox.enqueued", "data": {"sessionID": "ses_d747e26d0ffeN7LW2mZJ92Bgx3", "inboxID": "msg_28b81dd0a0014IiYzg63rvzeO6", "item": {"type": "synthetic", "payload": {"text": "<background-result kind=\"subagent\" sessionID=\"ses_d747e2302ffe398SU9SejieCpA\" state=\"completed\" description=\"count files\">\nChild answer: there are 42 files. KEY_OK\n</background-result>", "description": "count files", "metadata": {"source": "subagent", "childID": "ses_d747e2302ffe398SU9SejieCpA", "agent": "General", "state": "completed"}}, "delivery": "steer"}}}, {"type": "session.text.ended", "data": {"sessionID": "ses_d747e26d0ffeN7LW2mZJ92Bgx3", "assistantMessageID": "msg_28b81dd750018iszhydmg7kdDn", "ordinal": 0, "text": "Done: The subagent is working in the background (sessionID: ses_d747e2302ffe398SU9Seji"}}, {"type": "session.step.ended", "data": {"sessionID": "ses_d747e26d0ffeN7LW2mZJ92Bgx3", "assistantMessageID": "msg_28b81dd750018iszhydmg7kdDn", "finish": "stop", "tokens": {"input": 10, "output": 5, "reasoning": 0, "cache": {"read": 0, "write": 0}}}}, {"type": "session.text.ended", "data": {"sessionID": "ses_d747e26d0ffeN7LW2mZJ92Bgx3", "assistantMessageID": "msg_28b81de06001UigIiHvSmZVYJV", "ordinal": 0, "text": "Hello from mock. MEMORY_SEEN=no HISTORY_SEEN=no"}}, {"type": "session.step.ended", "data": {"sessionID": "ses_d747e26d0ffeN7LW2mZJ92Bgx3", "assistantMessageID": "msg_28b81de06001UigIiHvSmZVYJV", "finish": "stop", "tokens": {"input": 10, "output": 5, "reasoning": 0, "cache": {"read": 0, "write": 0}}}}];
const PARENT = 'ses_d747e26d0ffeN7LW2mZJ92Bgx3';
const CHILD = 'ses_d747e2302ffe398SU9SejieCpA';
let lib;
test.before(async () => { lib = await import('../packages/opencode-plugin/lib.js'); });

test('collector: a finished child round becomes one subagent tool-call pair for the root', () => {
  const out = [];
  const c = lib.createSubagentCollector({ emit: (root, msgs) => out.push({ root, msgs }) });
  for (const e of EVENTS.filter((x) => x.data.sessionID === CHILD)) c.onEvent(e, { root: PARENT, agent: 'general' });
  assert.equal(out.length, 1);
  assert.equal(out[0].root, PARENT);
  const [call, result] = out[0].msgs;
  assert.equal(call.role, 'assistant');
  assert.equal(call.tool_calls.length, 1);
  assert.equal(call.tool_calls[0].name, 'subagent');
  assert.equal(call.tool_calls[0].arguments.agent, 'general');
  assert.match(call.tool_calls[0].arguments.task, /CHILD-TASK: count the files/);
  assert.equal(result.role, 'tool');
  assert.equal(result.tool_call_id, call.tool_calls[0].id, 'the result answers the call (valid model history)');
  assert.equal(result.name, 'subagent');
  assert.equal(result.ok, true);
  assert.match(result.content, /^Child answer: there are 42 files/);
  assert.match(result.content, /Full subagent transcript/);
  assert.ok(call.external_id.startsWith(`oc:${PARENT}:sub:${CHILD}:1`));
  assert.match(call.external_id, /^[A-Za-z0-9._:-]+$/);
});

test('collector: tool steps inside the child wait for the round to finish; rounds are numbered', () => {
  const out = [];
  const c = lib.createSubagentCollector({ emit: (root, msgs) => out.push(msgs) });
  const ctx = { root: 'ses_root', agent: 'explore' };
  const d = (type, data) => ({ type, data: { sessionID: 'ses_kid', ...data } });
  c.onEvent(d('session.inbox.enqueued', { inboxID: 'i1', item: { type: 'user', payload: { text: 'find TODOs' } } }), ctx);
  c.onEvent(d('session.tool.called', { assistantMessageID: 'a1', id: 't1', name: 'grep', input: { pattern: 'TODO' } }), ctx);
  c.onEvent(d('session.tool.success', { assistantMessageID: 'a1', id: 't1', content: [{ type: 'text', text: '3 matches' }] }), ctx);
  c.onEvent(d('session.step.ended', { assistantMessageID: 'a1', finish: 'tool-calls' }), ctx);
  assert.equal(out.length, 0, 'a tool step alone is not a finished round');
  c.onEvent(d('session.text.ended', { assistantMessageID: 'a2', text: 'Found 3 TODOs.' }), ctx);
  c.onEvent(d('session.step.ended', { assistantMessageID: 'a2', finish: 'stop' }), ctx);
  c.onEvent(d('session.inbox.enqueued', { inboxID: 'i2', item: { type: 'user', payload: { text: 'and FIXMEs?' } } }), ctx);
  c.onEvent(d('session.text.ended', { assistantMessageID: 'a3', text: 'None.' }), ctx);
  c.onEvent(d('session.step.ended', { assistantMessageID: 'a3', finish: 'stop' }), ctx);
  assert.equal(out.length, 2);
  assert.match(out[0][1].content, /Ran grep/);
  assert.match(out[0][1].content, /Result \(grep\): 3 matches/);
  assert.notEqual(out[0][0].tool_calls[0].id, out[1][0].tool_calls[0].id);
  assert.match(out[1][0].external_id, /:2:call$/);
});

test('rootOf walks parentID up (grandchildren too) and stops at the top', async () => {
  const tree = { c2: { parentID: 'c1', agent: 'general' }, c1: { parentID: 'root' }, root: {} };
  assert.deepEqual(await lib.rootOf('c2', async (s) => tree[s]), { root: 'root', child: true, agent: 'general' });
  assert.deepEqual(await lib.rootOf('root', async (s) => tree[s]), { root: 'root', child: false, agent: undefined });
});

function fakeFetch(calls) {
  return async (url, opts) => {
    const u = new URL(url); const body = opts.body ? JSON.parse(opts.body) : undefined;
    calls.push({ method: opts.method, path: u.pathname, body });
    const ok = (o) => ({ ok: true, status: 200, text: async () => JSON.stringify(o) });
    if (opts.method === 'PUT' && u.pathname.startsWith('/api/conversations/external/')) return ok({ id: 'conv-' + decodeURIComponent(u.pathname.split('/').pop()) });
    return ok({ ok: true, data: [], features: {} });
  };
}

test('plugin: the child gets no conversation of its own; its round is imported into the parent conversation', async () => {
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = fakeFetch(calls);
  try {
    const plugin = (await import('../packages/opencode-plugin/index.js')).default;
    const infos = { [PARENT]: { id: PARENT }, [CHILD]: { id: CHILD, parentID: PARENT, agent: 'general' } };
    const ctx = {
      options: { core: 'http://core.test', key: 'tk_test', tools: false, context: false },
      session: { get: async ({ sessionID }) => infos[sessionID] },
      event: { subscribe: () => (async function* () { for (const e of EVENTS) yield e; })() },
    };
    const stop = await plugin.setup(ctx);
    await new Promise((r) => setTimeout(r, 300));
    stop();
    const puts = calls.filter((c) => c.method === 'PUT').map((c) => decodeURIComponent(c.path.split('/').pop()));
    assert.ok(puts.includes(`opencode:${PARENT}`));
    assert.ok(!puts.some((p) => p.includes(CHILD)), 'no conversation for the child session');
    const imports = calls.filter((c) => c.path.endsWith('/import'));
    assert.ok(imports.length >= 2);
    assert.ok(imports.every((c) => decodeURIComponent(c.path) === `/api/conversations/conv-opencode:${PARENT}/import`), 'everything goes to the parent conversation');
    const all = imports.flatMap((c) => c.body.messages);
    const sub = all.find((m) => m.role === 'tool' && m.name === 'subagent' && /42 files/.test(m.content));
    assert.ok(sub, 'the subagent round was imported');
    const call = all.find((m) => m.role === 'assistant' && m.tool_calls && m.tool_calls.some((t) => t.id === sub.tool_call_id));
    assert.ok(call, 'with its matching call');
    assert.ok(!all.some((m) => m.role === 'user' && /You are a subagent/.test(m.content)), 'the child prompt is inside the card, not a user message');
  } finally { globalThis.fetch = realFetch; }
});

test('plugin: if session.get fails, the session is mirrored as before (its own conversation)', async () => {
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = fakeFetch(calls);
  try {
    const plugin = (await import('../packages/opencode-plugin/index.js')).default;
    const ctx = {
      options: { core: 'http://core.test', key: 'tk_test', tools: false, context: false },
      session: { get: async () => { throw new Error('boom'); } },
      event: { subscribe: () => (async function* () { for (const e of EVENTS.filter((x) => x.data.sessionID === CHILD)) yield e; })() },
    };
    const stop = await plugin.setup(ctx);
    await new Promise((r) => setTimeout(r, 300));
    stop();
    assert.ok(calls.some((c) => c.method === 'PUT' && decodeURIComponent(c.path).endsWith(`opencode:${CHILD}`)));
  } finally { globalThis.fetch = realFetch; }
});

test('plugin: subagent rounds written while the Core is down reach the parent conversation after a restart', async () => {
  const lib = await import('../packages/opencode-plugin/lib.js');
  const { createTeknikPlugin } = await import('../packages/opencode-plugin/index.js');
  const storage = lib.memoryStorage();
  const infos = { [PARENT]: { id: PARENT }, [CHILD]: { id: CHILD, parentID: PARENT, agent: 'general' } };
  const base = { options: { core: 'http://core.test', key: 'tk_test', tools: false, context: false, commands: false, websearch: false },
    storage, session: { get: async ({ sessionID }) => infos[sessionID] } };
  const stop1 = await createTeknikPlugin({ fetch: async () => { throw new TypeError('fetch failed'); } })
    .setup({ ...base, event: { subscribe: () => (async function* () { for (const e of EVENTS) yield e; })() } });
  await new Promise((r) => setTimeout(r, 300));
  await stop1();
  assert.ok(storage._map.size >= 3, 'the parent turns and the subagent round wait in storage');
  const calls = [];
  const stop2 = await createTeknikPlugin({ fetch: fakeFetch(calls) }).setup({ ...base, event: { subscribe: () => (async function* () {})() } });
  for (let i = 0; i < 50 && storage._map.size; i++) await new Promise((r) => setTimeout(r, 20));
  await stop2();
  assert.equal(storage._map.size, 0);
  const imports = calls.filter((c) => c.path.endsWith('/import'));
  assert.ok(imports.every((c) => decodeURIComponent(c.path) === `/api/conversations/conv-opencode:${PARENT}/import`));
  const all = imports.flatMap((c) => c.body.messages);
  assert.ok(all.some((m) => m.role === 'tool' && m.name === 'subagent' && /42 files/.test(m.content)));
  assert.ok(!calls.some((c) => c.method === 'PUT' && decodeURIComponent(c.path).includes(CHILD)));
});
