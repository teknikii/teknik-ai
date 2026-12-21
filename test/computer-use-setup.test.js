'use strict';
// Turning desktop control on at the computer with nothing to type (node/engine/computer-use-setup.js, contracts
// section 44): the exact pkexec argv per package manager, cancel and "no pkexec" fall back to a command to copy,
// Wayland is explained and nothing is installed, macOS opens the right panes and re-checks, Windows is just on, and
// nothing from Teknik Core (or anything but code on this computer) can turn it on.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { WebSocketServer } = require('ws');
const setup = require('../node/engine/computer-use-setup');

// A fake PATH: `have` lists programs present; `after` adds more once the fake runner "installed" them.
function fakeWhich(have) { return (bin) => (have.has(bin) ? `/usr/bin/${bin}` : null); }
const OS = {
  apt: 'NAME="Ubuntu"\nID=ubuntu\nID_LIKE=debian\n',
  dnf: 'NAME="Fedora Linux"\nID=fedora\n',
  pacman: 'NAME="Arch Linux"\nID=arch\n',
  zypper: 'NAME="openSUSE Tumbleweed"\nID="opensuse-tumbleweed"\nID_LIKE="opensuse suse"\n',
  mint: 'NAME="Linux Mint"\nID=linuxmint\nID_LIKE="ubuntu debian"\n',
};
const X11 = { DISPLAY: ':0', XDG_SESSION_TYPE: 'x11', PATH: '/usr/bin' };

function linuxSetup({ osRelease = OS.apt, have = ['pkexec', 'apt-get'], env = X11, runResult = { code: 0 }, installs = ['xdotool', 'import', 'xinput'] } = {}) {
  const present = new Set(have);
  const calls = [];
  let on = false;
  const s = setup.createComputerUseSetup({
    platform: 'linux', env, which: fakeWhich(present), readOsRelease: () => osRelease,
    run: async (argv, o) => { calls.push(argv); assert.ok(Array.isArray(argv), 'argv list, never a shell string'); if (runResult.code === 0) for (const b of installs) present.add(b); return { stdout: '', stderr: '', ...runResult }; },
    getOn: () => on, setOn: (v) => { on = v; },
  });
  return { s, calls, present };
}
const settle = () => new Promise((r) => setTimeout(r, 20));

test('the pkexec command per distro is a fixed list: apt-get, dnf, pacman, zypper', () => {
  const all = ['xdotool', 'imagemagick', 'xinput'];
  assert.deepEqual(setup.installPlan('apt', all, { pkexec: '/usr/bin/pkexec', binPath: '/usr/bin/apt-get' }).argv, ['/usr/bin/pkexec', '/usr/bin/apt-get', 'install', '-y', 'xdotool', 'imagemagick', 'xinput']);
  assert.deepEqual(setup.installPlan('dnf', all, { pkexec: '/usr/bin/pkexec', binPath: '/usr/bin/dnf' }).argv, ['/usr/bin/pkexec', '/usr/bin/dnf', 'install', '-y', 'xdotool', 'ImageMagick', 'xinput']);
  assert.deepEqual(setup.installPlan('pacman', all, { pkexec: '/usr/bin/pkexec', binPath: '/usr/bin/pacman' }).argv, ['/usr/bin/pkexec', '/usr/bin/pacman', '-S', '--needed', '--noconfirm', 'xdotool', 'imagemagick', 'xorg-xinput']);
  assert.deepEqual(setup.installPlan('zypper', all, { pkexec: '/usr/bin/pkexec', binPath: '/usr/bin/zypper' }).argv, ['/usr/bin/pkexec', '/usr/bin/zypper', '--non-interactive', 'install', 'xdotool', 'ImageMagick', 'xinput']);
  // Only what is missing, in a fixed order; the command to copy says sudo.
  const p = setup.installPlan('apt', ['xinput', 'xdotool']);
  assert.deepEqual(p.packages, ['xdotool', 'xinput']);
  assert.equal(p.command, 'sudo apt-get install -y xdotool xinput');
  assert.equal(setup.installPlan('apt', []), null);
  assert.equal(setup.installPlan('brew', ['xdotool']), null);
});

test('the package manager comes from /etc/os-release, then from what is installed', () => {
  const w = (...b) => fakeWhich(new Set(b));
  assert.equal(setup.detectManager(OS.apt, w('apt-get')), 'apt');
  assert.equal(setup.detectManager(OS.mint, w('apt-get')), 'apt');
  assert.equal(setup.detectManager(OS.dnf, w('dnf')), 'dnf');
  assert.equal(setup.detectManager(OS.pacman, w('pacman')), 'pacman');
  assert.equal(setup.detectManager(OS.zypper, w('zypper')), 'zypper');
  assert.equal(setup.detectManager('', w('zypper')), 'zypper', 'no os-release: the one that is installed');
  assert.equal(setup.detectManager(OS.apt, w()), null);
});

test('Linux: turning on installs the missing tools through pkexec, shows Installing, then Ready', async () => {
  for (const [pm, bin, pkgs] of [['apt', 'apt-get', ['xdotool', 'imagemagick', 'xinput']], ['dnf', 'dnf', ['xdotool', 'ImageMagick', 'xinput']], ['pacman', 'pacman', ['xdotool', 'imagemagick', 'xorg-xinput']], ['zypper', 'zypper', ['xdotool', 'ImageMagick', 'xinput']]]) {
    let release; const ran = new Promise((r) => { release = r; });
    const present = new Set(['pkexec', bin]); const calls = []; let on = false;
    const s = setup.createComputerUseSetup({ platform: 'linux', env: X11, which: fakeWhich(present), readOsRelease: () => OS[pm], getOn: () => on, setOn: (v) => { on = v; },
      run: async (argv) => { calls.push(argv); await ran; for (const b of ['xdotool', 'import', 'xinput']) present.add(b); return { code: 0, stdout: '', stderr: '' }; } });
    assert.equal(s.status().state, 'off');
    const st = await s.turnOn();
    assert.equal(st.on, true);
    assert.equal(st.state, 'installing', pm);
    assert.match(st.message, /Installing xdotool, ImageMagick and xinput\. Linux may ask for your password\./);
    release(); await settle();
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], '/usr/bin/pkexec');
    assert.equal(calls[0][1], `/usr/bin/${bin}`);
    assert.deepEqual(calls[0].slice(-pkgs.length), pkgs, pm);
    assert.equal(s.status().state, 'ready', pm);
  }
});

test('Linux: a cancelled password prompt (pkexec 126) shows the exact command; Install tries again', async () => {
  const { s, calls } = linuxSetup({ runResult: { code: 126 } });
  await s.turnOn(); await settle();
  const st = s.status();
  assert.equal(st.state, 'needs_permission');
  assert.equal(st.action, 'install');
  assert.match(st.message, /^The install was cancelled\./);
  assert.equal(st.command, 'sudo apt-get install -y xdotool imagemagick xinput');
  assert.equal(calls.length, 1);
  // 127 (no agent / wrong password) counts as cancelled too.
  const b = linuxSetup({ runResult: { code: 127 } });
  await b.s.turnOn(); await settle();
  assert.match(b.s.status().message, /cancelled/);
  // A real failure says what went wrong in plain words.
  const c = linuxSetup({ runResult: { code: 100, stderr: 'E: Could not get lock /var/lib/dpkg/lock-frontend' } });
  await c.s.turnOn(); await settle();
  assert.match(c.s.status().message, /another program is installing updates right now/);
});

test('Linux: no pkexec: nothing runs, the command to copy is shown', async () => {
  const { s, calls } = linuxSetup({ have: ['apt-get'] });
  await s.turnOn(); await settle();
  const st = s.status();
  assert.equal(calls.length, 0);
  assert.equal(st.state, 'needs_permission');
  assert.match(st.message, /no password prompt for apps \(pkexec\)/);
  assert.equal(st.command, 'sudo apt-get install -y xdotool imagemagick xinput');
});

test('Linux: Wayland and no desktop are explained; nothing is installed', async () => {
  const w = linuxSetup({ env: { WAYLAND_DISPLAY: 'wayland-0', XDG_SESSION_TYPE: 'wayland', DISPLAY: ':0', PATH: '/usr/bin' } });
  const st = await w.s.turnOn(); await settle();
  assert.equal(w.calls.length, 0);
  assert.equal(st.state, 'unsupported');
  assert.equal(st.reason, 'wayland');
  assert.match(st.message, /needs an X11 session \(Xorg\)/);
  assert.match(st.message, /"GNOME on Xorg"/);
  assert.equal((await w.s.install()).state, 'unsupported');
  assert.equal(w.calls.length, 0);
  const n = linuxSetup({ env: { PATH: '/usr/bin' } });
  assert.equal((await n.s.turnOn()).reason, 'no_desktop');
  assert.equal(n.calls.length, 0);
});

test('Linux: everything already there: on is ready at once, nothing runs', async () => {
  const { s, calls } = linuxSetup({ have: ['pkexec', 'apt-get', 'xdotool', 'import', 'xinput'] });
  assert.equal((await s.turnOn()).state, 'ready');
  assert.equal(calls.length, 0);
  assert.equal(s.turnOff().state, 'off');
});

test('macOS: turning on opens the first missing pane; Check again sees the permission', async () => {
  let perms = { ax: false, screen: false }; const ran = []; const asked = []; let on = false;
  const computer = { status: () => ({ hotkey: 'Control+Option+Shift+Esc' }), macPerms: () => perms, recheck: async () => {} };
  const s = setup.createComputerUseSetup({ platform: 'darwin', env: {}, computer, getOn: () => on, setOn: (v) => { on = v; },
    run: async (argv) => { ran.push(argv); return { code: 0 }; }, macRequest: (ids) => { asked.push(ids); } });
  const st = await s.turnOn();
  assert.equal(st.state, 'needs_permission');
  assert.equal(st.action, 'open_settings');
  assert.deepEqual(st.panes.map((p) => p.id), ['accessibility', 'screen']);
  assert.match(st.message, /switch on Teknik under Accessibility and Screen Recording/);
  assert.deepEqual(asked, [['accessibility', 'screen']]);
  assert.deepEqual(ran, [['/usr/bin/open', 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility']]);
  await s.openPane('screen');
  assert.deepEqual(ran[1], ['/usr/bin/open', 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture']);
  await assert.rejects(s.openPane('../../evil'), /no such settings pane/);
  perms = { ax: true, screen: false };
  assert.deepEqual((await s.recheck()).panes.map((p) => p.id), ['screen']);
  perms = { ax: true, screen: true };
  const ok = await s.recheck();
  assert.equal(ok.state, 'ready');
  assert.equal(ok.hotkey, 'Control+Option+Shift+Esc');
});

test('Windows: nothing to install, just the switch', async () => {
  let on = false; const ran = [];
  const s = setup.createComputerUseSetup({ platform: 'win32', env: {}, computer: { status: () => ({ problem: null, hotkey: 'Ctrl+Alt+Shift+Esc' }) }, getOn: () => on, setOn: (v) => { on = v; }, run: async (a) => { ran.push(a); return { code: 0 }; } });
  assert.equal((await s.turnOn()).state, 'ready');
  assert.equal(ran.length, 0);
  assert.equal(s.turnOff().on, false);
});

test('the engine: only code on this computer turns it on; Core can only turn it off', async () => {
  const wss = new WebSocketServer({ port: 0 });
  const port = wss.address().port;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cu-setup-'));
  const fake = { method: 'fake', problem: () => null, async screenSize() { return { width: 10, height: 10 }; }, async screenshot() { return { mime: 'image/jpeg', buf: Buffer.alloc(0) }; } };
  const switches = [];
  const savedHome = process.env.TEKNIK_HOME; process.env.TEKNIK_HOME = path.join(tmp, 'home'); // never the real one
  const conn = new Promise((resolve) => wss.once('connection', resolve));
  const { startNode } = require('../node/teknik-engine.js');
  // No cfgFile: the desktop app's engine, its switches in the app's settings (onSwitch).
  const node = startNode({ core: `http://127.0.0.1:${port}`, token: 'tn_x', backend: 'http://127.0.0.1:9', name: 'pc', workspace: path.join(tmp, 'ws'), tools: true, sandbox: 'none', mcp: false, admin: false, browser: false },
    { computerUse: { backend: fake, platform: 'win32' }, computerUseSetup: { platform: 'win32' }, onSwitch: (k, v) => switches.push([k, v]) });
  const sock = await conn;
  const frames = [];
  sock.on('message', (raw) => frames.push(JSON.parse(raw)));
  const waitFrame = async (pred, ms = 5000) => { const end = Date.now() + ms; for (;;) { const f = frames.find(pred); if (f) return f; if (Date.now() > end) throw new Error('no frame'); await new Promise((r) => setTimeout(r, 20)); } };
  try {
    const hello = await waitFrame((f) => f.t === 'hello');
    assert.equal(hello.capabilities.computer_use.on, false);
    // Everything Core could try: no op turns it on.
    for (const [i, op] of ['computer_use_on', 'computer_use', 'turn_on', 'computer_use_setup'].entries()) sock.send(JSON.stringify({ t: 'browser_admin', id: `x${i}`, op, args: { on: true } }));
    sock.send(JSON.stringify({ t: 'engine_admin', id: 'e1', op: 'settings.set', args: { name: 'computer-use', value: 'on' } }));
    await waitFrame((f) => f.t === 'engine_admin_result' && f.id === 'e1');
    for (let i = 0; i < 4; i++) await waitFrame((f) => f.t === 'browser_admin_result' && f.id === `x${i}`);
    assert.equal(node.computerUse.status().on, false, 'still off after every frame from Core');
    assert.deepEqual(switches.filter(([k, v]) => k === 'computerUse' && v === true), []);

    // At the computer (the This computer page): on, saved in the app's settings, and Core hears it.
    frames.length = 0;
    const st = await node.computerUse.turnOn();
    assert.equal(st.state, 'ready');
    assert.deepEqual(switches.at(-1), ['computerUse', true]);
    const h2 = await waitFrame((f) => f.t === 'hello' && f.capabilities.computer_use.on === true);
    assert.ok(h2.capabilities.tools.includes('computer_click'));

    // Core turns it off; the app's settings follow.
    sock.send(JSON.stringify({ t: 'browser_admin', id: 'off', op: 'computer_use_off' }));
    assert.equal((await waitFrame((f) => f.t === 'browser_admin_result' && f.id === 'off')).ok, true);
    assert.equal(node.computerUse.status().on, false);
    assert.deepEqual(switches.at(-1), ['computerUse', false]);
  } finally {
    node.stop(); wss.close();
    if (savedHome === undefined) delete process.env.TEKNIK_HOME; else process.env.TEKNIK_HOME = savedHome;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('the control API: /computer-use needs the per-run token and maps on, off and actions', async () => {
  const { createControl } = require('../packages/core-runtime/control.js');
  const calls = [];
  const app = Object.assign(new EventEmitter(), { engine: Object.assign(new EventEmitter(), { log() {} }), computerUse: async (op, b) => { calls.push([op, b.pane || b.recheck || null]); return { op }; } });
  const c = createControl(app);
  const port = await c.listen(0);
  const call = (method, p, body, token = c.token) => fetch(`http://127.0.0.1:${port}${p}`, { method, headers: { 'content-type': 'application/json', ...(token ? { 'x-teknik-control': token } : {}) }, body: body ? JSON.stringify(body) : undefined });
  try {
    assert.equal((await call('POST', '/computer-use', { on: true }, null)).status, 401);
    assert.equal((await call('POST', '/computer-use', { on: true }, 'x'.repeat(c.token.length))).status, 401);
    assert.deepEqual(calls, []);
    assert.equal((await (await call('POST', '/computer-use', { on: true })).json()).op, 'on');
    assert.equal((await (await call('POST', '/computer-use', { on: false })).json()).op, 'off');
    await call('POST', '/computer-use', { action: 'install' });
    await call('POST', '/computer-use', { action: 'pane', pane: 'screen' });
    await call('GET', '/computer-use?recheck=1');
    assert.deepEqual(calls, [['on', null], ['off', null], ['install', null], ['pane', 'screen'], ['status', true]]);
  } finally { c.server.close(); }
});

test('the runtime: desktop control needs a running engine; unknown actions are refused', async () => {
  const { App } = require('../packages/core-runtime/main.js');
  const fakeCu = { status: () => ({ s: 1 }), recheck: async () => ({ r: 1 }), turnOn: async () => ({ on: true }), turnOff: () => ({ on: false }), install: async () => ({ i: 1 }), openPane: async (p) => ({ p }) };
  const self = { node: null, computerUseApi: App.prototype.computerUseApi };
  await assert.rejects(App.prototype.computerUse.call(self, 'on'), /not running on this computer yet/);
  self.node = { computerUse: fakeCu };
  assert.deepEqual(await App.prototype.computerUse.call(self, 'on'), { on: true });
  assert.deepEqual(await App.prototype.computerUse.call(self, 'status', { recheck: true }), { r: 1 });
  assert.deepEqual(await App.prototype.computerUse.call(self, 'pane', { pane: 'screen' }), { p: 'screen' });
  await assert.rejects(App.prototype.computerUse.call(self, 'status-all'), /unknown action/);
});
