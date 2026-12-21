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
  // Every generate_handler! list: the desktop one and the phones' one (vault_*, cfg(mobile)).
  const lists = [...lib.matchAll(/generate_handler!\[([\s\S]*?)\]/g)];
  assert.ok(lists.length, 'lib.rs has an invoke_handler with generate_handler!');
  return lists.flatMap((m) => m[1].split(',').map((s) => s.trim()).filter(Boolean).map((p) => p.split('::').pop()));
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
  // One window (WP-U1): the Code view and This computer live in the main window, so their capabilities name it.
  // Capabilities apply to bundled pages only (no `remote`, checked above), and the invoke gate in lib.rs checks each
  // call against the calling page: Code commands on a bundled code/ page, core_here_* on the bundled app (RD2: This
  // computer is a row of its Computers and models, and the first-run sheet lives there too).
  const main = caps.filter((c) => c.windows.some((w) => globMatch(w, 'main')));
  assert.deepEqual(main.map((c) => c.identifier).sort(), ['code', 'computer', 'default', 'notify', 'vault'], 'notify: the download notice from This computer (WP-U2b); vault: phones only');
  assert.deepEqual(cap('default').permissions, ['core:default']);
  const lib = read('src', 'lib.rs');
  assert.match(lib, /\.invoke_handler\(gate\(tauri::generate_handler!\[/, 'every app command passes the gate');
  assert.match(lib, /fn gate<R: tauri::Runtime>[\s\S]*?native::command_allowed\(invoke\.message\.command\(\), webview\.label\(\), &u\)[\s\S]*?invoke\.resolver\.reject/, 'the gate refuses before the command runs');
  const native = read('src', 'native.rs');
  assert.match(native, /pub fn command_allowed\(cmd: &str, label: &str, url: &tauri::Url\) -> bool \{\s*let page = page_kind\(url\);/);
  assert.match(native, /if cmd\.starts_with\("core_here_"\) \{\s*return label == "main" && page == Page::App;/, 'core_here_* only on the bundled app in the main window');
  assert.match(native, /if cmd == "os_notify" \{\s*return label == "main" && page == Page::App;/, 'the download notice likewise');
  // The bundled app is every bundled path except the Code view, Quick ask and the redirect pages.
  assert.match(native, /if path\.starts_with\("\/code\/"\) \{\s*Page::Code\s*\} else if \["\/quick\/", "\/computer\/", "\/shell\/", "\/__native"\]\.iter\(\)\.any\(\|p\| path\.starts_with\(p\)\) \|\| path == "\/connect\.html" \{\s*Page::Other\s*\} else \{\s*Page::App/);
  assert.match(native, /_ => ours && page == Page::Code,/, 'every other command only on a Code page');
  assert.match(native, /pub fn page_kind\(url: &tauri::Url\) -> Page \{\s*if !is_local\(url\) \{\s*return Page::Other;/, 'a remote page is never a Code page or the bundled app');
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
const isOs = (c) => c.startsWith('os_'); // native OS features (src/os, WP-U2b): quick and notify capabilities
const isVault = (c) => c.startsWith('vault_'); // phones only: the phone link key (src/vault.rs, contracts 46.8)

test('Code commands are granted to code-* windows only', () => {
  const code = cap('code');
  assert.ok(code, 'capabilities/code.json exists');
  assert.deepEqual(code.windows.sort(), ['code-*', 'main'], 'the main window (in place of the chat) and Open in new window');
  for (const other of ['main', 'computer', 'connect']) assert.ok(!globMatch('code-*', other), other);
  assert.ok(globMatch('code-1a2b3c4d', 'code-1a2b3c4d') && globMatch('code-*', 'code-1a2b3c4d'));
  assert.deepEqual(code.platforms.sort(), ['linux', 'macOS', 'windows'], 'no Code view on Android or iOS');
  const want = registeredCommands().filter((c) => !isCoreHere(c) && !isOs(c) && !isVault(c)).map((c) => `allow-${kebab(c)}`).sort();
  const appPerms = code.permissions.filter((p) => !p.includes(':')).sort();
  assert.deepEqual(appPerms, want, 'code.json grants exactly the registered Code commands, none of core_here_* or os_*');
  assert.ok(code.permissions.includes('dialog:allow-open'), 'folder picker');
  for (const c of caps) {
    if (['code', 'computer', 'quick', 'notify', 'vault'].includes(c.identifier)) continue;
    const granted = c.permissions.filter((p) => typeof p === 'string' ? !p.includes(':') : true);
    assert.deepEqual(granted, [], `${c.file} grants app commands outside code.json and computer.json`);
  }
});

test('Teknik Core on this computer: core_here_* commands go to the main window only (the bundled app, gated)', () => {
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

test('native OS features: the Quick ask window and the download notice only, desktop only, no plugin access for pages', () => {
  const quick = cap('quick');
  assert.ok(quick, 'capabilities/quick.json exists');
  assert.deepEqual(quick.windows, ['quick'], 'one window, exact label');
  assert.deepEqual(quick.platforms.sort(), ['linux', 'macOS', 'windows']);
  const osCmds = registeredCommands().filter(isOs).sort();
  assert.deepEqual(osCmds, ['os_notify', 'os_quick_continue', 'os_quick_hide', 'os_quick_send']);
  assert.deepEqual(quick.permissions.filter((p) => !p.includes(':')).sort(), ['allow-os-quick-continue', 'allow-os-quick-hide', 'allow-os-quick-send']);
  assert.deepEqual(quick.permissions.filter((p) => p.includes(':')), ['core:default'], 'events for the answer, nothing else');
  const notify = cap('notify');
  assert.deepEqual(notify.windows, ['main'], 'This computer shows in the main window (the bundled app only, no remote)');
  assert.ok(!('remote' in notify), 'never a remote page');
  // The invoke gate: os_notify only from the bundled app (This computer), os_quick_* only from the quick window's own page.
  const native = read('src', 'native.rs');
  assert.match(native, /if cmd\.starts_with\("os_quick_"\) \{\s*return label == "quick" && is_local\(url\) && url\.path\(\)\.starts_with\("\/quick\/"\);/);
  assert.match(native, /if cmd == "os_notify" \{\s*return label == "main" && page == Page::App;/);
  assert.deepEqual(notify.permissions, ['allow-os-notify']);
  assert.deepEqual(notify.platforms.sort(), ['linux', 'macOS', 'windows']);
  for (const c of caps) {
    for (const p of c.permissions) {
      assert.ok(!/^(notification|global-shortcut):/.test(String(p)), `${c.file}: pages never get the notification or global-shortcut plugin (${p})`);
      if (String(p).startsWith('allow-os-')) assert.ok(['quick', 'notify'].includes(c.identifier), `${c.file} grants ${p}`);
    }
  }
  const lib = read('src', 'lib.rs');
  assert.match(lib, /#\[cfg\(desktop\)\]\s*mod os;/, 'native OS features are left out of Android builds');
  const cargo = read('Cargo.toml');
  const desktopDeps = cargo.split("[target.'cfg(not(any(target_os = \"android\", target_os = \"ios\")))'.dependencies]")[1].split('\n[')[0];
  for (const dep of ['tauri-plugin-notification', 'tauri-plugin-global-shortcut']) assert.match(desktopDeps, new RegExp(`^${dep} = `, 'm'), `${dep} is a desktop-only dependency`);
  assert.match(cargo, /\[target\.'cfg\(windows\)'\.dependencies\]\s*\nwindows = /, 'the windows crate is for Windows builds only');
  // The quick window stays on the bundled origin and is a bundled page.
  const quickRs = read('src', 'os', 'quick.rs');
  assert.match(quickRs, /WebviewUrl::App\("quick\/index\.html"\.into\(\)\)/);
  assert.match(quickRs, /\.on_navigation\(\|url\| crate::code::is_local\(url\)\)/);
  const copy = fs.readFileSync(path.join(__dirname, '..', 'desktop', 'scripts', 'copy-app.mjs'), 'utf8');
  assert.match(copy, /cpSync\(join\(desktop, 'quick'\), join\(dist, 'quick'\)/, 'the Quick ask page is bundled');
  // Every command the Quick ask page and the This computer page call is registered and granted to them.
  const quickJs = fs.readFileSync(path.join(__dirname, '..', 'desktop', 'quick', 'quick.js'), 'utf8');
  const calls = [...quickJs.matchAll(/invoke\('([a-z_]+)'/g)].map((m) => m[1]);
  assert.deepEqual([...new Set(calls)].sort(), ['os_quick_continue', 'os_quick_hide', 'os_quick_send']);
  // RD2: This computer is part of the app (app/js/here.js), which sends the download notice.
  const ui = fs.readFileSync(path.join(__dirname, '..', 'app', 'js', 'here.js'), 'utf8');
  assert.match(ui, /invoke\('os_notify'/);
});

test('native OS features: the main window asks only by navigation (__native/os/...)', () => {
  const native = read('src', 'native.rs');
  assert.match(native, /r if r\.starts_with\("os\/"\) => Action::Os\(url\.clone\(\)\)/);
  const os = read('src', 'os', 'mod.rs');
  // Turning on the global shortcut or the file manager entries needs a native yes from the owner.
  const set = os.slice(os.indexOf('fn set(app: &AppHandle, key: SetKey)'), os.indexOf('/// A native yes/no question'));
  assert.match(set, /SetKey::QuickAsk[\s\S]*?confirm\(/);
  assert.match(set, /SetKey::OpenWith[\s\S]*?confirm\(/);
  // The Windows entries are per user (HKCU) only.
  const win = read('src', 'os', 'win.rs');
  assert.ok(!/HKEY_LOCAL_MACHINE|HKEY_CLASSES_ROOT/.test(win), 'no machine-wide registry keys');
});

test('phone link key: vault_* on phones only, bundled pages only, never in a desktop build', () => {
  const vault = cap('vault');
  assert.ok(vault, 'capabilities/vault.json exists');
  assert.deepEqual(vault.windows, ['main']);
  assert.deepEqual(vault.platforms.sort(), ['android', 'iOS'], 'phones only');
  assert.deepEqual(vault.permissions.sort(), ['allow-vault-delete', 'allow-vault-get', 'allow-vault-put']);
  for (const c of caps) if (c.identifier !== 'vault') assert.ok(!c.permissions.some((p) => String(p).startsWith('allow-vault-')), `${c.file} grants vault_*`);
  const lib = read('src', 'lib.rs');
  assert.match(lib, /#\[cfg\(mobile\)\]\s*mod vault;/, 'the vault module is phones only');
  assert.match(lib, /#\[cfg\(target_os = "ios"\)\]\s*\{\s*builder = builder\.invoke_handler\(gate_mobile\(tauri::generate_handler!\[vault::vault_put, vault::vault_get, vault::vault_delete\]\)\);/);
  // Never on Android: webview.url() there can block the UI thread (the v0.10.1 black screen).
  assert.match(lib, /#\[cfg\(target_os = "ios"\)\]\s*fn gate_mobile/, 'the url() gate is iOS only');
  assert.match(lib, /fn gate_mobile[\s\S]*?starts_with\("vault_"\)\s*&& webview\.url\(\)\.map_or\(false, \|u\| native::page_kind\(&u\) != native::Page::Other\)[\s\S]*?invoke\.resolver\.reject/, 'a remote page cannot read the key');
  const rs = read('src', 'vault.rs');
  assert.match(rs, /#\[cfg\(target_os = "ios"\)\]\s*fn get[\s\S]*?get_generic_password\(SERVICE, name\)/);
  assert.match(read('Cargo.toml'), /\[target\.'cfg\(target_os = "ios"\)'\.dependencies\]\s*\nsecurity-framework = /, 'Keychain crate for iOS builds only');
  // Android: the Keystore answers the page through MainActivity.kt, and only for the bundled origin.
  const kt = fs.readFileSync(path.join(__dirname, '..', 'desktop', 'mobile', 'android', 'MainActivity.kt'), 'utf8');
  assert.match(kt, /optJSONObject\("vault"\)\?\.let \{ if \(sourceOrigin\.host == "tauri\.localhost"\) vault\(it\) \}/);
  assert.match(kt, /KeyStore\.getInstance\("AndroidKeyStore"\)/);
  assert.match(kt, /setRandomizedEncryptionRequired\(true\)|KeyProperties\.ENCRYPTION_PADDING_NONE/);
});
