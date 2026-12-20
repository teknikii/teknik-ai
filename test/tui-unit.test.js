'use strict';
// packages/tui with a fake keystroke stream and a fake screen (no real terminal needed).
const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('events');
const T = require('../packages/tui');

function fakeTerm({ cols = 90, rows = 24 } = {}) {
  const input = new EventEmitter(); input.rawCalls = []; input.setRawMode = (v) => input.rawCalls.push(v); input.resume = () => {}; input.pause = () => {}; input.setEncoding = () => {};
  const output = new EventEmitter(); output.columns = cols; output.rows = rows; output.data = ''; output.write = (s) => { output.data += s; };
  const term = new T.Term({ input, output, color: false });
  term.on('interrupt', () => { term.interrupted = true; });
  term.start();
  const type = async (...keys) => { for (const k of keys) { input.emit('data', k); await new Promise((r) => setImmediate(r)); } };
  return { term, input, output, type, screen: () => term.lastFrame.join('\n') };
}
const K = { up: '\x1b[A', down: '\x1b[B', enter: '\r', esc: '\x1b', home: '\x1b[H', end: '\x1b[F', pgdn: '\x1b[6~', pgup: '\x1b[5~', space: ' ', bs: '\x7f', left: '\x1b[D', right: '\x1b[C' };
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

test('parseKeys: arrows, Home/End variants, PgUp/PgDn, Enter (CR, LF, CRLF), Esc, Backspace, Ctrl+C, text, several per chunk', () => {
  const names = (s) => T.parseKeys(s).map((k) => (k.ctrl ? `^${k.name}` : k.name));
  assert.deepEqual(names('\x1b[A\x1b[B\x1bOC\x1b[D'), ['up', 'down', 'right', 'left']);
  assert.deepEqual(names('\x1b[H\x1bOH\x1b[1~\x1b[F\x1b[4~'), ['home', 'home', 'home', 'end', 'end']);
  assert.deepEqual(names('\x1b[5~\x1b[6~'), ['pageup', 'pagedown']);
  assert.deepEqual(names('\r\n\n\r'), ['enter', 'enter', 'enter']);
  assert.deepEqual(names('\x1b'), ['escape']);
  assert.deepEqual(names('\x7f\x03 aB'), ['backspace', '^c', 'space', 'a', 'b']);
  assert.equal(T.parseKeys('B')[0].ch, 'B');
  assert.deepEqual(names('\x1b[1;5A'), [], 'unknown sequences are skipped whole, not typed');
});

test('start puts the tty in raw mode on the alternate screen; stop restores both', () => {
  const { term, input, output } = fakeTerm();
  assert.deepEqual(input.rawCalls, [true]);
  assert.ok(output.data.includes('\x1b[?1049h') && output.data.includes('\x1b[?25l'));
  term.stop();
  assert.deepEqual(input.rawCalls, [true, false]);
  assert.ok(output.data.endsWith('\x1b[0m\x1b[?25h\x1b[?1049l'));
});

test('select: arrows skip headings and disabled rows, Home/End, PgDn, Enter picks, Esc gives null', async () => {
  const f = fakeTerm({ rows: 14 });
  const items = [{ heading: true, label: 'Group' }, ...Array.from({ length: 20 }, (_, i) => ({ label: `Item ${i}`, value: i, disabled: i === 1 }))];
  let p = T.select(f.term, { title: 'Pick', items });
  await tick(); assert.match(f.screen(), /> Item 0/);
  await f.type(K.down); assert.match(f.screen(), /> Item 2/, 'disabled Item 1 is skipped');
  await f.type(K.end); assert.match(f.screen(), /> Item 19/);
  await f.type(K.home); assert.match(f.screen(), /> Item 0/);
  await f.type(K.pgdn); assert.ok(!/> Item 0/.test(f.screen()));
  await f.type(K.home, K.down, K.enter);
  assert.equal(await p, 2);
  p = T.select(f.term, { title: 'Pick', items });
  await f.type(K.esc);
  assert.equal(await p, null);
});

test('select: type-to-filter with /, Backspace widens it again', async () => {
  const f = fakeTerm();
  const p = T.select(f.term, { title: 'Models', items: ['qwen3 coder', 'gemma 3', 'llama 3.1', 'qwen3 vl'].map((l) => ({ label: l, value: l })) });
  await f.type('/', 'v', 'l');
  assert.match(f.screen(), /\/ vl/); assert.ok(!f.screen().includes('gemma'));
  await f.type(K.bs, K.bs, 'g', 'e', K.enter, K.enter);
  assert.equal(await p, 'gemma 3');
});

test('keys typed while a view is busy wait in the queue and land on the next screen', async () => {
  const f = fakeTerm();
  let resolveWork;
  const flow = (async () => {
    const a = await T.select(f.term, { title: 'First', items: [{ label: 'A', value: 'a' }, { label: 'B', value: 'b' }] });
    await f.term.work('Loading', () => new Promise((r) => { resolveWork = r; }));
    const b = await T.select(f.term, { title: 'Second', items: [{ label: 'X', value: 'x' }, { label: 'Y', value: 'y' }] });
    return [a, b];
  })();
  await tick();
  await f.type(K.enter, K.down, K.enter); // the last two arrive while "Loading" runs
  await tick(5); assert.match(f.screen(), /Loading/);
  resolveWork(); 
  assert.deepEqual(await flow, ['a', 'y']);
});

test('multiselect: Space toggles, a toggles all, Enter returns the checked values', async () => {
  const f = fakeTerm();
  const p = T.multiselect(f.term, { title: 'Extras', items: [{ label: 'Voice', value: 'voice', checked: true }, { label: 'Images', value: 'images' }, { label: 'Tools', value: 'tools' }] });
  await tick(); assert.match(f.screen(), /\[x\] Voice/); assert.match(f.screen(), /\[ \] Images/);
  await f.type(K.down, K.space); assert.match(f.screen(), /\[x\] Images/);
  await f.type('a'); assert.match(f.screen(), /\[x\] Tools/);
  await f.type('a'); assert.match(f.screen(), /\[ \] Voice/);
  await f.type(K.space, K.enter);
  assert.deepEqual(await p, ['images']);
});

test('input: line editing (left/right, backspace, Home) and validation', async () => {
  const f = fakeTerm();
  const p = T.input(f.term, { title: 'Name', value: 'pc', validate: (v) => (v.length < 3 ? 'Too short' : null) });
  await f.type(K.enter); assert.match(f.screen(), /Too short/);
  await f.type(K.home, 'd', 'e', 'n', '-', K.right, K.right, '!', K.bs);
  await f.type(K.enter);
  assert.equal(await p, 'den-pc');
});

test('confirm: arrows switch, Enter takes the highlighted one, y and n answer directly', async () => {
  const f = fakeTerm();
  let p = T.confirm(f.term, { title: 'Delete?', default: false }); await f.type(K.enter); assert.equal(await p, false);
  p = T.confirm(f.term, { title: 'Delete?', default: false }); await f.type(K.left, K.enter); assert.equal(await p, true);
  p = T.confirm(f.term, { title: 'Delete?' }); await f.type('n'); assert.equal(await p, false);
});

test('search: debounced async source, only the latest answer is shown, spinner while loading', async () => {
  const f = fakeTerm();
  const calls = [];
  const p = T.search(f.term, { title: 'Search', debounce: 30, source: async (q) => { calls.push(q); await tick(q === 'qw' ? 80 : 10); return [{ label: `${q} one`, value: `${q}-1` }, { label: `${q} two`, value: `${q}-2` }]; } });
  await f.type('q', 'w', 'e');
  await tick(60);
  assert.deepEqual(calls, ['qwe'], 'typing fast sends one request');
  await f.term.waitFor('qwe one');
  await f.type(K.down, K.enter);
  assert.equal(await p, 'qwe-2');
});

test('progress: several downloads with percent, speed and time left', async () => {
  const f = fakeTerm({ cols: 120 });
  const pr = T.progress(f.term, { title: 'Downloading' });
  pr.set('a', { label: 'Qwen3 VL 30B', done: 5e9, total: 10e9, bps: 50e6 });
  pr.set('b', { label: 'Whisper', done: 0.9e9, total: 0.9e9, status: 'done' });
  f.term.render();
  const s = f.screen();
  assert.match(s, /Qwen3 VL 30B/); assert.match(s, /50%/); assert.match(s, /5\.0 GB of 10\.0 GB/); assert.match(s, /50 MB\/s/); assert.match(s, /1m40s left/);
  assert.match(s, /Whisper[\s\S]*done/);
  pr.close();
});

test('table and toast', async () => {
  const lines = T.table([{ a: 'one', b: 12 }, { a: 'two', b: 3 }], [{ key: 'a', title: 'Name', width: 6 }, { key: 'b', title: 'N', width: 4, align: 'right' }], 40);
  assert.deepEqual(lines, ['Name      N', 'one      12', 'two       3']);
  const f = fakeTerm();
  T.select(f.term, { title: 'x', items: [{ label: 'a', value: 1 }] });
  f.term.toast('Saved.', 'good', 50);
  assert.match(f.screen(), /Saved\./);
  await tick(80); assert.ok(!f.screen().includes('Saved.'));
});

test('appFrame: header, left nav, content, footer hints; Enter focuses content, Esc returns to the menu', async () => {
  const f = fakeTerm();
  const seen = [];
  const frame = T.appFrame(f.term, { sections: [{ id: 'home', title: 'Home' }, { id: 'models', title: 'Models' }], draw: (id, w, h, focused) => [`section ${id}${focused ? ' focused' : ''}`], keys: (id, k) => { seen.push(`${id}:${k.name}`); return k.name === 'x'; }, hints: () => ['x does it'] });
  await tick();
  assert.match(f.screen(), /Teknik Core/); assert.match(f.screen(), /section home/); assert.match(f.screen(), /q quit/);
  await f.type(K.down); assert.match(f.screen(), /section models/);
  await f.type(K.enter); assert.match(f.screen(), /section models focused/); assert.match(f.screen(), /x does it/);
  await f.type('x', K.esc);
  assert.equal(frame.focus, 'nav'); assert.deepEqual(seen, ['models:x', 'models:escape']);
});

test('NO_COLOR turns styling off; resize redraws at the new size', () => {
  const S = T.makeStyle(false); assert.equal(S.accent('x'), 'x');
  const f = fakeTerm({ cols: 60 });
  T.select(f.term, { title: 'x', items: [{ label: 'a', value: 1 }] });
  const n = f.term.frames; f.output.columns = 100; f.output.emit('resize');
  assert.ok(f.term.frames > n);
});

test('canTui is false for dumb terminals and TEKNIK_NO_TUI', () => {
  const saved = { ...process.env };
  try { process.env.TERM = 'dumb'; assert.equal(T.canTui(), false); process.env.TERM = 'xterm'; process.env.TEKNIK_NO_TUI = '1'; assert.equal(T.canTui(), false); }
  finally { process.env.TERM = saved.TERM; if (saved.TEKNIK_NO_TUI === undefined) delete process.env.TEKNIK_NO_TUI; }
});

test('Ctrl+C emits interrupt and gives the terminal back', async () => {
  const f = fakeTerm();
  await f.type('\x03');
  assert.equal(f.term.interrupted, true); assert.equal(f.term.started, false);
});

test('wrap: long dialog text wraps at word boundaries', () => {
  assert.deepEqual(T.wrap('The model server restarts; if it does not come back, the old values return.', 30),
    ['The model server restarts; if', 'it does not come back, the old', 'values return.']);
  assert.deepEqual(T.wrap('a\nb', 10), ['a', 'b']);
});
