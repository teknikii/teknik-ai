'use strict';
// The desktop app shows a remote Teknik Core page in its main window and the Code view in `code-*` windows on the
// bundled origin. Tauri checks every IPC call against the calling window's capability and URL, but only checks app
// commands when the app declares an app manifest (build.rs). These checks keep that boundary in place:
// remote pages get no capability, and the Code commands are granted to `code-*` windows only.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const TAURI = path.join(__dirname, '..', 'desktop', 'src-tauri');
const read = (...p) => fs.readFileSync(path.join(TAURI, ...p), 'utf8');
const caps = fs.readdirSync(path.join(TAURI, 'capabilities'))
  .filter((f) => f.endsWith('.json'))
  .map((f) => ({ file: f, ...JSON.parse(read('capabilities', f)) }));
const cap = (id) => caps.find((c) => c.identifier === id);

// Tauri window globs: `*` matches anything.
const globMatch = (glob, label) => new RegExp(`^${glob.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`).test(label);
const kebab = (cmd) => cmd.replace(/_/g, '-');

function registeredCommands() {
  const lib = read('src', 'lib.rs');
  const m = lib.match(/generate_handler!\[([\s\S]*?)\]/);
  assert.ok(m, 'lib.rs has an invoke_handler with generate_handler!');
  return m[1].split(',').map((s) => s.trim()).filter(Boolean).map((p) => p.split('::').pop());
}

function manifestCommands() {
  const build = read('build.rs');
  const m = build.match(/const COMMANDS: &\[&str\] = &\[([\s\S]*?)\];/);
  assert.ok(m, 'build.rs lists COMMANDS');
  return [...m[1].matchAll(/"([a-z0-9_]+)"/g)].map((x) => x[1]);
}

function declaredCommands() {
  const out = [];
  const walk = (d) => {
    for (const f of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, f.name);
      if (f.isDirectory()) walk(p);
      else if (f.name.endsWith('.rs')) {
        const src = fs.readFileSync(p, 'utf8');
        for (const m of src.matchAll(/#\[tauri::command\]\s*pub(?:\([a-z]+\))?\s+(?:async\s+)?fn\s+([a-z0-9_]+)/g)) out.push(m[1]);
        assert.ok(!/#\[tauri::command\]\s*(?:async\s+)?fn/.test(src), `${path.relative(TAURI, p)}: commands must be pub so lib.rs can register them`);
      }
    }
  };
  walk(path.join(TAURI, 'src'));
  return out;
}

test('no capability covers remote URLs, and the config opens no remote IPC', () => {
  for (const c of caps) {
    assert.equal(c.remote, undefined, `${c.file} must not grant anything to remote URLs`);
    assert.ok(Array.isArray(c.windows) && c.windows.length, `${c.file} names its windows`);
    assert.ok(!c.windows.includes('*'), `${c.file} must not cover every window`);
  }
  const conf = JSON.parse(read('tauri.conf.json'));
  assert.equal(conf.app.withGlobalTauri, true, 'the Code view reads window.__TAURI__');
  assert.equal(JSON.stringify(conf).includes('dangerousRemoteDomainIpcAccess'), false);
  assert.equal(conf.app.security.capabilities, undefined, 'every file in capabilities/ is active (none silently dropped)');
});

test('the main window: bundled pages only, and every app command goes through the page gate', () => {
  // One window (WP-U1): the Code view and This computer open in the main window, so their capabilities name it.
  // Capabilities apply to bundled pages only (no `remote`, checked above), and the invoke gate in lib.rs checks each
  // call against the calling page: Code commands on a bundled code/ page, core_here_* on the bundled computer/ page.
  const main = caps.filter((c) => c.windows.some((w) => globMatch(w, 'main')));
  assert.deepEqual(main.map((c) => c.identifier).sort(), ['code', 'computer', 'default']);
  assert.deepEqual(cap('default').permissions, ['core:default']);
  const lib = read('src', 'lib.rs');
  assert.match(lib, /\.invoke_handler\(gate\(tauri::generate_handler!\[/, 'every app command passes the gate');
  assert.match(lib, /fn gate<R: tauri::Runtime>[\s\S]*?native::command_allowed\(invoke\.message\.command\(\), webview\.label\(\), &u\)[\s\S]*?invoke\.resolver\.reject/, 'the gate refuses before the command runs');
  const native = read('src', 'native.rs');
  assert.match(native, /pub fn command_allowed\(cmd: &str, label: &str, url: &tauri::Url\) -> bool \{\s*let page = page_kind\(url\);/);
  assert.match(native, /if cmd\.starts_with\("core_here_"\) \{\s*return label == "main" && page == Page::Computer;/, 'core_here_* only on This computer in the main window');
  assert.match(native, /_ => ours && page == Page::Code,/, 'every other command only on a Code page');
  assert.match(native, /pub fn page_kind\(url: &tauri::Url\) -> Page \{\s*if !is_local\(url\) \{\s*return Page::Other;/, 'a remote page is never a Code or This computer page');
  // A remote page cannot send the main window to a bundled tool page (and so cannot pick a folder): Rust's pass only.
  assert.match(native, /let ok = main_may_navigate\(url, current\.as_ref\(\), pending\.as_deref\(\)\);/);
  assert.match(native, /crate::code::release_owned_by\(w\.app_handle\(\), "main"\)/, 'leaving the Code view ends its terminals and ssh');
  // No second OS window for This computer any more.
  const coreHere = read('src', 'core_here', 'mod.rs');
  assert.doesNotMatch(coreHere, /WebviewWindowBuilder/, 'This computer opens in the main window');
  assert.doesNotMatch(native, /WebviewWindowBuilder::new/, 'the shim opens no windows');
});

test('app commands are under the ACL: build.rs manifest matches the registered commands', () => {
  const build = read('build.rs');
  assert.match(build, /AppManifest::new\(\)\.commands\(COMMANDS\)/, 'without an app manifest Tauri lets any page call app commands');
  const registered = registeredCommands().sort();
  assert.deepEqual(manifestCommands().sort(), registered, 'build.rs COMMANDS and generate_handler! list the same commands');
  assert.deepEqual(declaredCommands().sort(), registered, 'every #[tauri::command] is registered, and only those');
});

const isCoreHere = (c) => c.startsWith('core_here_');

test('Code commands are granted to code-* windows only', () => {
  const code = cap('code');
  assert.ok(code, 'capabilities/code.json exists');
  assert.deepEqual(code.windows.sort(), ['code-*', 'main'], 'the main window (in place of the chat) and Open in new window');
  for (const other of ['main', 'computer', 'connect']) assert.ok(!globMatch('code-*', other), other);
  assert.ok(globMatch('code-1a2b3c4d', 'code-1a2b3c4d') && globMatch('code-*', 'code-1a2b3c4d'));
  assert.deepEqual(code.platforms.sort(), ['linux', 'macOS', 'windows'], 'no Code view on Android or iOS');
  const want = registeredCommands().filter((c) => !isCoreHere(c)).map((c) => `allow-${kebab(c)}`).sort();
  const appPerms = code.permissions.filter((p) => !p.includes(':')).sort();
  assert.deepEqual(appPerms, want, 'code.json grants exactly the registered Code commands, none of core_here_*');
  assert.ok(code.permissions.includes('dialog:allow-open'), 'folder picker');
  for (const c of caps) {
    if (c.identifier === 'code' || c.identifier === 'computer') continue;
    const granted = c.permissions.filter((p) => typeof p === 'string' ? !p.includes(':') : true);
    assert.deepEqual(granted, [], `${c.file} grants app commands outside code.json and computer.json`);
  }
});

test('Teknik Core on this computer: core_here_* commands go to the main window only (This computer page, gated)', () => {
  const comp = cap('computer');
  assert.ok(comp, 'capabilities/computer.json exists');
  assert.deepEqual(comp.windows, ['main'], 'no second window: the page opens in the main window');
  assert.deepEqual(comp.platforms.sort(), ['linux', 'macOS', 'windows'], 'desktop only');
  const coreHere = registeredCommands().filter(isCoreHere).sort();
  assert.ok(coreHere.length >= 9, 'status, enable, disable, info, log, engine, open, autostart get/set');
  const appPerms = comp.permissions.filter((p) => !p.includes(':')).sort();
  assert.deepEqual(appPerms, [...coreHere.map((c) => `allow-${kebab(c)}`), 'allow-check-updates'].sort());
  assert.deepEqual(comp.permissions.filter((p) => p.includes(':')), ['core:default'], 'no plugin permissions (no autostart:*, no dialog)');
  const code = cap('code');
  assert.ok(!code.permissions.some((p) => p.startsWith('allow-core-here')), 'Code windows cannot run Core here');
  assert.ok(!caps.some((c) => c.permissions.some((p) => String(p).startsWith('autostart:'))), 'pages cannot switch the login entry directly');
});

test('Code view: in the main window by default, code-* windows on request, desktop-only module', () => {
  const lib = read('src', 'lib.rs');
  assert.match(lib, /#\[cfg\(desktop\)\]\s*mod code;/, 'the Code module is left out of Android builds');
  const mod = read('src', 'code', 'mod.rs');
  assert.match(mod, /pub const LABEL_PREFIX: &str = "code-";/);
  assert.match(mod, /"http:\/\/localhost\/code\/index\.html"/, 'window URL is code/index.html?folder= (contract with WP-D1)');
  assert.match(mod, /append_pair\("folder", folder\)/);
  assert.match(mod, /\.on_navigation\(/, 'Code windows refuse navigation off the bundled origin');
  assert.match(lib, /#\[cfg\(desktop\)\]\s*mod core_here;/, 'Core here is left out of Android builds');
  const cargo = read('Cargo.toml');
  const desktopDeps = cargo.split("[target.'cfg(not(any(target_os = \"android\", target_os = \"ios\")))'.dependencies]")[1] || '';
  for (const dep of ['portable-pty', 'ignore', 'sha2', 'tauri-plugin-autostart', 'reqwest', 'rustls']) assert.match(desktopDeps.split('[profile')[0], new RegExp(`^${dep} = `, 'm'), `${dep} is a desktop-only dependency`);
});

test('every native call the Code view makes is a registered command', () => {
  const candidates = [
    path.join(__dirname, '..', 'desktop', 'code', 'src', 'adapter-tauri.js'),
    path.join(__dirname, '..', 'editor', 'web', 'src', 'adapter-tauri.js'),
  ];
  const file = candidates.find((f) => fs.existsSync(f));
  assert.ok(file, 'adapter-tauri.js found');
  const src = fs.readFileSync(file, 'utf8');
  const calls = [...src.matchAll(/invoke\('([^']+)'/g)].map((m) => m[1]);
  assert.ok(calls.length > 10);
  const registered = new Set(registeredCommands());
  for (const c of calls) {
    if (c.startsWith('plugin:')) {
      assert.equal(c, 'plugin:dialog|open', `${c}: only the folder picker plugin call is granted`);
      continue;
    }
    assert.ok(registered.has(c), `${c} is called by the Code view but not registered in desktop/src-tauri`);
  }
});

test('remote folders: desktop only, system ssh with BatchMode, no host key override, window-bound', () => {
  const lib = read('src', 'lib.rs');
  assert.match(lib, /#\[cfg\(desktop\)\]\s*mod remote;/, 'remote folders are left out of Android builds');
  const ssh = read('src', 'remote', 'ssh.rs');
  const code = ssh.split('#[cfg(test)]')[0].split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n'); // code, not comments
  assert.match(code, /"BatchMode=yes"/, 'no prompt the app cannot show');
  assert.match(code, /"ServerAliveInterval=15"/);
  assert.match(code, /TEKNIK_SSH_BIN/);
  for (const bad of ['StrictHostKeyChecking', 'UserKnownHostsFile', '"-i"', 'IdentityFile', '.ssh/']) assert.ok(!code.includes(bad), `ssh.rs must not use ${bad}`);
  assert.match(code, /v\.push\("--"\.into\(\)\);\s*v\.push\(t\.dest\.clone\(\)\);/, 'the target always follows --');
  const mod = read('src', 'remote', 'mod.rs');
  assert.match(mod, /fn window_target[\s\S]*?query_pairs\(\)\.find\(\|\(k, _\)\| k == "remote"\)/, 'a window reaches only the host in its own address');
  assert.match(mod, /if own != t \{/, 'remote_connect refuses another target than the window was opened for');
  assert.match(read('src', 'code', 'mod.rs'), /crate::remote::close_owned_by\(app, label\)/, 'closing a Code window ends its ssh');
  // The Code view's remote adapter calls only registered commands, and never the local file commands.
  const src = fs.readFileSync(path.join(__dirname, '..', 'desktop', 'code', 'src', 'adapter-remote.js'), 'utf8');
  const calls = [...src.matchAll(/invoke\('([^']+)'/g)].map((m) => m[1]);
  const registered = new Set(registeredCommands());
  for (const c of calls) assert.ok(registered.has(c), `${c} is called by adapter-remote.js but not registered`);
  for (const local of ['list_dir', 'read_file', 'write_file', 'search', 'git_run', 'lsp_start', 'pty_spawn']) assert.ok(!calls.includes(local), `adapter-remote.js must not call ${local}`);
});
