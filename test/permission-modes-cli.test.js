'use strict';
// Permission modes in the terminal (docs/plans/permission-modes.md): `teknik chat --mode`, Shift+Tab and
// /permissions in the chat prompt, /approve after a plan, `teknik ask --mode`, `teknik settings permissions mode`
// and `teknik code --mode` (OpenCode rules and its plan agent). Against a test Core with the mock model from
// test/cli-mock-model.js. Database: in-memory PGlite; the live .env is never read.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { Readable } = require('stream');
process.env.TEKNIK_DB = 'pglite'; process.env.TEKNIK_PGLITE_DIR = 'memory://'; process.env.NODE_ENV = 'test';
process.env.TEKNIK_FILES_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-files-perm-cli-'));
process.env.TEKNIK_SECRET_KEY = crypto.randomBytes(32).toString('base64');
process.env.TEKNIK_ENV_FILE = path.join(os.tmpdir(), `teknik-perm-cli-no-env-${process.pid}`);

const db = require('../core/db');
const auth = require('../core/auth');
const mockModel = require('./cli-mock-model');
const { createServer } = require('../core/server');
const { main } = require('../packages/cli/router');
const code = require('../packages/cli/commands/code');

let core; let base; let mock; let key;
const D = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-perm-cli-'));
function cleanEnv(extra = {}) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^TEKNIK_/.test(k) && k !== 'NO_COLOR') env[k] = v;
  return { ...env, TEKNIK_CONFIG_DIR: path.join(D, 'config'), TEKNIK_HOME: path.join(D, 'home'), NO_COLOR: '1', TEKNIK_CORE: base, TEKNIK_API_KEY: key, TEKNIK_DESKTOP_BIN: path.join(D, 'no-desktop'), ...extra };
}
function sink(tty = false) { const s = { text: '', write(c) { s.text += c; return true; }, isTTY: tty }; return s; }
async function run(argv, { stdin, interactive = false } = {}) {
  const stdout = sink(); const stderr = sink();
  const c = await main(argv, { env: cleanEnv(), stdout, stderr, interactive, stdin: stdin || Readable.from([]) });
  let json = null; try { json = JSON.parse(stdout.text); } catch { /* not json */ }
  return { code: c, out: stdout.text, err: stderr.text, json };
}
const lines = (...l) => Readable.from([l.map((x) => `${x}\n`).join('')]);
async function call(method, p, body) {
  const r = await fetch(base + p, { method, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: r.status, json, text };
}

test.before(async () => {
  await db.migrate();
  key = await auth.createApiKey('owner', 'perm cli test');
  mock = await mockModel.start(0);
  core = createServer();
  await new Promise((r) => core.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${core.address().port}`;
  const p = await call('POST', '/api/providers', { name: 'Mock', kind: 'openai', base_url: `${mock.base}/v1`, default_model: 'mock-coder', models: ['mock-coder'] });
  assert.equal(p.status, 201, p.text);
});
test.after(async () => { mock.server.close(); core.closeAllConnections?.(); core.close(); await auth.stopRevokeListener().catch(() => {}); await db.pool.end(); });

test('chat --mode: Plan blocks a write, Bypass never asks (and warns first), Auto runs safe commands alone', async () => {
  let r = await run(['chat', '--hands-on', '--mode', 'plan', '--json'], { stdin: lines('please write notes.txt') });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.json.permission && r.json.permission.mode, 'plan');
  const ev = r.json.replies[0].tool_events[0];
  assert.equal(ev.name, 'pc_write_file');
  assert.equal(ev.ok, false);
  assert.match(ev.result, /Plan mode: this step changes things, so it was not run/);
  assert.deepEqual(r.json.replies[0].approvals, [], 'Plan refuses without asking');
  assert.equal((await call('GET', `/api/conversations/${r.json.conversation_id}`)).json.permission.mode, 'plan', 'kept on the chat');

  r = await run(['chat', '--hands-on', '--permission-mode', 'bypass', '--json'], { stdin: lines('please run rm -rf build') });
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, /Bypass: In Bypass the AI runs every command/);
  assert.deepEqual(r.json.replies[0].approvals, [], 'Bypass does not ask');
  assert.equal(r.json.replies[0].tool_events[0].permission.decision, 'allow');
  assert.equal(r.json.replies[0].tool_events[0].permission.mode, 'bypass');

  r = await run(['chat', '--hands-on', '--mode', 'auto', '--json'], { stdin: lines('please run ls -la', 'please run sudo reboot') });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.json.replies[0].approvals, [], 'ls runs on its own in Auto');
  assert.equal(r.json.replies[0].tool_events[0].permission.mode, 'auto');
  // Human output names the mode that let it run.
  const h = await run(['chat', '--hands-on', '--mode', 'auto'], { stdin: lines('please run ls -la') });
  assert.match(h.err, /\[tool\] pc_shell[\s\S]*allowed by Auto/);
  assert.equal(r.json.replies[1].approvals[0].name, 'pc_shell', 'sudo still asks (refused: no terminal here)');
  assert.equal(r.json.replies[1].approvals[0].decision, 'refuse');

  r = await run(['chat', '--hands-on', '--mode', 'ask', '--json'], { stdin: lines('please run ls -la') });
  assert.equal(r.json.replies[0].approvals[0].decision, 'refuse', 'Ask mode asks even for ls');

  assert.equal((await run(['chat', '--mode', 'maybe'])).code, 2);
  assert.equal((await run(['chat', '--mode', 'ask', '--permission-mode', 'plan'])).code, 2);
});

test('chat: Shift+Tab and /permissions switch the mode; /approve leaves Plan and builds', async () => {
  // A script sends Shift+Tab's key code on its own line (a terminal in line mode does the same).
  let r = await run(['chat', '--hands-on', '--json'], { stdin: lines('hello', '\x1b[Z', 'please run make') });
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, /Permissions: Plan\. Reads and plans, changes nothing until you approve\./, 'Auto (the default) -> Plan');
  assert.match(r.json.replies[1].tool_events[0].result, /Plan mode/, 'make is not run in Plan');
  const id = r.json.conversation_id;
  assert.equal((await call('GET', `/api/conversations/${id}`)).json.permission.mode, 'plan');

  // Bypass is left out of Shift+Tab until its warning was accepted.
  r = await run(['chat', '--continue', id, '--history', '0', '--json'], { stdin: lines('\x1b[Z', '\x1b[Z') });
  assert.match(r.err, /Permissions: Ask\./, 'Plan -> Ask: Bypass skipped');
  assert.match(r.err, /Permissions: Accept edits\./);
  assert.equal((await call('GET', `/api/conversations/${id}`)).json.permission.mode, 'edits');

  r = await run(['chat', '--continue', id, '--history', '0', '--json'], { stdin: lines('/permissions', '/permissions plan', 'please run ls', '/approve', '/permissions') });
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, /Permissions: Accept edits\n {2} {2}ask/);
  assert.match(r.err, /\* edits {3}Accept edits: Edits project files without asking, asks before commands/);
  assert.match(r.err, /Plan approved\. Permissions: Auto\./);
  assert.equal(r.json.replies.length, 2);
  assert.match(r.json.replies[1].content, /You said: Go ahead with the plan\./);
  assert.match(r.err, /\* auto {4}Auto/);
  assert.equal((await call('GET', `/api/conversations/${id}`)).json.permission.mode, 'auto');

  r = await run(['chat', '--continue', id, '--history', '0'], { stdin: lines('/approve', '/permissions nope') });
  assert.match(r.err, /\/approve is for a plan/);
  assert.match(r.err, /\/permissions is one of ask, edits, auto, plan, bypass\./);
});

test('chat --mode in a project sets the project\'s mode; ask --mode; settings permissions mode', async () => {
  const p = (await call('POST', '/api/projects', { name: 'Perm project' })).json;
  let r = await run(['chat', '--project', p.id, '--mode', 'edits', '--json'], { stdin: lines('hi') });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json.permission.source, 'project');
  assert.equal((await call('GET', `/api/projects/${p.id}`)).json.permission_mode, 'edits');

  r = await run(['ask', '--hands-on', '--mode', 'auto', 'please run ls', '--json']);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.json.approvals, []);
  r = await run(['ask', '--hands-on', '--mode', 'ask', 'please run ls', '--json']);
  assert.equal(r.json.approvals[0].decision, 'refuse');
  assert.equal((await run(['ask', '--mode', 'sometimes', 'x'])).code, 2);

  r = await run(['settings', 'permissions', 'mode', 'plan', '--json']);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json.mode, 'plan');
  r = await run(['chat', '--json'], { stdin: lines('hello') });
  assert.equal((await call('GET', `/api/conversations/${r.json.conversation_id}`)).json.permission.mode, 'plan', 'new chats use the default');
  r = await run(['settings', 'permissions', 'mode', 'bypass', '--json']);
  assert.match(r.err, /Bypass: In Bypass/);
  assert.equal(r.json.bypass_ok, true, 'choosing Bypass accepts its warning');
  r = await run(['settings', 'permissions', 'model-check', 'on']);
  assert.match(r.out, /Mode for new chats and projects\s+Bypass/);
  assert.match(r.out, /Check unclear commands with the Quick model\s+on/);
  assert.equal((await run(['settings', 'permissions', 'mode', 'loose'])).code, 2);
  await call('PATCH', '/api/settings', { permissions: { default_mode: 'auto', model_check: false, bypass_ok: false } });
});

test('code --mode: OpenCode rules for the mode and the plan agent for Plan', async () => {
  const P = await import('../packages/permissions/index.js');
  const plan = code.parseArgs(['--mode', 'plan', 'some/dir']);
  assert.equal(plan.mode, 'plan');
  plan.modeRules = P.opencodeRules('plan', { answer: false });
  let lp = code.launchPlan(plan, null, { OPENCODE_CONFIG_CONTENT: JSON.stringify({ permissions: [{ action: 'edit', resource: '*', effect: 'allow' }] }) });
  assert.deepEqual(lp.args, ['--standalone', '--agent', 'plan', 'some/dir']);
  const cfg = JSON.parse(lp.env.OPENCODE_CONFIG_CONTENT);
  assert.deepEqual(cfg.permissions[0], { action: 'edit', resource: '*', effect: 'allow' }, 'the config\'s own rules stay first');
  assert.ok(cfg.permissions.some((x) => x.action === 'edit' && x.effect === 'deny'), 'Plan denies edits');

  const by = code.parseArgs(['--mode=bypass', '--', '--agent', 'build']);
  by.modeRules = P.opencodeRules('bypass', { answer: false });
  lp = code.launchPlan(by, null, {});
  assert.deepEqual(lp.args, ['--standalone', '--agent', 'build'], 'only Plan picks the agent; the user\'s own --agent wins');
  assert.deepEqual(JSON.parse(lp.env.OPENCODE_CONFIG_CONTENT).permissions, [{ action: '*', resource: '*', effect: 'allow' }]);

  assert.throws(() => code.parseArgs(['--mode', 'risky']), /--mode is one of/);
  assert.throws(() => code.parseArgs(['--mode', 'auto', '--setup']), /--mode does not go with --setup/);
  assert.equal(code.parseArgs(['x']).mode, undefined);
});

test('chat on a terminal: the Shift+Tab key switches the mode without typing into the line', async () => {
  const { PassThrough } = require('stream');
  const stdin = new PassThrough(); stdin.isTTY = true;
  const stdout = sink(true);
  // readline on a terminal needs a real stream to write to.
  const stderr = new PassThrough(); stderr.isTTY = true; stderr.columns = 120; stderr.text = '';
  stderr.on('data', (c) => { stderr.text += c; });
  const done = main(['chat'], { env: cleanEnv(), stdout, stderr, interactive: true, stdin });
  const wait = async (re) => { for (let i = 0; i < 100 && !re.test(stderr.text); i++) await new Promise((r) => setTimeout(r, 50)); };
  await wait(/Shift\+Tab switches/);
  assert.match(stderr.text, /permissions Auto \(Shift\+Tab switches\)/);
  stdin.write('hel');
  stdin.write('\x1b[Z'); // Shift+Tab while typing: Auto -> Plan, the typed text stays
  await wait(/Permissions: Plan/);
  stdin.write('lo\r');
  await wait(/You said/);
  stdin.end();
  assert.equal(await done, 0, stderr.text);
  assert.match(stdout.text, /You said: hello\n/, 'the key code never reached the message');
  const latest = (await call('GET', '/api/conversations?limit=1')).json.data[0];
  assert.equal((await call('GET', `/api/conversations/${latest.id}`)).json.permission.mode, 'plan');
});
