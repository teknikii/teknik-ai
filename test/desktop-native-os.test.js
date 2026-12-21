'use strict';
// Native OS features of the desktop app (WP-U2b, docs/contracts.md section 37), JavaScript side:
// 1. The shim's os actions (node:vm): they only navigate to <local>__native/os/..., one at a time, clean their input,
//    keep items the app hands over until the page acknowledges them, and do nothing without the app's os data.
// 2. app/js/native-os.js: approval badge and notifications, Quick ask reports, attachments, pending items, shortcuts.
// 3. desktop/quick/quick.js: the Quick ask window's states.
// The Rust side has its own cargo tests (src/os/*.rs), run by .github/workflows/apps.yml.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const SHIM = fs.readFileSync(path.join(ROOT, 'desktop', 'shim', 'teknik-native.js'), 'utf8');
const PLACEHOLDER = '/*TEKNIK_NATIVE_INIT*/null';
const OS = { notifications: false, badge: true, quickAsk: '', quickAskError: null, openWith: false, can: { notifications: true, badge: true, quickAsk: true, openWith: true, jumpList: false } };
const withInit = (init) => SHIM.replace(PLACEHOLDER, JSON.stringify(init));

// A window for the shim with a controllable timer queue.
function runShim(src, { timers = true } = {}) {
  const nav = []; const events = []; const pendingTimers = [];
  const win = { addEventListener() {}, dispatchEvent(e) { events.push(e.type); return true; } };
  const location = {};
  Object.defineProperty(location, 'href', { set(v) { nav.push(v); }, get() { return 'https://core.example.com/'; } });
  win.location = location;
  const g = { window: win, navigator: { userAgent: 'Mozilla/5.0 (X11; Linux x86_64)' }, Event: class { constructor(t) { this.type = t; } } };
  if (timers) g.setTimeout = (fn) => { pendingTimers.push(fn); return pendingTimers.length; };
  const ctx = vm.createContext(g);
  vm.runInContext(src, ctx);
  const flush = () => { while (pendingTimers.length) pendingTimers.shift()(); };
  return { native: win.teknikNative, sync: win.__teknikNativeSync, deliver: win.__teknikNativeDeliver, nav, events, flush };
}

test('shim: without the app os data every os action does nothing', () => {
  const { native, nav } = runShim(SHIM);
  assert.equal(native.os, null);
  native.setOs('notifications', true);
  native.notify('approval', 'x', 'new');
  native.setBadge(3);
  native.quickReport('q1', 'done', null, 'hi');
  native.ack(1);
  assert.deepEqual(nav, []);
  assert.deepEqual(native.takePending(), []);
});

test('shim: os actions navigate to __native/os/..., one at a time, with clean input', () => {
  const { native, nav, flush } = runShim(withInit({ version: '1.0.0', features: {}, recentFolders: [], os: OS }));
  assert.deepEqual({ ...native.os, can: { ...native.os.can } }, OS);
  assert.ok(Object.isFrozen(native.os));
  native.setOs('notifications', true);
  native.setOs('quickAsk', 'Ctrl+Shift+Space');
  native.setOs('quickAsk', '');
  native.setOs('openWith', 0);
  native.setOs('rm', true); // unknown key: nothing
  native.notify('approval', 'Allow pc_shell?', 'c/abc');
  native.notify('phish', 'x'); // unknown kind: nothing
  native.setBadge(-4);
  native.setBadge('7');
  native.quickReport('q2', 'answering', 'conv-1', 'Hello & bye');
  native.quickReport('q2', 'exploded', null, '');
  assert.equal(nav.length, 1, 'the second address waits for the first');
  flush();
  assert.deepEqual(nav, [
    'tauri://localhost/__native/os/set?notifications=1',
    'tauri://localhost/__native/os/set?quickAsk=Ctrl%2BShift%2BSpace',
    'tauri://localhost/__native/os/set?quickAsk=',
    'tauri://localhost/__native/os/set?openWith=0',
    'tauri://localhost/__native/os/notify?kind=approval&body=Allow%20pc_shell%3F&target=c%2Fabc',
    'tauri://localhost/__native/os/badge?count=0',
    'tauri://localhost/__native/os/badge?count=7',
    'tauri://localhost/__native/os/quick?id=q2&state=answering&conv=conv-1&text=Hello%20%26%20bye',
  ]);
});

test('shim: items from the app wait until the page acknowledges them', () => {
  const { native, deliver, sync, nav, events, flush } = runShim(withInit({ version: '1.0.0', features: {}, recentFolders: [], os: OS }));
  deliver([{ seq: 1, kind: 'open', payload: { target: 'c/x' } }, { seq: 2, kind: 'attach', payload: { name: 'a.txt', text: 'hi' } }, { seq: 3, kind: 'shell', payload: {} }, null]);
  deliver([{ seq: 1, kind: 'open', payload: { target: 'c/x' } }]); // delivered again after a page load: kept once
  assert.deepEqual(events, ['teknik-native-pending']);
  assert.deepEqual(native.takePending().map((p) => [p.seq, p.kind]), [[1, 'open'], [2, 'attach']]);
  native.ack(1);
  native.ack('x');
  flush();
  assert.deepEqual(native.takePending().map((p) => p.seq), [2]);
  assert.deepEqual(nav, ['tauri://localhost/__native/os/ack?seq=1']);
  // The app pushes new settings (after a change in Settings > Desktop).
  sync({ features: {}, recentFolders: [], os: { ...OS, notifications: true, quickAsk: 'Ctrl+Shift+Space' } });
  assert.equal(native.os.notifications, true);
  assert.equal(native.os.quickAsk, 'Ctrl+Shift+Space');
});

test('shim: without timers (old engines, tests) os actions still go out in order', () => {
  const { native, nav } = runShim(withInit({ version: '1.0.0', features: {}, recentFolders: [], os: OS }), { timers: false });
  native.setBadge(1); native.setBadge(2);
  assert.deepEqual(nav, ['tauri://localhost/__native/os/badge?count=1', 'tauri://localhost/__native/os/badge?count=2']);
});

// ---------- app/js/native-os.js ----------

let M;
const fake = { calls: [], pending: [] };
function fakeNative(os = OS) {
  fake.calls = [];
  return {
    apiVersion: 2, os,
    setOs: (...a) => fake.calls.push(['setOs', ...a]),
    notify: (...a) => fake.calls.push(['notify', ...a]),
    setBadge: (n) => fake.calls.push(['badge', n]),
    quickReport: (...a) => fake.calls.push(['quick', ...a]),
    takePending: () => fake.pending.slice(),
    ack: (s) => { fake.calls.push(['ack', s]); fake.pending = fake.pending.filter((p) => p.seq !== s); },
  };
}
let focused = false;

test.before(async () => {
  globalThis.window = { teknikNative: null, addEventListener() {}, removeEventListener() {} };
  globalThis.document = { hasFocus: () => focused, hidden: false };
  if (typeof globalThis.File === 'undefined') globalThis.File = require('buffer').File;
  const src = fs.readFileSync(path.join(ROOT, 'app', 'js', 'native-os.js'), 'utf8')
    .replace("import { el } from './render.js';", 'const el = () => { throw new Error("no DOM in this test"); };');
  M = await import(`data:text/javascript;base64,${Buffer.from(src).toString('base64')}`);
});

test('native-os: nothing without the desktop app', () => {
  window.teknikNative = null;
  assert.equal(M.nativeOs(), null);
  assert.equal(M.notify('approval', 'x', 'new'), false);
  assert.equal(M.drainPending({}), 0);
  window.teknikNative = { apiVersion: 2, features: {} }; // a v2 shim without os (older app)
  assert.equal(M.nativeOs(), null);
});

test('native-os: approvals go on the badge, and new ones notify only in the background', async () => {
  window.teknikNative = fakeNative();
  let answer = { data: [{ id: 'conv:c1:call_1', kind: 'conversation', tool: 'pc_shell', conversation_id: 'c1', title: 'Fix', computer: 'desk' }], count: 1 };
  const w = M.createApprovalWatch({ get: async () => answer });
  focused = false;
  await w.poll();
  assert.deepEqual(fake.calls, [['badge', 1]], 'the first answer only learns what is waiting');
  fake.calls = [];
  answer = { data: [...answer.data, { id: 'live:L1:r1', kind: 'live', tool: 'bash', live_id: 'L1', title: 'Session' }, { id: 'task:4', kind: 'crew_task', tool: 'web', title: 'Report' }] };
  await w.poll();
  assert.deepEqual(fake.calls, [
    ['badge', 3],
    ['notify', 'session', 'Allow bash in "Session"?', 'live/L1'],
    ['notify', 'approval', 'Allow web in "Report"?', 'crew'],
  ]);
  fake.calls = [];
  await w.poll();
  assert.deepEqual(fake.calls, [], 'same list: no badge change, no new notification');
  focused = true;
  answer = { data: [{ id: 'conv:c2:call_9', kind: 'conversation', tool: 'pc_shell', conversation_id: 'c2' }] };
  w.markSeen('conv:c9:x');
  await w.poll();
  assert.deepEqual(fake.calls, [['badge', 1]], 'in front: no notification');
  focused = false;
  w.markSeen('conv:c3:call_2'); // the stream already told the owner
  answer = { data: [...answer.data, { id: 'conv:c3:call_2', kind: 'conversation', tool: 'pc_shell', conversation_id: 'c3' }] };
  fake.calls = [];
  await w.poll();
  assert.deepEqual(fake.calls, [['badge', 2]]);
  assert.equal(M.approvalTarget({ kind: 'conversation', conversation_id: 'abc' }), 'c/abc');
  assert.equal(M.approvalTarget({ kind: 'conversation' }), 'new');
  assert.equal(M.approvalText({ tool: 'pc_shell', computer: 'desk', title: 'T' }), 'Allow pc_shell on desk in "T"?');
});

test('native-os: a long reply notifies, a quick one does not', () => {
  window.teknikNative = fakeNative();
  focused = false;
  assert.equal(M.replyFinished({ id: 'c1', title: 'Plan' }, 0, 5000), false);
  assert.equal(M.replyFinished({ id: 'c1', title: 'Plan' }, 0, 20000), true);
  assert.deepEqual(fake.calls, [['notify', 'reply', '"Plan" has an answer.', 'c/c1']]);
  focused = true;
  assert.equal(M.replyFinished({ id: 'c1' }, 0, 20000), false);
  focused = false;
});

test('native-os: Quick ask reports are throttled while answering', () => {
  window.teknikNative = fakeNative();
  let t = 0;
  const r = M.createQuickReporter('q5', { gap: 700, now: () => t });
  r.started('conv-1');
  t = 1000; assert.equal(r.progress('He'), true);
  t = 1200; assert.equal(r.progress('Hel'), false);
  t = 1800; assert.equal(r.progress('Hello'), true);
  r.done('Hello there');
  r.error();
  assert.deepEqual(fake.calls, [
    ['quick', 'q5', 'started', 'conv-1', ''],
    ['quick', 'q5', 'answering', 'conv-1', 'He'],
    ['quick', 'q5', 'answering', 'conv-1', 'Hello'],
    ['quick', 'q5', 'done', 'conv-1', 'Hello there'],
    ['quick', 'q5', 'error', 'conv-1', 'Teknik could not answer.'],
  ]);
});

test('native-os: files from Open in Teknik', () => {
  const pic = M.readAttachment({ name: 'a.png', type: 'image/png', data: Buffer.from([1, 2, 3]).toString('base64') });
  assert.equal(pic.name, 'a.png');
  assert.equal(pic.file.type, 'image/png');
  assert.equal(pic.file.size, 3);
  assert.deepEqual(M.readAttachment({ name: 'n.md', text: '# hi' }), { name: 'n.md', text: '# hi' });
  assert.match(M.readAttachment({ name: 'big.mov', error: 'too_big' }).error, /big\.mov is too big/);
  assert.match(M.readAttachment({ name: 'x.bin', error: 'not_supported' }).error, /pictures and text files/);
  assert.match(M.readAttachment({ name: 'x.svg', type: 'image/svg+xml', data: 'PHN2Zz4=' }).error, /cannot be attached/, 'only the picture types the chat takes');
  assert.equal(M.textForComposer('a.js', 'let a = 1;\n\n'), 'a.js:\n```\nlet a = 1;\n```\n\n');
  assert.equal(M.textForComposer('r.md', 'x ```y```'), 'r.md:\n~~~~\nx ```y```\n~~~~\n\n');
});

test('native-os: pending items reach their handler once and are acknowledged', () => {
  window.teknikNative = fakeNative();
  fake.pending = [{ seq: 4, kind: 'open', payload: { target: 'c/1' } }, { seq: 5, kind: 'quick', payload: { id: 'q1', text: 'hi' } }, { seq: 6, kind: 'other', payload: {} }];
  const got = [];
  const n = M.drainPending({ open: (p) => got.push(['open', p.target]), quick: (p) => got.push(['quick', p.id]) });
  assert.equal(n, 2);
  assert.deepEqual(got, [['open', 'c/1'], ['quick', 'q1']]);
  assert.deepEqual(fake.calls.filter((c) => c[0] === 'ack').map((c) => c[1]), [4, 5, 6], 'unknown kinds are acknowledged too, so the app drops them');
  assert.equal(M.drainPending({ open: () => {} }), 0, 'nothing twice');
});

test('native-os: recording a shortcut', () => {
  const ev = (code, mods = {}) => ({ code, ctrlKey: false, altKey: false, metaKey: false, shiftKey: false, ...mods });
  assert.equal(M.comboFromEvent(ev('Space', { ctrlKey: true, shiftKey: true })), 'Ctrl+Shift+Space');
  assert.equal(M.comboFromEvent(ev('KeyK', { metaKey: true, altKey: true })), 'Alt+Super+K');
  assert.equal(M.comboFromEvent(ev('Digit3', { ctrlKey: true })), 'Ctrl+3');
  assert.equal(M.comboFromEvent(ev('F9', { altKey: true })), 'Alt+F9');
  assert.equal(M.comboFromEvent(ev('ArrowUp', { ctrlKey: true })), 'Ctrl+Up');
  assert.equal(M.comboFromEvent(ev('ShiftLeft', { shiftKey: true })), null, 'a modifier on its own');
  assert.equal(M.comboFromEvent(ev('F13', { ctrlKey: true })), null);
  assert.equal(M.comboLabel(''), '');
  assert.match(M.comboLabel('CmdOrCtrl+Shift+Space'), /^(Ctrl|Cmd)\+Shift\+Space$/);
});

// ---------- desktop/quick/quick.js ----------

test('Quick ask window: sending, answers for this question only, not taken in time', async () => {
  const { createQuick } = require(path.join(ROOT, 'desktop', 'quick', 'quick.js'));
  const renders = []; const invoked = []; const timers = [];
  const q = createQuick({
    invoke: async (cmd, args) => { invoked.push([cmd, args]); return 'q1'; },
    setTimer: (fn) => { timers.push(fn); return timers.length; },
    clearTimer: () => {},
    render: (v) => renders.push(v.state),
  });
  assert.equal(await q.ask('   '), false);
  assert.equal(await q.ask(' What is 2+2? '), true);
  assert.deepEqual(invoked, [['os_quick_send', { text: 'What is 2+2?' }]]);
  q.onReport({ id: 'q0', state: 'done', text: 'old' }); // another question: ignored
  q.onReport({ id: 'q1', state: 'started', conv: 'c-1' });
  q.onReport({ id: 'q1', state: 'answering', text: '4' });
  q.onReport({ id: 'q1', state: 'done', text: '4.' });
  assert.equal(q.state, 'done');
  assert.equal(q.conv, 'c-1');
  timers.forEach((t) => t()); // the timeout fires late: nothing changes once answered
  assert.equal(q.state, 'done');
  assert.deepEqual(renders, ['sending', 'answering', 'answering', 'done']);

  // Nobody takes the question (the main window shows the start page): say so.
  const r2 = []; const t2 = [];
  const q2 = createQuick({ invoke: async () => 'q2', setTimer: (fn) => { t2.push(fn); }, clearTimer: () => {}, render: (v) => r2.push(v.state) });
  await q2.ask('hi');
  t2.forEach((t) => t());
  assert.equal(q2.state, 'not-taken');

  // The app refuses (main window closed).
  const q3 = createQuick({ invoke: async () => { throw 'Teknik\'s main window is closed.'; }, setTimer: () => {}, clearTimer: () => {}, render: () => {} });
  assert.equal(await q3.ask('hi'), false);
  assert.equal(q3.state, 'error');
});

test('Quick ask page: bundled, strict CSP, plain copy', () => {
  const html = fs.readFileSync(path.join(ROOT, 'desktop', 'quick', 'index.html'), 'utf8');
  assert.match(html, /Content-Security-Policy" content="default-src 'self'; script-src 'self';/);
  assert.doesNotMatch(html, /https?:\/\/(?!ipc\.localhost)/, 'no remote address');
  const all = html + fs.readFileSync(path.join(ROOT, 'desktop', 'quick', 'quick.js'), 'utf8') + fs.readFileSync(path.join(ROOT, 'app', 'js', 'native-os.js'), 'utf8');
  assert.doesNotMatch(all, /\u2014/, 'no em dashes');
  assert.doesNotMatch(all, /\p{Extended_Pictographic}/u, 'no emojis');
});
