'use strict';
// RD1, the one-app shell (docs/plans/redesign.md, docs/contracts.md section 39):
// 1. One look: tokens.css on every bundled page, no off-brand accent left in the app's or the desktop pages' CSS.
// 2. The app menu (lib.rs): eight menus, no Reload or Change server, every page command it names exists in the app's
//    command registry, and it is the menu bar on macOS only.
// 3. The shim (node:vm): window actions only navigate and only for known actions; the OS theme only writes checked
//    values; a command from the menu goes to the page as an event, with a few navigations as the fallback.
// 4. No new IPC: the frame, menu and theme add no app command and no capability.
// 5. The app in Chromium: Search everything (Ctrl+K) runs commands from the registry; the app menu's command reaches
//    the same registry; the title bar's window controls navigate.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), 'utf8');
const SHIM = read('desktop', 'shim', 'teknik-native.js');
const PLACEHOLDER = '/*TEKNIK_NATIVE_INIT*/null';
const PW = process.env.PLAYWRIGHT_CORE || '/tmp/claude-1001/-srv/3a895e85-f957-5a6e-a91d-0afd13916c91/scratchpad/appvendor/node_modules/playwright-core';
const CHROME = process.env.CHROMIUM || '/usr/bin/chromium';
const have = fs.existsSync(PW) && fs.existsSync(CHROME);

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === 'dist' || e.name === 'dev' || e.name === 'target' || e.name.startsWith('.')) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out); else out.push(p);
  }
  return out;
}

test('one look: tokens on every bundled page, no old accent colours', () => {
  const files = [...walk(path.join(ROOT, 'app')), ...walk(path.join(ROOT, 'desktop'))].filter((f) => /\.(css|html)$/.test(f) && !f.includes(`${path.sep}src-tauri${path.sep}`));
  const OLD = /#4fc3ad|#1b9a83|#63d4be|#1f9c86|rgba\(\s*79,\s*195,\s*173|rgba\(\s*27,\s*154,\s*131|rgba\(\s*31,\s*156,\s*134/i;
  const bad = files.filter((f) => OLD.test(fs.readFileSync(f, 'utf8'))).map((f) => path.relative(ROOT, f));
  assert.deepEqual(bad, [], 'the brand accent comes from tokens.css (var(--accent))');
  const pages = { 'app/index.html': '/tokens.css', 'desktop/code/index.html': 'tokens.css', 'desktop/computer/index.html': '../tokens.css', 'desktop/quick/index.html': '../tokens.css' };
  for (const [page, href] of Object.entries(pages)) assert.ok(read(page).includes(`href="${href}"`), `${page} links ${href}`);
  for (const page of ['desktop/code/index.html', 'desktop/computer/index.html']) {
    assert.match(read(page), /frame\.js/, `${page} loads the window frame`);
    assert.match(read(page), /data-teknik-titlebar/, `${page} marks its title bar`);
  }
  assert.match(read('app/index.html'), /data-teknik-titlebar/);
  const tokens = read('app/tokens.css');
  assert.match(tokens, /--accent: #13806d;/, 'teal is the accent');
  assert.match(tokens, /\[data-accent="system"\]\[data-accent-pick="system"\] \{ --accent: var\(--os-accent\)/, 'the OS accent only when picked');
  assert.doesNotMatch(tokens, /--pane: #0d1f1c|--surface-2: #f2f6f5/, 'surfaces are neutral greys, not teal-tinted');
  assert.match(tokens, /\[data-vibrancy="mica"\] \{ --layer:/, 'Windows 11: content on a layer over Mica');
  assert.match(tokens, /url\(fonts\/onest-latin\.woff2\)/, 'Onest is bundled');
  assert.ok(fs.existsSync(path.join(ROOT, 'app', 'fonts', 'onest-latin.woff2')));
  assert.doesNotMatch(tokens, /https?:\/\//, 'no font host');
  assert.match(tokens, /prefers-reduced-motion/); assert.match(tokens, /forced-colors/);
});

test('the app menu: eight menus, page commands from the registry, no Reload or Change server', () => {
  const lib = read('desktop', 'src-tauri', 'src', 'lib.rs');
  const menus = [...lib.matchAll(/SubmenuBuilder::new\(app, "([^"]+)"\)/g)].map((m) => m[1]).filter((n) => n !== 'Open recent');
  assert.deepEqual(menus, ['Teknik', 'File', 'Edit', 'View', 'Conversation', 'Go', 'Window', 'Help']);
  assert.doesNotMatch(lib, /"reload"|"change-server"|Change server\.\.\.|location\.reload/);
  assert.match(lib, /#\[cfg\(target_os = "macos"\)\]\s*app\.set_menu\(/, 'the menu bar on macOS only');
  const ids = [...lib.matchAll(/item\("([a-zA-Z][\w.]*)", "/g)].map((m) => m[1]);
  assert.ok(ids.length >= 20, `menu commands: ${ids.length}`);
  const appJs = read('app', 'app.js');
  const missing = ids.filter((id) => !appJs.includes(`id: '${id}'`));
  assert.deepEqual(missing, [], 'every menu command is in the app command registry');
  // Change server is still there: in the palette's registry and in Settings.
  assert.match(appJs, /id: 'server\.change'/);
  assert.match(read('app', 'js', 'settings.js'), /set-change-server/);
});

test('no new IPC for the frame, the menu or the OS theme', () => {
  const lib = read('desktop', 'src-tauri', 'src', 'lib.rs');
  const handler = lib.match(/generate_handler!\[([\s\S]*?)\]/)[1];
  assert.doesNotMatch(handler, /frame::|os_theme::|window_/, 'no app command for them');
  const caps = fs.readdirSync(path.join(ROOT, 'desktop', 'src-tauri', 'capabilities')).map((f) => read('desktop', 'src-tauri', 'capabilities', f)).join('\n');
  assert.doesNotMatch(caps, /start-dragging|set-decorations|allow-minimize|allow-close|allow-set-theme/, 'no window permission for pages');
  assert.deepEqual(JSON.parse(read('desktop', 'src-tauri', 'capabilities', 'default.json')).permissions, ['core:default']);
  const theme = read('desktop', 'src-tauri', 'src', 'os_theme.rs');
  assert.match(theme, /crate::native::is_local\(&u\)/, 'the OS theme goes to bundled pages only');
  const native = read('desktop', 'src-tauri', 'src', 'native.rs');
  assert.match(native, /"window" => window_action\(/);
});

/* ------------------------------ the shim ------------------------------ */

function runShim(init, ua = 'Mozilla/5.0 (X11; Linux x86_64)') {
  const nav = []; const events = []; let cancel = false;
  const attrs = {}; const style = {};
  const root = { setAttribute(k, v) { attrs[k] = v; }, removeAttribute(k) { delete attrs[k]; }, style: { setProperty(k, v) { style[k] = v; }, removeProperty(k) { delete style[k]; } } };
  const win = { addEventListener() {}, dispatchEvent(e) { events.push(e.type + (e.detail ? `:${e.detail.id}` : '')); return !(cancel && e.cancelable); } };
  const location = {};
  Object.defineProperty(location, 'href', { set(v) { nav.push(v); }, get() { return 'https://core.example.com/'; } });
  win.location = location;
  class Ev { constructor(t, o = {}) { this.type = t; this.detail = o.detail; this.cancelable = !!o.cancelable; } }
  const ctx = vm.createContext({ window: win, navigator: { userAgent: ua }, Event: Ev, CustomEvent: Ev, document: { documentElement: root } });
  vm.runInContext(init === undefined ? SHIM : SHIM.replace(PLACEHOLDER, JSON.stringify(init)), ctx);
  return { native: win.teknikNative, win, nav, events, attrs, style, setCancel(v) { cancel = v; } };
}

test('shim: window actions only navigate, only known ones, only with a frame', () => {
  const none = runShim();
  assert.equal(none.native.frame, null);
  none.native.window('close');
  assert.deepEqual(none.nav, [], 'no frame (Android, an old app): nothing');

  const s = runShim({ version: '1', features: {}, recentFolders: [], frame: 'custom' }, 'Mozilla/5.0 (Windows NT 10.0)');
  assert.equal(s.native.frame, 'custom');
  for (const a of ['minimize', 'maximize', 'close', 'drag', 'fullscreen', 'zoomIn']) s.native.window(a);
  s.native.window('menu', 12.4, -3); s.native.window('menu', 'x', 1e9);
  s.native.window('eval'); s.native.window('frame'); s.native.window('../x');
  assert.deepEqual(s.nav, ['minimize', 'maximize', 'close', 'drag', 'fullscreen', 'zoomIn'].map((a) => `http://tauri.localhost/__native/window?do=${a}`)
    .concat(['http://tauri.localhost/__native/window?do=menu&x=12&y=0', 'http://tauri.localhost/__native/window?do=menu&x=0&y=100000']));
  s.win.__teknikNativeSync({ frame: 'native' });
  assert.equal(s.native.frame, 'native');
  s.win.__teknikNativeSync({ frame: 'weird' });
  assert.equal(s.native.frame, null, 'junk is no frame');
  assert.equal(runShim({ frame: 'evil' }).native.frame, null);
});

test('shim: the OS theme writes only checked values', () => {
  const s = runShim({ frame: 'custom' });
  s.win.__teknikNativeTheme({ dark: true, accent: '#0078d7', onAccent: '#ffffff', font: 'Noto Sans', vibrancy: 'mica', reduceMotion: true, highContrast: true });
  assert.deepEqual({ ...s.attrs }, { 'data-os-theme': 'dark', 'data-accent': 'system', 'data-vibrancy': 'mica', 'data-reduce-motion': '', 'data-contrast': 'more' });
  assert.deepEqual({ ...s.style }, { '--os-accent': '#0078d7', '--os-on-accent': '#ffffff', '--os-font': '"Noto Sans"' });
  assert.deepEqual(s.events, ['teknik-native-theme']);
  s.win.__teknikNativeTheme({ dark: false, accent: 'red; background:url(x)', font: 'x"; } body { y', vibrancy: 'glass' });
  assert.deepEqual({ ...s.attrs }, { 'data-os-theme': 'light' }, 'a bad accent or backdrop is no accent or backdrop');
  assert.deepEqual({ ...s.style }, {}, 'a bad font is no font');
  s.win.__teknikNativeTheme(null); s.win.__teknikNativeTheme('x');
});

test('shim: a menu command goes to the page, with navigation as the fallback', () => {
  const s = runShim({ frame: 'custom' }, 'Mozilla/5.0 (Windows NT 10.0)');
  s.setCancel(true);
  s.win.__teknikNativeCommand('settings.open');
  assert.deepEqual(s.events, ['teknik-command:settings.open']);
  assert.deepEqual(s.nav, [], 'the page handled it');
  s.setCancel(false);
  s.win.__teknikNativeCommand('server.change');
  s.win.__teknikNativeCommand('project.openFolder');
  s.win.__teknikNativeCommand('view.sidebar'); // no fallback: nothing
  s.win.__teknikNativeCommand('x");alert(1);("'); s.win.__teknikNativeCommand(5);
  assert.deepEqual(s.nav, ['http://tauri.localhost/connect.html?change=1', 'http://tauri.localhost/__native/code']);
  assert.equal(s.events.length, 4, 'bad ids are dropped before any event');
});

/* ------------------------------ the app in Chromium ------------------------------ */

test('app: Search everything and the app menu run the same commands; the title bar navigates', { skip: !have && 'playwright-core or chromium missing', timeout: 60000 }, async (t) => {
  const { chromium } = require(PW);
  const port = 20000 + Math.floor(Math.random() * 20000);
  const core = spawn(process.execPath, [path.join(ROOT, 'app', 'dev', 'mock-core.js'), String(port)], { stdio: ['ignore', 'pipe', 'pipe'] });
  await new Promise((r, j) => { core.stdout.on('data', (d) => { if (String(d).includes('http://')) r(); }); core.on('exit', (c) => j(new Error(`mock-core ${c}`))); });
  const browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
  t.after(async () => { await browser.close(); core.kill(); });
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/130.0' });
  await ctx.addInitScript(SHIM.replace(PLACEHOLDER, JSON.stringify({ version: '0.9.0', features: { code: true, coreHere: true, coreHereOn: false }, recentFolders: [], frame: 'custom' })));
  const nav = [];
  await ctx.route('http://tauri.localhost/**', (r) => { nav.push(r.request().url()); return r.fulfill({ status: 204, body: '' }); });
  const page = await ctx.newPage();
  const errors = []; page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`http://127.0.0.1:${port}/`);
  await page.fill('#login-password', 'teknik'); await page.click('#login-form button[type=submit]');
  await page.waitForSelector('.conv-item');
  assert.equal(await page.getAttribute('html', 'data-os'), 'windows');
  assert.equal(await page.getAttribute('html', 'data-frame'), 'custom');

  // Ctrl+K, '>' for commands, run one with Enter.
  await page.keyboard.press('Control+k');
  await page.waitForSelector('#palette:not([hidden]) #palette-input');
  await page.keyboard.type('>sidebar');
  await page.waitForSelector('#palette .po.hl[data-kind="cmd"]:has-text("Show or hide the sidebar")');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.body.classList.contains('side-hidden'));
  assert.equal(await page.isVisible('#palette'), false);
  // The app menu sends the same command id (lib.rs -> window.__teknikNativeCommand). (The registry drops the same
  // command from a second source within 250 ms: macOS fires both the key and the menu item for one press.)
  await page.waitForTimeout(300);
  await page.evaluate(() => window.__teknikNativeCommand('view.sidebar'));
  await page.waitForFunction(() => !document.body.classList.contains('side-hidden'));
  // The keyboard runs it too.
  await page.waitForTimeout(300);
  await page.keyboard.press('Control+b');
  await page.waitForFunction(() => document.body.classList.contains('side-hidden'));
  await page.keyboard.press('Control+b');

  // Window controls and the menu button only navigate.
  nav.length = 0;
  await page.click('#window-controls [data-window="minimize"]');
  await page.click('#app-menu-btn');
  await page.waitForTimeout(300);
  assert.deepEqual(nav.map((u) => u.replace(/&x=\d+&y=\d+$/, '&x&y')), ['http://tauri.localhost/__native/window?do=minimize', 'http://tauri.localhost/__native/window?do=menu&x&y']);
  assert.deepEqual(errors, []);
});
