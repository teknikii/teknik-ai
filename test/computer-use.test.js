'use strict';
// Computer use on the engine (node/engine/computer-use.js): key parsing, off by default, the stop rules
// (stop key combination never sent, screen corner, Stop in the chat, the pause after a stop), coordinate
// scaling, and, when Xvfb + xdotool + ImageMagick are on this machine, the real Linux X11 backend.
const test = require('node:test');
const assert = require('node:assert');
const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const cu = require('../node/engine/computer-use');

// A 2x1 white JPEG is enough for jpegSize; the fake says how big its "screen" is.
function fakeJpeg(w, h) {
  // SOI, SOF0 with the size, EOI: what jpegSize reads.
  return Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, h >> 8, h & 255, w >> 8, w & 255, 0x03, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1, 0xff, 0xd9]);
}
function fakeBackend({ width = 2560, height = 1440, shotW = 1280, shotH = 720 } = {}) {
  const calls = [];
  let cursor = { x: 500, y: 500 };
  return {
    calls, setCursor: (c) => { cursor = c; },
    method: 'fake', problem: () => null,
    async screenSize() { return { width, height }; },
    async screenshot() { return { mime: 'image/jpeg', buf: fakeJpeg(shotW, shotH) }; },
    async cursor() { return cursor; },
    async move(x, y) { calls.push(['move', x, y]); cursor = { x, y }; },
    async click(x, y, b) { calls.push(['click', x, y, b]); cursor = { x, y }; },
    async type(t) { calls.push(['type', t]); },
    async key(k) { calls.push(['key', k]); },
    async scroll(x, y, dy) { calls.push(['scroll', x, y, dy]); },
  };
}

test('keys: parsing, X11 names, Windows virtual keys, the stop combination', () => {
  assert.deepEqual(cu.parseKeys('Ctrl+Shift+T'), { mods: ['ctrl', 'shift'], key: 't' });
  assert.deepEqual(cu.parseKeys('command+return'), { mods: ['cmd'], key: 'enter' });
  assert.throws(() => cu.parseKeys(''), /keys is required/);
  assert.throws(() => cu.parseKeys('hyper+a'), /unknown modifier/);
  assert.equal(cu.xKeys('ctrl+alt+delete'), 'ctrl+alt+Delete');
  assert.equal(cu.xKeys('cmd+f5'), 'super+F5');
  assert.equal(cu.xKeys('enter'), 'Return');
  assert.equal(cu.winVk('a'), 0x41);
  assert.equal(cu.winVk('f12'), 0x7b);
  assert.equal(cu.winVk('enter'), 0x0d);
  assert.throws(() => cu.winVk('nosuchkey'), /unknown key/);
  assert.equal(cu.isStopCombo(cu.parseKeys('ctrl+alt+shift+esc')), true);
  assert.equal(cu.isStopCombo(cu.parseKeys('shift+alt+control+escape')), true);
  assert.equal(cu.isStopCombo(cu.parseKeys('ctrl+alt+esc')), false);
});

test('off by default: nothing runs until it is on at the computer', async () => {
  const be = fakeBackend();
  const c = cu.createComputerUse({ isOn: () => undefined, backend: be, platform: 'linux' });
  assert.equal(c.status().on, false);
  assert.equal(c.status().ready, false);
  const r = await c.run('computer_click', { x: 1, y: 1 });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'off');
  assert.match(r.error, /teknik-core settings set computer-use on/);
  assert.equal(be.calls.length, 0);
  // A backend problem (Wayland, missing tools) is reported and blocks actions.
  const bad = cu.createComputerUse({ isOn: () => true, backend: { ...fakeBackend(), problem: () => 'This computer runs a Wayland desktop.' } });
  assert.equal(bad.status().ready, false);
  assert.equal((await bad.run('computer_screenshot', {})).code, 'unavailable');
});

test('Wayland and missing tools are explained', () => {
  const be = (env) => cu.linuxBackend({ PATH: '', ...env }).problem();
  assert.match(be({ XDG_SESSION_TYPE: 'wayland', DISPLAY: ':0' }), /Wayland does not let normal apps move the mouse/);
  assert.match(be({ WAYLAND_DISPLAY: 'wayland-0' }), /Wayland/);
  assert.match(be({}), /DISPLAY is not set/);
  assert.match(be({ DISPLAY: ':0' }), /needs xdotool/);
});

test('Linux: tools installed while Teknik runs count at once (no restart)', () => {
  const dir = fs.mkdtempSync(require('path').join(require('os').tmpdir(), 'cu-path-'));
  try {
    const be = cu.linuxBackend({ PATH: dir, DISPLAY: ':0' });
    assert.match(be.problem(), /needs xdotool/);
    for (const b of ['xdotool', 'import']) { fs.writeFileSync(require('path').join(dir, b), '#!/bin/sh\n'); fs.chmodSync(require('path').join(dir, b), 0o755); }
    assert.equal(be.problem(), null);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('screenshots scale coordinates to the real screen; the AI cannot press the stop key', async () => {
  const be = fakeBackend();
  const logs = [];
  const c = cu.createComputerUse({ isOn: () => true, backend: be, platform: 'linux', log: (l) => logs.push(l) });
  const first = await c.run('computer_click', { x: 10, y: 10 });
  assert.equal(first.ok, false);
  assert.match(first.error, /take a computer_screenshot first/);
  const s = await c.run('computer_screenshot', {});
  assert.equal(s.ok, true);
  assert.equal(s.image.width, 1280);
  assert.equal(s.image.height, 720);
  const r = await c.run('computer_click', { x: 640, y: 360, button: 'right' });
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(be.calls.at(-1), ['click', 1280, 720, 'right']);
  assert.ok(r.preview && r.preview.data, 'a preview follows each action');
  const out = await c.run('computer_click', { x: 2000, y: 10 });
  assert.equal(out.ok, false);
  assert.match(out.error, /inside the screenshot/);
  const k = await c.run('computer_key', { keys: 'ctrl+alt+shift+esc' });
  assert.equal(k.ok, false);
  assert.match(k.error, /stop key/);
  assert.ok(!be.calls.some((x) => x[0] === 'key'), 'the stop key was not sent');
  assert.equal(c.status().active, true, 'the indicator is on while it acts');
  c.close();
  assert.equal(c.status().active, false);
});

test('stops: the screen corner, Stop in the chat, and a pause after a stop', async () => {
  const be = fakeBackend();
  const logs = [];
  const c = cu.createComputerUse({ isOn: () => true, backend: be, platform: 'linux', log: (l) => logs.push(l) });
  await c.run('computer_screenshot', {});
  // The owner pushed the mouse into the top-left corner.
  be.setCursor({ x: 0, y: 1 });
  const r = await c.run('computer_type', { text: 'hello' });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'stopped');
  assert.match(r.error, /corner of the screen/);
  assert.ok(!be.calls.some((x) => x[0] === 'type'));
  // Right after a stop, new actions are refused for a few seconds.
  be.setCursor({ x: 400, y: 400 });
  const again = await c.run('computer_type', { text: 'hello' });
  assert.equal(again.code, 'stopped');
  assert.match(again.error, /just stopped/);
  c.close();

  // Stop in the chat (the abort signal) ends an action that is still running.
  const slow = fakeBackend();
  slow.type = () => new Promise(() => {}); // never finishes
  const c2 = cu.createComputerUse({ isOn: () => true, backend: slow, platform: 'linux', log: (l) => logs.push(l) });
  const ac = new AbortController();
  const p = c2.run('computer_type', { text: 'x' }, { signal: ac.signal });
  setTimeout(() => ac.abort(), 50);
  const res = await p;
  assert.equal(res.ok, false);
  assert.equal(res.code, 'stopped');
  assert.match(res.error, /Stop in the chat/);
  // The stop key on the computer (what watchHotkey calls) stops it too and is logged.
  await c2.run('computer_screenshot', {}).catch(() => {});
  c2.stop('hotkey');
  assert.ok(logs.some((l) => /stopped \(hotkey\)/.test(l)), logs.join('\n'));
  c2.close();
});

const HAVE_X = process.platform === 'linux' && ['Xvfb', 'xdotool', 'import'].every((b) => { try { execFileSync('which', [b], { stdio: 'ignore' }); return true; } catch { return false; } });
test('Linux X11 backend against a real X server (Xvfb)', { skip: HAVE_X ? false : 'needs Xvfb, xdotool and ImageMagick' }, async () => {
  const display = `:${90 + Math.floor(Math.random() * 400)}`;
  const xvfb = spawn('Xvfb', [display, '-screen', '0', '1600x900x24', '-nolisten', 'tcp'], { stdio: 'ignore' });
  try {
    const sock = `/tmp/.X11-unix/X${display.slice(1)}`;
    for (let i = 0; i < 50 && !fs.existsSync(sock); i++) await new Promise((r) => setTimeout(r, 100));
    assert.ok(fs.existsSync(sock), 'Xvfb started');
    const env = { PATH: process.env.PATH, DISPLAY: display, HOME: process.env.HOME };
    const c = cu.createComputerUse({ isOn: () => true, platform: 'linux', env });
    assert.equal(c.status().ready, true, c.status().problem);
    assert.equal(c.status().method, 'xdotool');
    const s = await c.run('computer_screenshot', {});
    assert.equal(s.ok, true, s.error);
    assert.equal(s.image.width, 1280, 'scaled down to 1280 wide');
    assert.equal(s.image.height, 720);
    const m = await c.run('computer_move', { x: 640, y: 360 });
    assert.equal(m.ok, true, m.error);
    const loc = execFileSync('xdotool', ['getmouselocation', '--shell'], { env, encoding: 'utf8' });
    assert.match(loc, /X=800\s+Y=450/, 'the mouse is where the scaled coordinates point');
    const k = await c.run('computer_key', { keys: 'shift+a' });
    assert.equal(k.ok, true, k.error);
    c.close();
  } finally {
    xvfb.kill();
  }
});
