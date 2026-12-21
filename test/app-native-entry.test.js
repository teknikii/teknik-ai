'use strict';
// Chat-side entry points to the Code view (WP-D3, docs/contracts.md section 28).
// 1. The v2 shim on its own (node:vm): the navigation addresses it uses, what it shows without the app's data, and
//    that it hands a page nothing but folder names.
// 2. The app in Chromium against app/dev/mock-core.js (a Core on a remote origin): with the shim the sidebar has a
//    Code item and recent folders, terminal and Code chats offer "Open in Code"; without it (a browser) or with the
//    old v1 shim none of that shows. Clicks only navigate to <local>__native/..., which the test catches.
// The browser part skips itself when playwright-core or Chromium is missing.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const SHIM = fs.readFileSync(path.join(ROOT, 'desktop', 'shim', 'teknik-native.js'), 'utf8');
const PLACEHOLDER = '/*TEKNIK_NATIVE_INIT*/null';
const withInit = (init) => SHIM.replace(PLACEHOLDER, JSON.stringify(init));
const PW = process.env.PLAYWRIGHT_CORE || '/tmp/claude-1001/-srv/3a895e85-f957-5a6e-a91d-0afd13916c91/scratchpad/appvendor/node_modules/playwright-core';
const CHROME = process.env.CHROMIUM || '/usr/bin/chromium';
const have = fs.existsSync(PW) && fs.existsSync(CHROME);

// A tiny window for the shim: records where it navigates and which events it fires.
function runShim(src, ua = 'Mozilla/5.0 (X11; Linux x86_64)') {
  const nav = []; const events = [];
  const win = { addEventListener() {}, dispatchEvent(e) { events.push(e.type); return true; } };
  const location = {};
  Object.defineProperty(location, 'href', { set(v) { nav.push(v); }, get() { return 'https://core.example.com/'; } });
  win.location = location;
  const ctx = vm.createContext({ window: win, navigator: { userAgent: ua }, Event: class { constructor(t) { this.type = t; } } });
  vm.runInContext(src, ctx);
  return { native: win.teknikNative, sync: win.__teknikNativeSync, nav, events, win };
}

test('shim v2: one placeholder for the app data, navigation only, no IPC', () => {
  assert.equal(SHIM.split(PLACEHOLDER).length, 2, 'exactly one placeholder (native.rs replaces it)');
  assert.doesNotMatch(SHIM, /__TAURI__|__TAURI_INTERNALS__|\binvoke\s*\(|fetch\s*\(|XMLHttpRequest|postMessage/);
  const rs = fs.readFileSync(path.join(ROOT, 'desktop', 'src-tauri', 'src', 'native.rs'), 'utf8');
  assert.ok(rs.includes(`pub const PLACEHOLDER: &str = "${PLACEHOLDER}";`), 'Rust replaces the same placeholder');
  const lib = fs.readFileSync(path.join(ROOT, 'desktop', 'src-tauri', 'src', 'lib.rs'), 'utf8');
  assert.match(lib, /native::main_window\(app\.handle\(\), WebviewWindowBuilder::new\(app, "main"/, 'the main window gets the v2 shim and the __native handler');
  assert.doesNotMatch(lib, /include_str!\("\.\.\/\.\.\/shim/, 'the raw shim (no version, no data) is not injected anymore');
  // The Code view opens the folder from its address, and its own Open folder goes through Rust (one window per folder).
  const codeMain = fs.readFileSync(path.join(ROOT, 'desktop', 'code', 'src', 'main.js'), 'utf8');
  assert.match(codeMain, /const params = new URLSearchParams\(location\.search\)/);
  assert.match(codeMain, /params\.get\('folder'\)/);
  const adapter = fs.readFileSync(path.join(ROOT, 'desktop', 'code', 'src', 'adapter-tauri.js'), 'utf8');
  assert.match(adapter, /openFolderWindow: \(folder, pick\) => invoke\('code_open_folder'/);
});

test('shim v2 without app data: every feature off, actions still only navigate', () => {
  const { native, nav } = runShim(SHIM);
  assert.equal(native.app, 'teknik');
  assert.equal(native.apiVersion, 2);
  assert.equal(native.version, '0.0.0');
  assert.equal(native.platform, 'linux');
  assert.deepEqual({ ...native.features }, { code: false, coreHere: false, coreHereOn: false });
  assert.deepEqual([...native.recentFolders], []);
  assert.ok(Object.isFrozen(native) && Object.isFrozen(native.features) && Object.isFrozen(native.recentFolders));

  assert.equal(native.openCode(), undefined, 'nothing comes back to the page');
  native.openCode('/home/me/my site');
  native.openCode('');
  native.openRecent(2);
  native.openRecent(-1); native.openRecent('x'); native.openRecent(1.5);
  native.openComputer('models');
  native.openComputer('../../etc');
  native.openComputer();
  native.changeServer();
  assert.deepEqual(nav, [
    'tauri://localhost/__native/code',
    'tauri://localhost/__native/code?folder=%2Fhome%2Fme%2Fmy%20site',
    'tauri://localhost/__native/code',
    'tauri://localhost/__native/code?recent=2',
    'tauri://localhost/__native/computer#models',
    'tauri://localhost/__native/computer#home',
    'tauri://localhost/__native/computer#home',
    'tauri://localhost/connect.html?change=1',
  ]);
  assert.equal(runShim(SHIM, 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)').native.platform, 'windows');
  // WP-M1: phones. An iPhone says "like Mac OS X" but is iOS (tauri://localhost); Android uses http://tauri.localhost.
  assert.equal(runShim(SHIM, 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148').native.platform, 'ios');
  assert.equal(runShim(SHIM, 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)').native.platform, 'macos');
  const droid = runShim(SHIM, 'Mozilla/5.0 (Linux; Android 15; Pixel 9 Pro Fold) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0 Mobile Safari/537.36');
  assert.equal(droid.native.platform, 'android');
  droid.native.changeServer();
  assert.deepEqual(droid.nav, ['http://tauri.localhost/connect.html?change=1']);
  const iph = runShim(SHIM, 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)'); iph.native.changeServer();
  assert.deepEqual(iph.nav, ['tauri://localhost/connect.html?change=1']);
  const w = runShim(SHIM, 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)'); w.native.openCode();
  assert.deepEqual(w.nav, ['http://tauri.localhost/__native/code']);
});

test('shim v2 with app data: version, flags, folder names only; refreshed by the app', () => {
  const init = { version: '0.8.0', features: { code: true, coreHere: true, coreHereOn: false },
    recentFolders: [{ name: 'site', opened_at: '2026-12-20T10:00:00Z', path: '/home/me/site' }, { name: 'api', opened_at: '2026-12-19T10:00:00Z' }, { nope: 1 }] };
  const { native, sync, events } = runShim(withInit(init));
  assert.equal(native.version, '0.8.0');
  assert.deepEqual({ ...native.features }, { code: true, coreHere: true, coreHereOn: false });
  assert.deepEqual(native.recentFolders.map((r) => ({ ...r })), [
    { name: 'site', opened_at: '2026-12-20T10:00:00Z' }, { name: 'api', opened_at: '2026-12-19T10:00:00Z' }],
  'only names and times reach the page, even if more were sent');
  assert.throws(() => { 'use strict'; native.recentFolders.push({ name: 'x' }); });
  assert.throws(() => { 'use strict'; native.features = {}; });

  sync({ features: { code: true, coreHere: true, coreHereOn: true }, recentFolders: Array.from({ length: 14 }, (_, i) => ({ name: `p${i}`, opened_at: '' })) });
  assert.equal(native.features.coreHereOn, true);
  assert.equal(native.recentFolders.length, 10, 'at most 10');
  assert.deepEqual(events, ['teknik-native-change']);
  sync(null); sync('x');
  assert.equal(native.recentFolders.length, 10, 'junk is ignored');
  assert.equal(native.version, '0.8.0', 'the version never changes');
});

/* ------------------------------ the app in Chromium ------------------------------ */

const procs = [];
function startMockCore(port) {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [path.join(ROOT, 'app', 'dev', 'mock-core.js'), String(port)], { stdio: ['ignore', 'pipe', 'pipe'] });
    procs.push(p);
    p.stdout.on('data', (d) => { if (String(d).includes('http://')) resolve(); });
    p.on('exit', (c) => reject(new Error(`mock-core exited ${c}`)));
  });
}

const WIN_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';
const DATA = { version: '0.8.0', features: { code: true, coreHere: true, coreHereOn: false },
  recentFolders: [{ name: 'site', opened_at: '2026-12-20T10:00:00Z' }, { name: 'teknik-ai', opened_at: '2026-12-19T10:00:00Z' }] };
// The mock Core has no meta yet: give its terminal chat a folder and add a Code view chat.
const EDITOR_ID = '00000000-0000-4000-8000-00000000c0de';
function patchConversations(page) {
  return page.route(/\/api\/conversations(\/[\w-]+)?(\?.*)?$/, async (route) => {
    const url = new URL(route.request().url());
    if (route.request().method() !== 'GET') return route.continue();
    if (url.pathname === `/api/conversations/${EDITOR_ID}`) {
      return route.fulfill({ json: { id: EDITOR_ID, title: 'Fix the login form', model: 'main', source: 'editor', mode: 'chat', tools: [], meta: { folder: '/home/me/site' }, created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
        messages: [{ id: 1, role: 'user', content: 'Why does the login form fail?', created_at: new Date().toISOString() },
          { id: 2, role: 'assistant', content: 'The check in `src/login.js:42` runs before the form loads. `README.md` has the setup; `npm test` and `1.2.3` are not files.', model: 'main', created_at: new Date().toISOString() }] } });
    }
    const res = await route.fetch();
    const j = await res.json();
    const add = (c) => (c && c.source === 'cli' ? { ...c, meta: { folder: '/home/me/teknik-ai' } } : c);
    if (Array.isArray(j.data)) {
      j.data = j.data.map(add);
      j.data.unshift({ id: EDITOR_ID, title: 'Fix the login form', model: 'main', source: 'editor', mode: 'chat', meta: { folder: '/home/me/site' }, created_at: new Date().toISOString(), updated_at: new Date().toISOString() });
    } else Object.assign(j, add(j));
    return route.fulfill({ response: res, json: j });
  });
}

test('app: Code entry points only with the v2 shim, and they only navigate', { skip: !have && 'playwright-core or chromium missing', timeout: 90000 }, async (t) => {
  const { chromium } = require(PW);
  const port = 20000 + Math.floor(Math.random() * 20000);
  await startMockCore(port);
  const base = `http://127.0.0.1:${port}`;
  const browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
  t.after(async () => { await browser.close(); for (const p of procs) p.kill(); });
  const errors = [];

  async function open(shim) {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, userAgent: WIN_UA });
    if (shim) await ctx.addInitScript(shim);
    const page = await ctx.newPage();
    page.on('pageerror', (e) => errors.push(e.message));
    const nav = [];
    // The app's internal addresses (Windows form): record and answer 204 so the page stays where it is.
    await ctx.route('http://tauri.localhost/**', (route) => { nav.push(route.request().url()); return route.fulfill({ status: 204, body: '' }); });
    await patchConversations(page);
    await page.goto(base + '/');
    await page.waitForSelector('#login:not([hidden])');
    await page.fill('#login-password', 'teknik');
    await page.click('#login-form button[type=submit]');
    await page.waitForSelector('.conv-item');
    return { page, nav, ctx };
  }
  const settle = () => new Promise((r) => setTimeout(r, 300));

  // A browser: no shim, nothing native shows. Badges still do, with the folder name in the tooltip.
  {
    const { page, nav, ctx } = await open(null);
    assert.equal(await page.locator('#code-nav').isVisible(), false);
    assert.equal(await page.locator('.conv-item .src-editor').innerText(), 'Code');
    assert.equal(await page.locator('.conv-item .src-cli').innerText(), 'Terminal');
    await page.locator('.conv-item', { hasText: 'Fix the login form' }).locator('a').click();
    await page.waitForSelector('#topbar-title .src-badge');
    assert.equal(await page.locator('#topbar-title .src-badge').innerText(), 'Code');
    assert.equal(await page.locator('#topbar-title .src-badge').getAttribute('title'), 'Started in the Code view in site');
    assert.equal(await page.locator('.open-in-code').count(), 0);
    await page.locator('.conv-item', { hasText: 'Fix the login form' }).locator('.conv-menu-btn').click();
    assert.equal(await page.locator('.menu [role=menuitem]', { hasText: 'Open in project' }).count(), 0);
    assert.deepEqual(nav, []);
    await ctx.close();
  }

  // The v1 shim (no apiVersion, an older desktop app): still nothing.
  {
    const v1 = 'Object.defineProperty(window, "teknikNative", { value: Object.freeze({ app: "teknik", version: "0.2.0", platform: "windows", changeServer() {} }) });';
    const { page, ctx } = await open(v1);
    assert.equal(await page.locator('#code-nav').isVisible(), false);
    await page.locator('.conv-item', { hasText: 'Fix the login form' }).locator('a').click();
    await page.waitForSelector('#topbar-title .src-badge');
    assert.equal(await page.locator('.open-in-code').count(), 0);
    await ctx.close();
  }

  // The v2 shim without the app's data (Android, or a build that did not fill it in): features off, nothing shows.
  {
    const { page, ctx } = await open(SHIM);
    assert.equal(await page.evaluate(() => window.teknikNative.apiVersion), 2);
    assert.equal(await page.locator('#code-nav').isVisible(), false);
    await ctx.close();
  }

  // The desktop app (RD3): the folders opened as projects are in the one Projects list, "Open a project" offers this
  // computer, a linked computer and SSH, chats with a folder "Open in project", and their file names open the file.
  {
    // codeCore: the Code view is already signed in to this Core, so nothing else is asked for.
    const { page, nav, ctx } = await open(withInit({ ...DATA, codeCore: base }));
    const folders = page.locator('#project-list .proj-folder');
    await folders.first().waitFor({ state: 'visible' });
    assert.deepEqual(await folders.locator('.proj-name').allInnerTexts(), ['site', 'teknik-ai']);
    assert.deepEqual(await folders.locator('.proj-where').allInnerTexts(), ['this computer', 'this computer']);
    assert.equal(await page.locator('#code-nav').isVisible(), false, 'no second list of folders');
    // Open a project: this computer's folder picker (only a navigation).
    await page.click('#project-list .proj-add');
    await page.waitForSelector('.op-sheet');
    assert.deepEqual(await page.locator('.op-tab').allInnerTexts(), ['On this computer', 'On a linked computer', 'Over SSH']);
    assert.deepEqual(await page.locator('.op-sheet .op-row-name').allInnerTexts(), ['site', 'teknik-ai']);
    await page.click('.op-sheet .op-go'); await settle();
    await folders.nth(1).click(); await settle();
    // One window (WP-U1): the "where the AI runs" strip at the sidebar's foot opens Computers and models (RD2), where
    // This computer is a row that asks the desktop app for its own page; a project opens in a new window only when asked.
    await page.locator('#status-pill').click();
    await page.waitForSelector('.cm-page .cm-row[data-kind="this-native"]');
    assert.match(new URL(page.url()).pathname, /^\/models(\/|$)/);
    await page.locator('.cm-row[data-kind="this-native"]').click(); await settle();
    await folders.nth(0).click({ button: 'right' });
    await page.locator('.code-recent-menu [role=menuitem]', { hasText: 'Open in new window' }).click(); await settle();
    // Over SSH: the sheet hands the server and folder to the Code view's own SSH flow (fingerprint, password once).
    await page.click('#project-list .proj-add');
    await page.click('.op-tab[data-tab="ssh"]');
    await page.fill('#op-server', 'vps.example.net'); await page.fill('#op-user', 'me'); await page.fill('#op-folder', '/srv/shop');
    await page.click('.op-sheet .op-go'); await settle();
    assert.deepEqual(nav, ['http://tauri.localhost/__native/code', 'http://tauri.localhost/__native/code?recent=1', 'http://tauri.localhost/__native/computer',
      'http://tauri.localhost/__native/code?recent=0&window=new', 'http://tauri.localhost/__native/code?sheet=ssh&target=me%40vps.example.net&folder=%2Fsrv%2Fshop']);
    assert.equal(new URL(page.url()).origin, base, 'the page stays where it is');

    // The palette finds the projects too.
    nav.length = 0;
    await page.keyboard.press('Control+k');
    await page.fill('#palette-input', 'teknik-ai');
    await page.waitForSelector('.po[data-kind="proj"]');
    assert.match(await page.locator('.po[data-kind="proj"]').first().innerText(), /teknik-ai[\s\S]*this computer[\s\S]*Project/);
    await page.keyboard.press('Enter'); await settle();
    assert.deepEqual(nav, ['http://tauri.localhost/__native/code?recent=1']);

    // A Code chat: header button and menu item open its folder as a project (Rust opens it at once when it is one of
    // the person's projects, else the picker asks); a file it names opens in the editor beside it.
    nav.length = 0;
    await page.locator('.conv-item', { hasText: 'Fix the login form' }).locator('a').click();
    await page.waitForSelector('.open-in-code');
    assert.equal(await page.locator('.open-in-code').innerText(), 'Open in project');
    await page.click('.open-in-code'); await settle();
    await page.locator('.conv-item', { hasText: 'Bash backup script' }).locator('.conv-menu-btn').click();
    await page.locator('.menu [role=menuitem]', { hasText: 'Open in project' }).click(); await settle();
    assert.deepEqual(nav, ['http://tauri.localhost/__native/code?open=%2Fhome%2Fme%2Fsite', 'http://tauri.localhost/__native/code?open=%2Fhome%2Fme%2Fteknik-ai']);
    nav.length = 0;
    await page.locator('.conv-item', { hasText: 'Fix the login form' }).locator('a').click();
    await page.waitForSelector('.md code.file-link[data-file="src/login.js"]');
    assert.deepEqual(await page.locator('.md code.file-link').evaluateAll((l) => l.map((c) => [c.dataset.file, c.dataset.line || ''])), [['src/login.js', '42'], ['README.md', '']]);
    await page.click('.md code.file-link[data-file="src/login.js"]'); await settle();
    await page.focus('.md code.file-link[data-file="README.md"]'); await page.keyboard.press('Enter'); await settle();
    assert.deepEqual(nav, ['http://tauri.localhost/__native/code?file=src%2Flogin.js&line=42&open=%2Fhome%2Fme%2Fsite', 'http://tauri.localhost/__native/code?file=README.md&open=%2Fhome%2Fme%2Fsite']);

    // A chat without a folder has no "Open in project".
    await page.locator('.conv-item', { hasText: 'Set up llama.cpp' }).locator('.conv-menu-btn').click();
    assert.equal(await page.locator('.menu [role=menuitem]', { hasText: 'Open in project' }).count(), 0);
    await page.keyboard.press('Escape');

    // The app refreshes the data (window focus, page load): the list follows; Code off hides everything.
    await page.evaluate(() => window.__teknikNativeSync({ features: { code: true }, recentFolders: [{ name: 'new-project', opened_at: '' }, { name: 'shop', opened_at: '', where: 'ssh', host: 'vps.example.net' }] }));
    assert.deepEqual(await folders.locator('.proj-name').allInnerTexts(), ['new-project', 'shop']);
    assert.deepEqual(await folders.locator('.proj-where').allInnerTexts(), ['this computer', 'vps.example.net, ssh']);
    await page.evaluate(() => window.__teknikNativeSync({ features: { code: false }, recentFolders: [] }));
    assert.equal(await folders.count(), 0);
    assert.equal(await page.locator('.open-in-code').count(), 0);
    assert.equal(await page.locator('.md code.file-link').count(), 0, 'no file links without Code');

    // A remote page gets nothing native: no IPC bridge, no paths, no return values.
    const seen = await page.evaluate(() => ({
      tauri: typeof window.__TAURI__ + typeof window.__TAURI_INTERNALS__,
      keys: Object.keys(window.teknikNative).sort(),
      ret: [window.teknikNative.openCode('/x'), window.teknikNative.openRecent(0), window.teknikNative.openComputer('models')].concat(window.teknikNative.openProject({ folder: '/x' }) === undefined ? [] : ['returned']),
    }));
    assert.equal(seen.tauri, 'undefinedundefined');
    // Section 37 (WP-U2b) adds the native OS actions; they too only navigate.
    // Section 39 (RD1) adds the window frame and its actions; they only navigate as well.
    // Section 40 (RD3) adds openProject; it only navigates too. Section 41 (RD2) adds the update switches.
    assert.deepEqual(seen.keys, ['ack', 'apiVersion', 'app', 'autoUpdates', 'changeServer', 'checkUpdates', 'codeCore', 'features', 'frame', 'notify', 'openChat', 'openCode', 'openComputer', 'openProject', 'openRecent', 'os', 'platform', 'quickReport', 'recentFolders', 'setAutoUpdates', 'setBadge', 'setOs', 'takePending', 'version', 'window']);
    assert.deepEqual(seen.ret, [null, null, null]);
    await ctx.close();
  }

  // The Code view is not signed in to this Core yet: the chat (which has the session) approves a Code sign-in and
  // hands the one-time device code over with the navigation, so the Code view needs no setup of its own.
  {
    const { page, nav, ctx } = await open(withInit(DATA));
    const asked = [];
    await page.route(/\/api\/device\//, (route) => {
      const u = new URL(route.request().url()); asked.push(`${route.request().method()} ${u.pathname}${u.search}`);
      if (u.pathname === '/api/device/start') return route.fulfill({ json: { device_code: 'tkd_test123', user_code: 'ABCD-EFGH', interval: 5, expires_in: 600 } });
      if (u.pathname === '/api/device/pending') return route.fulfill({ json: { data: [{ id: 'lnk1', user_code: 'ABCD-EFGH', name: 'Teknik Code view', scopes: null }] } });
      if (u.pathname === '/api/device/lnk1/approve') return route.fulfill({ json: { ok: true } });
      return route.fulfill({ status: 404, json: {} });
    });
    await page.locator('#project-list .proj-folder').nth(0).click(); await settle();
    assert.deepEqual(asked, ['POST /api/device/start', 'GET /api/device/pending?user_code=ABCD-EFGH', 'POST /api/device/lnk1/approve']);
    assert.deepEqual(nav, ['http://tauri.localhost/__native/code?recent=0&link=tkd_test123']);
    await ctx.close();
  }

  // (The recorded requests carry no #section: browsers never send it.)
  // Signed in to a Core with nothing that can answer: the pill and the model menu say where models come from.
  {
    const ctxPage = await open(withInit({ ...DATA, codeCore: base }));
    const { page, nav, ctx } = ctxPage;
    await page.route(/\/api\/status$/, (route) => route.fulfill({ json: { nodes: [], models: [{ id: 'main', available: false }], features: {} } }));
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await page.waitForFunction(() => document.querySelector('#status-pill .label').textContent === 'No computer online');
    const help = await page.locator('#model-select optgroup[label="No model can answer yet"] option').allInnerTexts();
    assert.deepEqual(help, ['Run models on this computer', 'Add a provider']);
    nav.length = 0;
    await page.selectOption('#model-select', { label: 'Run models on this computer' }); await settle();
    assert.deepEqual(nav, ['http://tauri.localhost/__native/computer']);
    assert.notEqual(await page.locator('#model-select').inputValue(), '__teknik_run_here', 'the menu goes back to the model');
    // RD2: the pill opens Computers and models, where This computer is a row.
    await page.locator('#status-pill').click();
    await page.locator('.cm-row[data-kind="this-native"]').click(); await settle();
    assert.deepEqual(nav, ['http://tauri.localhost/__native/computer', 'http://tauri.localhost/__native/computer']);
    await page.click('#new-chat');
    await page.selectOption('#model-select', { label: 'Add a provider' });
    await page.waitForSelector('.cm-page .cm-row[data-kind="provider"][aria-current="page"], .cm-page .provider-form', { timeout: 5000 });
    assert.equal(new URL(page.url()).pathname, '/models/provider/new');
    await ctx.close();
  }
  assert.deepEqual(errors, []);
});
