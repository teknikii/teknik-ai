'use strict';
// Permission modes in Core (docs/plans/permission-modes.md): where a chat's mode lives (its project, else the chat,
// else Settings > Permissions, Auto by default), PUT /api/conversations/:id/permission, Plan blocking changes until
// POST /api/conversations/:id/plan, Bypass, Auto's rules and model check, and unattended runs (no approvals possible).
// Model: test/cli-mock-model.js ("please run <cmd>" asks for pc_shell, "please write <path>" for pc_write_file).
// Database: in-memory PGlite.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
process.env.TEKNIK_DB = 'pglite'; process.env.TEKNIK_PGLITE_DIR = 'memory://'; process.env.NODE_ENV = 'test';
process.env.TEKNIK_FILES_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-files-perm-'));
process.env.TEKNIK_SECRET_KEY = crypto.randomBytes(32).toString('base64');
process.env.TEKNIK_ENV_FILE = path.join(os.tmpdir(), `teknik-perm-no-env-${process.pid}`);

const db = require('../core/db');
const auth = require('../core/auth');
const agent = require('../core/agent');
const permissions = require('../core/permissions');
const mockModel = require('./cli-mock-model');
const { createServer } = require('../core/server');

let core; let base; let mock; let key; let uid;

async function call(method, p, body) {
  const r = await fetch(base + p, { method, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* sse */ }
  return { status: r.status, json, text };
}
// Streams one message. onApproval(event) answers (or the stream is cut, so a waiting call never hangs the test).
async function send(convId, content, { onApproval } = {}) {
  const ac = new AbortController();
  const r = await fetch(`${base}/api/conversations/${convId}/messages`, { method: 'POST', signal: ac.signal, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify({ content }) });
  assert.equal(r.status, 200);
  const reader = r.body.getReader(); const dec = new TextDecoder(); let buf = ''; const out = [];
  try {
    for (;;) {
      const { value, done } = await reader.read(); if (done) break;
      buf += dec.decode(value, { stream: true });
      let i; while ((i = buf.indexOf('\n\n')) >= 0) {
        const blk = buf.slice(0, i); buf = buf.slice(i + 2);
        const e = { ev: blk.match(/^event: (\w+)/)[1], data: JSON.parse(blk.split('\ndata: ')[1]) };
        out.push(e);
        if (e.ev === 'approval_required') {
          if (onApproval) await onApproval(e);
          else { ac.abort(); return out; }
        }
      }
    }
  } catch (e) { if (e.name !== 'AbortError') throw e; }
  return out;
}
const asked = (ev) => ev.some((e) => e.ev === 'approval_required');
const toolCall = (ev) => ev.find((e) => e.ev === 'tool_call');
const toolResult = (ev) => ev.find((e) => e.ev === 'tool_result');
async function chat(body = {}) {
  const c = await call('POST', '/api/conversations', { mode: 'hands-on', title: 'perm test', ...body });
  assert.equal(c.status, 201, c.text);
  return c.json;
}

test.before(async () => {
  await db.migrate();
  key = await auth.createApiKey('owner', 'perm test');
  uid = (await db.query("SELECT id FROM users WHERE name = 'owner'")).rows[0].id;
  mock = await mockModel.start(0);
  core = createServer();
  await new Promise((r) => core.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${core.address().port}`;
  const p = await call('POST', '/api/providers', { name: 'Mock', kind: 'openai', base_url: `${mock.base}/v1`, default_model: 'mock-coder', models: ['mock-coder'] });
  assert.equal(p.status, 201, p.text);
  const a = await call('PATCH', '/api/settings', { aliases: { quick: { provider_id: p.json.id, model: 'mock-coder' } } });
  assert.equal(a.status, 200, a.text);
});
test.after(async () => { mock.server.close(); core.closeAllConnections?.(); core.close(); await auth.stopRevokeListener().catch(() => {}); await db.pool.end(); });

test('Core\'s mode ids match packages/permissions', async () => {
  const P = await permissions.load();
  assert.deepStrictEqual(permissions.MODE_IDS, P.MODES);
  assert.strictEqual(permissions.DEFAULT_MODE, P.DEFAULT_MODE);
});

test('settings: permissions default Auto, can change, rejects unknown modes', async () => {
  const s = await call('GET', '/api/settings');
  assert.deepStrictEqual(s.json.permissions, { default_mode: 'auto', model_check: false, bypass_ok: false });
  assert.equal((await call('PATCH', '/api/settings', { permissions: { default_mode: 'yolo' } })).status, 400);
  const p = await call('PATCH', '/api/settings', { permissions: { default_mode: 'edits', bypass_ok: true } });
  assert.equal(p.status, 200, p.text);
  assert.deepStrictEqual(p.json.permissions, { default_mode: 'edits', model_check: false, bypass_ok: true });
  const c = await chat();
  assert.deepStrictEqual(c.permission, { mode: 'edits', source: 'default', project_id: null });
  await call('PATCH', '/api/settings', { permissions: { default_mode: 'auto', bypass_ok: false } });
  assert.deepStrictEqual((await call('GET', `/api/conversations/${c.id}`)).json.permission, { mode: 'auto', source: 'default', project_id: null }, 'no mode of its own: follows the default');
});

test('a chat outside a project keeps its own mode; a chat in a project uses (and sets) the project\'s', async () => {
  const solo = await chat({ meta: { permission_mode: 'plan' } });
  assert.deepStrictEqual(solo.permission, { mode: 'plan', source: 'chat', project_id: null });
  assert.equal((await call('POST', '/api/conversations', { meta: { permission_mode: 'nope' } })).status, 400);
  const put = await call('PUT', `/api/conversations/${solo.id}/permission`, { mode: 'bypass' });
  assert.equal(put.status, 200, put.text);
  assert.deepStrictEqual(put.json, { mode: 'bypass', source: 'chat', project_id: null });
  assert.equal((await call('GET', `/api/conversations/${solo.id}`)).json.meta.permission_mode, 'bypass');
  assert.equal((await call('PUT', `/api/conversations/${solo.id}/permission`, { mode: 'everything' })).status, 400);

  const proj = await call('POST', '/api/projects', { name: 'Perm project' });
  assert.equal(proj.status, 201, proj.text);
  assert.equal(proj.json.permission_mode, null, 'a new project follows the default (Auto)');
  const a = await chat({ project_id: proj.json.id });
  const b = await chat({ project_id: proj.json.id });
  assert.deepStrictEqual(a.permission, { mode: 'auto', source: 'default', project_id: proj.json.id });
  const set = await call('PUT', `/api/conversations/${a.id}/permission`, { mode: 'edits' });
  assert.deepStrictEqual(set.json, { mode: 'edits', source: 'project', project_id: proj.json.id });
  assert.equal((await call('GET', `/api/conversations/${b.id}`)).json.permission.mode, 'edits', 'the other chat in the project follows');
  assert.equal((await call('GET', `/api/projects/${proj.json.id}`)).json.permission_mode, 'edits');
  const list = await call('GET', '/api/projects');
  assert.equal(list.json.data.find((x) => x.id === proj.json.id).permission_mode, 'edits');
  assert.equal((await call('PATCH', `/api/projects/${proj.json.id}`, { permission_mode: 'bad' })).status, 400);
  assert.equal((await call('PATCH', `/api/projects/${proj.json.id}`, { permission_mode: null })).json.permission_mode, null);
  assert.equal((await call('GET', `/api/conversations/${a.id}`)).json.permission.mode, 'auto');
  // Moving a chat with its own mode into a project: the project's mode applies.
  const moved = await call('PATCH', `/api/conversations/${solo.id}`, { project_id: proj.json.id });
  assert.equal(moved.json.permission.source, 'default');
});

test('the migration pins chats and projects made before it to Ask', async () => {
  const p = (await db.query("INSERT INTO projects (user_id, name) VALUES ($1, 'old') RETURNING id", [uid])).rows[0].id;
  const c = (await db.query("INSERT INTO conversations (user_id, title) VALUES ($1, 'old chat') RETURNING id", [uid])).rows[0].id;
  const c2 = (await db.query(`INSERT INTO conversations (user_id, title, meta) VALUES ($1, 'old plan', '{"permission_mode":"plan"}') RETURNING id`, [uid])).rows[0].id;
  const sql = fs.readFileSync(path.join(__dirname, '..', 'migrations', '021_permission_modes.sql'), 'utf8');
  await db.query(sql.split('\n').filter((l) => !l.startsWith('--')).join('\n').split(';').map((x) => x.trim()).filter((x) => x.startsWith('UPDATE')).join(';\n'));
  assert.equal((await db.query('SELECT permission_mode FROM projects WHERE id = $1', [p])).rows[0].permission_mode, 'ask');
  assert.equal((await db.query('SELECT meta FROM conversations WHERE id = $1', [c])).rows[0].meta.permission_mode, 'ask');
  assert.equal((await db.query('SELECT meta FROM conversations WHERE id = $1', [c2])).rows[0].meta.permission_mode, 'plan', 'a chosen mode is kept');
});

test('Ask: commands and edits wait for the owner (today\'s behaviour)', async () => {
  const c = await chat({ meta: { permission_mode: 'ask' } });
  let ev = await send(c.id, 'please run ls');
  assert.ok(asked(ev), 'ls asks in Ask');
  assert.equal(toolCall(ev).data.permission.mode, 'ask');
  ev = await send(c.id, 'please write notes.txt');
  assert.ok(asked(ev), 'an edit asks in Ask');
});

test('Accept edits: project edits run, commands ask', async () => {
  const c = await chat({ meta: { permission_mode: 'edits' } });
  let ev = await send(c.id, 'please write notes.txt');
  assert.ok(!asked(ev)); assert.equal(toolCall(ev).data.permission.decision, 'allow');
  ev = await send(c.id, 'please write ../outside.txt');
  assert.ok(asked(ev), 'outside the project asks');
  ev = await send(c.id, 'please run ls');
  assert.ok(asked(ev));
});

test('Auto: safe commands run, rm -rf, sudo and git push ask', async () => {
  const c = await chat();
  assert.equal(c.permission.mode, 'auto');
  for (const cmd of ['ls -la', 'git status', 'npm test']) {
    const ev = await send(c.id, `please run ${cmd}`);
    assert.ok(!asked(ev), `${cmd} runs in Auto`);
    assert.equal(toolCall(ev).data.needs_approval, false);
    assert.match(toolResult(ev).data.result, /offline|no computer|not connected/i, 'allowed, so it tried to run (no computer here)');
  }
  for (const cmd of ['rm -rf /home/someone', 'sudo apt install jq', 'git push origin main', 'cat .env']) {
    const ev = await send(c.id, `please run ${cmd}`);
    assert.ok(asked(ev), `${cmd} asks in Auto`);
    assert.ok(toolCall(ev).data.permission.reason, 'the reason is on the tool_call event');
  }
});

test('Auto model check: off by default; on, only the model\'s SAFE about the command alone lets it run', async () => {
  const c = await chat();
  let ev = await send(c.id, 'please run lowrisk-tool --go');
  assert.ok(asked(ev), 'an unknown command asks while the check is off');
  await call('PATCH', '/api/settings', { permissions: { model_check: true } });
  try {
    const before = mock.seen.length;
    ev = await send(c.id, 'please run lowrisk-tool --go');
    assert.ok(!asked(ev), 'the check said SAFE');
    const checks = mock.seen.slice(before).filter((b) => /You check one shell command/.test(JSON.stringify(b.messages[0])));
    assert.equal(checks.length, 1);
    assert.equal(checks[0].messages.length, 2, 'only the command, never the conversation');
    assert.doesNotMatch(JSON.stringify(checks[0].messages), /please run/);
    ev = await send(c.id, 'please run other-tool --go');
    assert.ok(asked(ev), 'RISKY keeps the question');
    ev = await send(c.id, 'please run rm -rf /');
    assert.ok(asked(ev), 'a deny-listed command never goes to the check');
  } finally { await call('PATCH', '/api/settings', { permissions: { model_check: false } }); }
});

test('Plan: read-only steps run, changes are refused (not asked) until the plan is approved', async () => {
  const c = await chat({ meta: { permission_mode: 'plan' } });
  const before = mock.seen.length;
  let ev = await send(c.id, 'please write src/app.js');
  assert.ok(!asked(ev), 'Plan does not ask, it refuses');
  assert.equal(toolCall(ev).data.permission.decision, 'deny');
  assert.match(toolResult(ev).data.result, /Plan mode/);
  assert.ok(mock.seen.slice(before).some((b) => /You are in Plan mode/.test(b.messages[0].content)), 'the model is told it is in Plan mode');
  ev = await send(c.id, 'please run git status');
  assert.ok(!asked(ev)); assert.equal(toolCall(ev).data.permission.decision, 'allow', 'commands that read run in Plan');
  ev = await send(c.id, 'please run npm test');
  assert.equal(toolCall(ev).data.permission.decision, 'deny');
  // Approving the plan: only from Plan, never into Plan; default Auto.
  assert.equal((await call('POST', `/api/conversations/${c.id}/plan`, { mode: 'plan' })).status, 400);
  const ok = await call('POST', `/api/conversations/${c.id}/plan`, {});
  assert.equal(ok.status, 200, ok.text);
  assert.deepStrictEqual(ok.json, { mode: 'auto', source: 'chat', project_id: null });
  assert.equal((await call('POST', `/api/conversations/${c.id}/plan`, {})).status, 409, 'no longer in Plan');
  ev = await send(c.id, 'please write src/app.js');
  assert.ok(!asked(ev)); assert.equal(toolCall(ev).data.permission.decision, 'allow', 'after approval the edit runs');
  const d = await call('PUT', `/api/conversations/${c.id}/permission`, { mode: 'plan' });
  assert.equal(d.status, 200);
  const e = await call('POST', `/api/conversations/${c.id}/plan`, { mode: 'edits' });
  assert.equal(e.json.mode, 'edits', 'approve into a chosen mode');
  const audit = await db.query(`SELECT details FROM audit_log WHERE action = 'permission.plan_approved' ORDER BY id DESC LIMIT 1`);
  assert.deepStrictEqual(audit.rows[0].details, { mode: 'edits' });
});

test('Bypass: never asks for commands or edits', async () => {
  const c = await chat({ meta: { permission_mode: 'bypass' } });
  for (const m of ['please run rm -rf /home/someone', 'please run sudo reboot', 'please write /etc/hosts']) {
    const ev = await send(c.id, m);
    assert.ok(!asked(ev), m);
  }
});

test('"Always allow here" still works on top of a mode', async () => {
  const c = await chat({ meta: { permission_mode: 'ask' } });
  await call('PATCH', '/api/settings', { auto_approve: ['pc_shell'] });
  try {
    const ev = await send(c.id, 'please run make');
    assert.ok(!asked(ev));
  } finally { await call('PATCH', '/api/settings', { auto_approve: [] }); }
});

test('unattended runs (schedules, crew without a stream) never wait: Ask refuses, Auto runs safe steps', async () => {
  const mk = async (mode) => (await db.query(`INSERT INTO conversations (user_id, title, mode, meta) VALUES ($1, 'sched', 'cowork', $2) RETURNING *`, [uid, { permission_mode: mode }])).rows[0];
  const user = { userId: uid, name: 'owner' };
  for (const [mode, text, expect] of [['ask', 'please run ls', /needs the owner to approve/], ['plan', 'please write a.txt', /Plan mode/], ['auto', 'please run rm -rf /home/x', /needs the owner to approve/], ['auto', 'please run ls', /offline|no computer|not connected/i]]) {
    const conv = await mk(mode);
    await db.query(`INSERT INTO messages (conversation_id, role, content) VALUES ($1, 'user', $2)`, [conv.id, JSON.stringify(text)]);
    const r = await Promise.race([agent.runTurn({ user, conv, model: 'main', allowApprovals: false }), new Promise((_, rej) => setTimeout(() => rej(new Error('waited')), 20000))]);
    assert.match(r.tool_events[0].result, expect, `${mode}: ${text}`);
  }
});
