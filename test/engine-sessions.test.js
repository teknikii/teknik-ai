'use strict';
// Coding sessions on this computer (docs/contracts.md section 36, WP-R6): node/engine/sessions.js with a fake `teknik`
// (test/fixtures/fake-teknik.js). Off unless engine.json says so, the folder rules of section 34, the key only in the
// child's environment, at most 3 at once, stop, and the frames it sends back.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createSessions, switchFrom } = require('../node/engine/sessions');

const FAKE = path.join(__dirname, 'fixtures', 'fake-teknik.js');
fs.chmodSync(FAKE, 0o755);
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-es-')));
const ws = path.join(tmp, 'TeknikWork'); const app = path.join(tmp, 'app'); const docs = path.join(tmp, 'docs');
for (const d of [path.join(ws, 'site'), app, docs]) fs.mkdirSync(d, { recursive: true });
fs.symlinkSync(tmp, path.join(ws, 'escape'));
const LOG = path.join(tmp, 'fake.log'); const CTL = path.join(tmp, 'fake.ctl');
const KEY = 'tk_session0123456789abcdef';
const env = { PATH: process.env.PATH, HOME: path.join(tmp, 'home'), FAKE_TEKNIK_LOG: LOG, FAKE_TEKNIK_CTL: CTL, TEKNIK_ENGINE_TOKEN: 'tn_should_not_leak', TEKNIK_PROFILE: 'other' };
fs.mkdirSync(env.HOME);
const mode = (m) => fs.writeFileSync(CTL, m);
const logLines = () => (fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const waitFor = async (fn, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 25)); } throw new Error('timed out waiting'); };

function make({ on = true, folders = [{ path: app, label: 'app' }, { path: docs, write: false }], teknikBin = FAKE, max } = {}) {
  const frames = [];
  const s = createSessions({ send: (f) => frames.push(f), wsReal: ws, getFolders: () => folders, isOn: () => on, coreUrl: () => 'http://127.0.0.1:9', env, teknikBin, ...(max ? { max } : {}) });
  return { s, frames, frame: (id, t) => frames.find((f) => f.id === id && (!t || f.t === t)) };
}
const start = (h, id, extra = {}) => h.s.onFrame({ t: 'session_start', id, root: 'f1', path: '', core: 'http://ignored', key: KEY, prompt: '', mode: 'full', ...extra });

test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test('off by default: nothing runs, and the capability says off without looking anything up', async () => {
  const h = make({ on: false });
  assert.deepEqual(h.s.capability(), { on: false, opencode: null, teknik: null });
  assert.deepEqual(await h.s.refresh(), { on: false, opencode: null, teknik: null });
  start(h, 'off1');
  assert.equal(h.frame('off1').t, 'session_failed'); assert.equal(h.frame('off1').code, 'sessions_off');
  assert.equal(logLines().length, 0);
});

test('on: the capability carries the teknik and OpenCode versions from teknik code --headless --probe', async () => {
  const h = make();
  assert.deepEqual(await h.s.refresh(), { on: true, opencode: '2.6.4', teknik: '9.9.9' });
  const none = make({ teknikBin: null });
  assert.deepEqual(await none.s.refresh(), { on: true, opencode: null, teknik: null });
  start(none, 'nobin');
  assert.equal(none.frame('nobin').code, 'sessions_off');
});

test('the switch is read from engine.json on each use (only that file turns it on)', () => {
  const f = path.join(tmp, 'engine.json');
  const isOn = switchFrom(f);
  assert.equal(isOn(), false); // no file
  fs.writeFileSync(f, JSON.stringify({ sessions: 'yes' })); assert.equal(isOn(), false); // only true turns it on
  fs.writeFileSync(f, JSON.stringify({ sessions: true })); assert.equal(isOn(), true);
  fs.writeFileSync(f, '{broken'); assert.equal(isOn(), false);
  assert.equal(switchFrom(null, true)(), true); assert.equal(switchFrom(null)(), false);
});

test('starts teknik code --headless in the folder with the key only in the environment, and stops it', async () => {
  mode('print'); fs.rmSync(LOG, { force: true });
  const h = make();
  start(h, 's1', { path: '', prompt: 'fix the tests', instructions: 'Answer in French.' });
  const ok = await waitFor(() => h.frame('s1', 'session_started'));
  assert.match(ok.live_id, /^L-\d+$/);
  const run = logLines().find((l) => l.argv);
  assert.deepEqual(run.argv, ['code', '--headless', '--share=full', app]);
  assert.equal(run.cwd, app);
  assert.equal(run.env.TEKNIK_API_KEY, KEY);
  assert.equal(run.env.TEKNIK_CORE, 'http://127.0.0.1:9', 'the address this computer is linked to');
  assert.equal(run.env.TEKNIK_SESSION_PROMPT, 'fix the tests');
  assert.deepEqual(JSON.parse(run.env.TEKNIK_PLUGIN_OPTIONS), { instructions: 'Answer in French.' }, 'the owner\'s instructions reach the plugin options');
  assert.equal(run.env.TEKNIK_ENGINE_TOKEN, undefined, 'this computer\'s own token never reaches a session');
  assert.equal(run.env.TEKNIK_PROFILE, undefined);
  assert.ok(!run.argv.join(' ').includes('tk_'), 'no key in argv');
  // Nothing on disk holds the key (the fake's log is the test's own record).
  const onDisk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? onDisk(path.join(dir, e.name)) : e.isFile() && path.join(dir, e.name) !== LOG ? [fs.readFileSync(path.join(dir, e.name), 'utf8')] : []));
  assert.ok(!onDisk(env.HOME).concat(onDisk(app)).some((t) => t.includes(KEY)));
  assert.deepEqual(h.s.running(), ['s1']);
  h.s.onFrame({ t: 'session_stop', id: 's1' });
  const end = await waitFor(() => h.frame('s1', 'session_ended'));
  assert.equal(end.code, 0);
  assert.ok(logLines().some((l) => l.signal === 'SIGTERM'));
  assert.deepEqual(h.s.running(), []);
});

test('folder rules: a root this computer allows, writable, an existing folder inside it', async () => {
  mode('print');
  const h = make();
  const code = async (id, extra) => { start(h, id, extra); return (await waitFor(() => h.frame(id))).code; };
  assert.equal(await code('r1', { root: 'f2' }), 'read_only');
  assert.equal(await code('r2', { root: 'f9' }), 'no_root');
  assert.equal(await code('r3', { root: 'workspace', path: '../..' }), 'outside_root');
  assert.equal(await code('r4', { root: 'workspace', path: 'escape' }), 'outside_root');
  assert.equal(await code('r5', { root: 'workspace', path: 'gone' }), 'not_found');
  assert.equal(await code('r6', { key: 'not-a-key' }), 'bad_args');
  start(h, 'r7', { root: 'workspace', path: 'site' });
  assert.equal((await waitFor(() => h.frame('r7'))).t, 'session_started');
  h.s.stopAll();
  await waitFor(() => h.frame('r7', 'session_ended'));
});

test('at most 3 at once', async () => {
  mode('print');
  const h = make();
  for (const id of ['m1', 'm2', 'm3']) start(h, id);
  await waitFor(() => ['m1', 'm2', 'm3'].every((id) => h.frame(id, 'session_started')));
  start(h, 'm4');
  assert.equal(h.frame('m4').code, 'too_many_sessions');
  h.s.stopAll();
  await waitFor(() => ['m1', 'm2', 'm3'].every((id) => h.frame(id, 'session_ended')));
});

test('a child that fails before sharing is session_failed with its words; one that ends later is session_ended', async () => {
  mode('fail');
  const h = make();
  start(h, 'f1');
  const f = await waitFor(() => h.frame('f1'));
  assert.equal(f.t, 'session_failed'); assert.match(f.message, /OpenCode is not installed/);
  mode('exit');
  start(h, 'e1');
  await waitFor(() => h.frame('e1', 'session_started'));
  const end = await waitFor(() => h.frame('e1', 'session_ended'));
  assert.equal(end.code, 7);
});

test('a child that never shares is stopped and reported as a timeout', async () => {
  mode('hang');
  const prev = env.TEKNIK_SESSION_CHILD_TIMEOUT_MS; env.TEKNIK_SESSION_CHILD_TIMEOUT_MS = '400';
  try {
    const h = make();
    start(h, 'h1');
    const f = await waitFor(() => h.frame('h1'));
    assert.deepEqual([f.t, f.code], ['session_failed', 'timeout']);
    await waitFor(() => !h.s.running().length);
    assert.equal(h.frames.filter((x) => x.id === 'h1').length, 1, 'no session_ended after a failed start');
  } finally { if (prev === undefined) delete env.TEKNIK_SESSION_CHILD_TIMEOUT_MS; else env.TEKNIK_SESSION_CHILD_TIMEOUT_MS = prev; }
});
