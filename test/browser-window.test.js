'use strict';
// The AI's own browser shows as a real window on the computer the owner sits at (the one Teknik Core runs on, like the
// desktop app's own Core) and stays hidden elsewhere (a server, another computer, no display). The engine.json /
// settings.json switch overrides it: on, off, or auto (the default). A computer with only the headless shell says it
// can only run hidden and offers a Chromium with a window (pinned checksum). node/engine/browser.js with a fake
// playwright, so it runs anywhere.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createBrowser, FULL, SHELL } = require('../node/engine/browser');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-browser-window-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

// A fake playwright: records how each browser was launched.
function fakePlaywright(launches) {
  const page = { isClosed: () => false, url: () => 'about:blank', title: async () => '', on() {}, bringToFront: async () => {} };
  return { chromium: { async launchPersistentContext(profile, o) {
    launches.push(o);
    return { pages: () => [page], newPage: async () => page, on() {}, setDefaultTimeout() {}, setDefaultNavigationTimeout() {}, close: async () => {} };
  } } };
}
// A stand-in executable for "a browser that can show a window" (TEKNIK_BROWSER_PATH-free: a fake system Chromium
// is not possible to plant in /usr/bin, so the downloaded full Chromium path is used).
function plantFull(home) {
  const f = path.join(home, 'browser', `chromium-${FULL.version}`, FULL.builds['linux-x64'].exe);
  fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, '#!/bin/sh\n', { mode: 0o755 });
  return f;
}
function plantShell(home) {
  const f = path.join(home, 'browser', `chrome-headless-shell-${SHELL.version}`, 'chrome-headless-shell-linux64', SHELL.builds['linux-x64'].exe);
  fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, '#!/bin/sh\n', { mode: 0o755 });
  return f;
}
let n = 0;
function make({ local, showWindow = null, display = true, shell = false, full = true }) {
  const home = path.join(tmp, `h${n++}`); const ws = path.join(home, 'ws'); fs.mkdirSync(ws, { recursive: true });
  if (full) plantFull(home);
  if (shell) plantShell(home);
  const launches = []; const saved = [];
  let sw = showWindow;
  const b = createBrowser({ wsReal: ws, home, platform: 'linux', arch: 'x64',
    env: { PATH: '', ...(display ? { DISPLAY: ':0' } : {}) }, playwright: fakePlaywright(launches), systemBrowsers: [],
    settings: () => ({ showWindow: sw, local }), saveSetting: (k, v) => { saved.push([k, v]); if (k === 'browserWindow') sw = v; } });
  return { b, launches, saved };
}

test('on the computer Teknik Core runs on, the window shows by default', async () => {
  const { b, launches } = make({ local: true });
  const s = b.status();
  assert.equal(s.window, 'auto'); assert.equal(s.local, true);
  assert.equal(s.show_window, true);
  assert.equal(s.window_problem, null);
  const r = await b.run('browser_tabs', { action: 'list' });
  assert.equal(r.ok, true, r.error);
  assert.equal(launches.length, 1);
  assert.equal(launches[0].headless, false, 'a real window');
});

test('on another computer or a server it stays hidden; without a display it never tries a window', async () => {
  let m = make({ local: false });
  assert.equal(m.b.status().show_window, false);
  await m.b.run('browser_tabs', { action: 'list' });
  assert.equal(m.launches[0].headless, true);
  m = make({ local: true, display: false });
  const s = m.b.status();
  assert.equal(s.show_window, false); assert.equal(s.can_show_window, false); assert.equal(s.window_problem, null);
  await m.b.run('browser_tabs', { action: 'list' });
  assert.equal(m.launches[0].headless, true, 'a headless server never opens a window, even when it is Core\'s own computer');
  m = make({ local: false, showWindow: true, display: false });
  await m.b.run('browser_tabs', { action: 'list' });
  assert.equal(m.launches[0].headless, true, 'not even with the switch on');
});

test('the switch overrides: off hides it on Core\'s computer, on shows it on another, auto goes back to the default', async () => {
  let m = make({ local: true, showWindow: false });
  assert.equal(m.b.status().show_window, false);
  assert.equal(m.b.status().window, 'off');
  m = make({ local: false, showWindow: true });
  assert.equal(m.b.status().show_window, true);
  await m.b.run('browser_tabs', { action: 'list' });
  assert.equal(m.launches[0].headless, false);
  // Back to auto: saved as null, and on a remote computer that is hidden again (the running browser restarts).
  const s = await m.b.setShowWindow(null);
  assert.deepEqual(m.saved.pop(), ['browserWindow', null]);
  assert.equal(s.window, 'auto'); assert.equal(s.show_window, false);
  await m.b.run('browser_tabs', { action: 'list' });
  assert.equal(m.launches[1].headless, true);
});

test('only the headless shell here: it runs hidden and offers Chromium with a window; a window prefers a browser that has one', async () => {
  let m = make({ local: true, shell: true, full: false });
  const s = m.b.status();
  assert.equal(s.ready, true);
  assert.equal(s.show_window, false);
  assert.match(s.window_problem, /can only run hidden\. Download Chromium with a window/);
  assert.equal(s.window_download.name, `Chromium ${FULL.version}`);
  assert.equal(s.window_download.size, FULL.builds['linux-x64'].size);
  await m.b.run('browser_tabs', { action: 'list' });
  assert.equal(m.launches[0].headless, true);
  // Both there: the window uses the full Chromium, a hidden browser the small shell.
  m = make({ local: true, shell: true, full: true });
  assert.equal(m.b.status().label, `Chromium ${FULL.version}`);
  assert.equal(m.b.status().show_window, true);
  m = make({ local: false, shell: true, full: true });
  assert.equal(m.b.status().label, `Chromium headless shell ${SHELL.version}`);
  // Nothing here and a window wanted: the download is the full Chromium.
  m = make({ local: true, shell: false, full: false });
  const s2 = m.b.status();
  assert.equal(s2.ready, false);
  assert.match(s2.download.name, new RegExp(`Chromium ${FULL.version.replace(/\./g, '\\.')}`));
  // Every platform has a pinned full build with a sha256.
  for (const [k, v] of Object.entries(FULL.builds)) { assert.match(v.sha256, /^[0-9a-f]{64}$/, k); assert.ok(v.size > 100e6, k); assert.match(v.url, /^https:\/\//, k); }
});
