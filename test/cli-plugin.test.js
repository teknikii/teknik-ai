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
  assert.deepEqual(lib.resolveConfig({}, {}, home), { core: 'https://file.example', key: 'tk_file', mirror: true, tools: true, context: true, continueId: '' });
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
