'use strict';
// Teknik Core on this computer (WP-D6b): the desktop app's Rust shell (desktop/src-tauri/src/core_here/runtime.rs)
// runs packages/core-runtime/main.js the way the old Core app shell did (core-app/src-tauri/src/lib.rs). These
// checks run the runtime with the shell's command line and protocol, and keep the Rust side in step with it.
// The runtime's own behaviour stays covered by core-app-runtime.test.js and core-app-status.test.js (already on
// packages/core-runtime).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const RS = (f) => fs.readFileSync(path.join(ROOT, 'desktop/src-tauri/src/core_here', f), 'utf8');
const MAIN = path.join(ROOT, 'packages/core-runtime/main.js');

const started = [];
// A failed check must not leave a runtime behind (it would keep the test process alive).
test.after(() => { for (const c of started) if (c.exitCode === null) c.kill(); });

// The same arguments runtime.rs `command()` passes: main.js --data <dir> --resources <teknik>, cwd <teknik>.
function startRuntime() {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-core-here-'));
  const child = spawn(process.execPath, [MAIN, '--data', data, '--resources', ROOT], {
    cwd: ROOT, env: { ...process.env, TEKNIK_CORE_DATA: data, TEKNIK_ENV_FILE: path.join(data, 'missing.env') }, stdio: ['pipe', 'pipe', 'pipe'],
  });
  const events = []; const waiters = []; let seen = 0;
  let buf = '';
  child.stdout.on('data', (c) => {
    buf += c; let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      let v; try { v = JSON.parse(line); } catch { continue; }
      events.push(v);
      const w = waiters.find((x) => x.ev === v.event);
      if (w) { waiters.splice(waiters.indexOf(w), 1); seen = events.length; w.resolve(v); }
    }
  });
  child.stderr.resume();
  // The next `ev` after the last one returned (events that came in the same chunk are not missed).
  const next = (ev, ms = 30000) => new Promise((resolve, reject) => {
    const i = events.findIndex((e, n) => n >= seen && e.event === ev);
    if (i >= 0) { seen = i + 1; resolve(events[i]); return; }
    const t = setTimeout(() => reject(new Error(`no ${ev} event`)), ms);
    waiters.push({ ev, resolve: (v) => { clearTimeout(t); resolve(v); } });
  });
  const exited = new Promise((resolve) => child.on('exit', (code) => resolve(code)));
  started.push(child);
  return { child, data, events, next, exited, send: (cmd) => child.stdin.write(`${JSON.stringify({ cmd })}\n`) };
}

test('shell protocol: ready with a control address and token, status, open without a mode, quit', async () => {
  const rt = startRuntime();
  const ready = await rt.next('ready');
  assert.match(ready.control, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.ok(ready.token.length >= 16);
  const status = await rt.next('status');
  assert.equal(typeof status.text, 'string');
  const r = await fetch(`${ready.control}/state`, { headers: { 'x-teknik-control': ready.token } });
  assert.equal(r.status, 200, 'the control API answers with the token the shell got');
  rt.send('open');
  const open = await rt.next('open');
  assert.equal(open.url, null, 'no mode yet: the shell opens the This computer window instead');
  rt.send('quit');
  assert.equal(await rt.exited, 0);
  assert.ok(fs.existsSync(path.join(rt.data, 'settings.json')), 'the runtime used the data folder it was given');
  fs.rmSync(rt.data, { recursive: true, force: true });
});

test('closing stdin stops the runtime (it never outlives the app)', async () => {
  const rt = startRuntime();
  await rt.next('ready');
  rt.child.stdin.end();
  assert.equal(await rt.exited, 0);
  fs.rmSync(rt.data, { recursive: true, force: true });
});

test('runtime.rs speaks the same protocol as main.js', () => {
  const rs = RS('runtime.rs');
  const main = fs.readFileSync(MAIN, 'utf8');
  for (const ev of ['ready', 'status', 'fatal', 'open']) {
    assert.match(rs, new RegExp(`Some\\("${ev}"\\) =>`), `runtime.rs handles the ${ev} event`);
    assert.match(main, new RegExp(`event: '${ev}'`), `main.js emits ${ev}`);
  }
  const sent = rs.match(/\["start", "stop", "restart", "open", "quit"\]\.contains\(&cmd\)/);
  assert.ok(sent, 'runtime.rs sends only the commands main.js knows');
  for (const cmd of ['start', 'stop', 'restart', 'open', 'quit']) assert.match(main, new RegExp(`m\\.cmd === '${cmd}'`));
  assert.match(rs, /Command::new\(pack_dir\.join\(pack::node_path\(target\)\)\)/, 'the pack\'s own Node, std::process::Command');
  assert.match(rs, /\.arg\("--data"\)[\s\S]{0,40}\.arg\("--resources"\)/);
  assert.match(RS('pack.rs'), /RUNTIME_MAIN: &str = "teknik\/packages\/core-runtime\/main\.js"/);
  assert.doesNotMatch(fs.readFileSync(path.join(ROOT, 'desktop/src-tauri/Cargo.toml'), 'utf8'), /tauri-plugin-shell/, 'no shell plugin');
});

test('download: Range resume, size cap, manifest next to the feed, no hosted default', () => {
  const rs = RS('runtime.rs');
  assert.match(rs, /header\(RANGE, format!\("bytes=\{from\}-"\)\)/);
  assert.match(rs, /if done > size \{/, 'aborts past the listed size');
  assert.match(rs, /crate::prefs::feed_url\(app\)\.or_else\(\|\| configured_feed\(app\)\)/, 'the user\'s feed override first, then the app\'s own feed');
  assert.match(rs, /pack::verify_manifest\(/);
  assert.doesNotMatch(rs, /teknik\.sh|github\.com/, 'no address of ours in the code');
  assert.match(rs, /take\(2\)/, 'the two newest packs are kept');
});

test('nothing turns on by itself; autostart only on the owner\'s say-so; turning off asks about data', () => {
  const mod = RS('mod.rs');
  assert.match(mod, /on: v\.get\("on"\)\.and_then\(\|x\| x\.as_bool\(\)\)\.unwrap_or\(false\)/, 'missing setting: off');
  assert.doesNotMatch(mod, /\.on = true/, 'nothing sets it on directly');
  const enables = [...mod.matchAll(/set_on\([^)]*, true\)/g)];
  assert.equal(enables.length, 1, 'one place turns it on');
  const enableFn = mod.slice(mod.indexOf('pub fn core_here_enable'), mod.indexOf('pub enum DataChoice'));
  assert.match(enableFn, /set_on\(&app, &mut s, true\)\?;/, 'and it is the enable command');
  assert.match(mod, /\.manage\(crate::native::CoreHereOn::default\(\)\)/, 'the shim flag is managed before the main window reads it');
  assert.match(mod, /fn sync_flag[\s\S]{0,200}CoreHereOn>\(\)\.0\.store\(on/, 'and follows the setting');
  assert.doesNotMatch(enableFn, /autostart::set/, 'turning on leaves the login entry alone');
  const all = ['mod.rs', 'runtime.rs', 'tray.rs', 'autostart.rs'].map(RS).join('\n');
  const autostartOn = [...all.matchAll(/autostart::set\(&app, (true|false|enabled)\)/g)].map((m) => m[1]);
  assert.deepEqual(autostartOn.sort(), ['enabled', 'false'], 'set(true) never appears; only the switch command passes the owner\'s choice');
  assert.match(mod, /if enabled && !is_on\(&app\)/, 'the login entry needs Core here on');
  const disable = mod.slice(mod.indexOf('pub async fn core_here_disable'), mod.indexOf('pub fn core_here_info'));
  assert.match(disable, /ask_data\(&app\)\.await/);
  assert.match(disable, /DataChoice::Cancel/);
  assert.match(disable, /autostart::set\(&app, false\)/);
  assert.match(disable, /safe_to_delete\(/);
  assert.match(mod, /YesNoCancelCustom\(KEEP\.into\(\), DELETE\.into\(\), CANCEL\.into\(\)\)/, 'keep is the first (default) answer');
  assert.match(RS('autostart.rs'), /Some\(vec!\[ARG\]\)/);
  assert.match(RS('autostart.rs'), /pub const ARG: &str = "--minimized";/);
});

test('lib.rs keeps a minimal hook: register, commands, setup', () => {
  const lib = fs.readFileSync(path.join(ROOT, 'desktop/src-tauri/src/lib.rs'), 'utf8');
  assert.match(lib, /builder = core_here::register\(builder\);/);
  assert.match(lib, /core_here::setup\(app\.handle\(\)\);/);
  assert.equal((lib.match(/core_here::/g) || []).length, 11, 'register, nine commands, setup');
  const cargo = fs.readFileSync(path.join(ROOT, 'desktop/src-tauri/Cargo.toml'), 'utf8');
  assert.match(cargo, /^tauri = \{ version = "[^"]+", features = \[[^\]]*"tray-icon"[^\]]*\] \}/m);
});
