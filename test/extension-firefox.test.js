'use strict';
// Firefox port: the build makes dist/teknik-firefox.zip with a Firefox manifest, and background.js
// picks sidebarAction (Firefox) or sidePanel (Chrome) by feature detection. The shared connect code
// (packages/connect) ships in both zips, and the Firefox build signs in by device link against a real Teknik Core
// on PGlite. (Firefox itself cannot run headless here, so the zip's own scripts run in a vm with Firefox's APIs.)
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const os = require('os');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

process.env.TEKNIK_DB = 'pglite'; process.env.TEKNIK_PGLITE_DIR = 'memory://'; process.env.NODE_ENV = 'test';
process.env.TEKNIK_FILES_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-files-ffx-'));
process.env.TEKNIK_SECRET_KEY = crypto.randomBytes(32).toString('base64');
process.env.TEKNIK_ENV_FILE = path.join(os.tmpdir(), `teknik-ffx-no-env-${process.pid}`); // never read this machine's .env
delete process.env.TEKNIK_PUBLIC_URL;

const ROOT = path.join(__dirname, '..');
const BG = fs.readFileSync(path.join(ROOT, 'extension/background.js'), 'utf8');

function listener() { const fns = []; return { addListener: (f) => fns.push(f), fns }; }
function fakeApis({ firefox }) {
  const calls = [];
  const chrome = {
    runtime: { onInstalled: listener(), onStartup: listener(), openOptionsPage: () => calls.push('options') },
    contextMenus: { removeAll: (cb) => cb && cb(), create: (o) => calls.push(`menu:${o.id}`), onClicked: listener() },
    action: { onClicked: listener() },
    scripting: { executeScript: async () => [{ result: { title: 't', url: 'u', selection: '', text: 'x' } }] },
    storage: { session: { set: async (o) => calls.push(`pending:${o.pending.type}`) } },
  };
  let browser;
  if (firefox) browser = { sidebarAction: { open: () => { calls.push('sidebar.open'); return Promise.resolve(); }, toggle: () => { calls.push('sidebar.toggle'); return Promise.resolve(); } } };
  else chrome.sidePanel = { open: () => { calls.push('sidePanel.open'); return Promise.resolve(); }, setPanelBehavior: () => { calls.push('sidePanel.behavior'); return Promise.resolve(); } };
  return { chrome, browser, calls };
}
function run(env) {
  const ctx = { chrome: env.chrome, console, Date, Promise };
  if (env.browser) ctx.browser = env.browser;
  vm.runInNewContext(BG, ctx);
  return env;
}

// Runs before the build test below, which would otherwise refresh the copy and hide a drift.
test('extension/lib/connect.js is an unchanged copy of packages/connect', () => {
  assert.equal(fs.readFileSync(path.join(ROOT, 'extension/lib/connect.js'), 'utf8'), fs.readFileSync(path.join(ROOT, 'packages/connect/index.js'), 'utf8'),
    'extension/lib/connect.js drifted from packages/connect/index.js: run bin/build-extension.sh');
});

test('build makes a Firefox zip with a Firefox manifest', () => {
  execFileSync('bash', [path.join(ROOT, 'bin/build-extension.sh')], { stdio: 'pipe' });
  const zip = path.join(ROOT, 'dist/teknik-firefox.zip');
  assert.ok(fs.existsSync(zip));
  const m = JSON.parse(execFileSync('unzip', ['-p', zip, 'manifest.json'], { encoding: 'utf8' }));
  assert.equal(m.manifest_version, 3);
  assert.equal(m.name, 'Teknik for Firefox');
  // Event page: the libraries the Chrome service worker imports come first, in the same order (BG_LIBS in background.js).
  const libs = BG.match(/const BG_LIBS = \[([^\]]*)\]/)[1].match(/'([^']+)'/g).map((x) => x.slice(1, -1));
  assert.deepEqual(libs, ['lib/page-tools.js', 'lib/driver-cdp.js', 'lib/driver-page.js', 'lib/endpoint.js']);
  assert.deepEqual(m.background, { scripts: [...libs, 'background.js'] });
  assert.equal(m.sidebar_action.default_panel, 'sidepanel.html');
  assert.equal(m.side_panel, undefined);
  assert.ok(!m.permissions.includes('sidePanel'));
  // Phase 18: no chrome.debugger or tab groups in Firefox (the content-script driver is used); the shortcut is kept.
  assert.ok(!m.permissions.includes('debugger') && !m.permissions.includes('tabGroups'));
  assert.ok(m.permissions.includes('alarms') && m.permissions.includes('scripting'));
  assert.equal(m.commands['quick-ask'].suggested_key.default, 'Alt+Shift+K');
  assert.deepEqual(m.optional_host_permissions, ['<all_urls>']);
  assert.equal(m.version, JSON.parse(fs.readFileSync(path.join(ROOT, 'extension/manifest.json'), 'utf8')).version);
  assert.equal(m.minimum_chrome_version, undefined);
  assert.equal(m.browser_specific_settings.gecko.id, 'teknik@teknik.sh');
  const files = execFileSync('unzip', ['-Z1', zip], { encoding: 'utf8' }).split('\n');
  assert.ok(!files.some((f) => f.startsWith('dev/')), 'no dev files');
  for (const f of [...m.background.scripts, 'quickask.html', 'quickask.js', 'lib/pagectx.js', 'lib/browser-setup.js']) assert.ok(files.includes(f), `${f} is in the Firefox zip`);
  for (const f of m.background.scripts) execFileSync('node', ['--check', '-'], { input: execFileSync('unzip', ['-p', zip, f]) });
  // the Chrome manifest is untouched
  const c = JSON.parse(execFileSync('unzip', ['-p', path.join(ROOT, 'dist/teknik-chrome.zip'), 'manifest.json'], { encoding: 'utf8' }));
  assert.equal(c.side_panel.default_path, 'sidepanel.html');
  assert.equal(c.background.service_worker, 'background.js');
});

test('Firefox: toolbar toggles the sidebar, context menu opens it inside the click', async () => {
  const env = run(fakeApis({ firefox: true }));
  env.chrome.runtime.onInstalled.fns[0]({ reason: 'update' });
  assert.ok(!env.calls.includes('sidePanel.behavior'));
  assert.equal(env.chrome.action.onClicked.fns.length, 1);
  env.chrome.action.onClicked.fns[0]();
  assert.ok(env.calls.includes('sidebar.toggle'));
  env.chrome.contextMenus.onClicked.fns[0]({ menuItemId: 'teknik-ask-selection', selectionText: 'hi' }, { id: 7, title: 'T', url: 'https://x' });
  const openedAt = env.calls.indexOf('sidebar.open');
  assert.ok(openedAt >= 0, 'opened synchronously in the click');
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(env.calls.indexOf('pending:selection') > openedAt);
});

test('Chrome: side panel behaviour unchanged, no extra toolbar listener', async () => {
  const env = run(fakeApis({ firefox: false }));
  env.chrome.runtime.onInstalled.fns[0]({ reason: 'install' });
  assert.ok(env.calls.includes('sidePanel.behavior'));
  assert.ok(env.calls.includes('options'));
  assert.equal(env.chrome.action.onClicked.fns.length, 0);
  env.chrome.contextMenus.onClicked.fns[0]({ menuItemId: 'teknik-summarize-page' }, { id: 3, title: 'T', url: 'https://x' });
  assert.equal(env.calls.filter((c) => c === 'sidePanel.open').length, 1);
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(env.calls.includes('pending:summarize'));
});

const unzipText = (zip, file) => execFileSync('unzip', ['-p', zip, file], { encoding: 'utf8' });

test('both zips ship the shared connect code, loaded before setup', () => {
  const shared = fs.readFileSync(path.join(ROOT, 'packages/connect/index.js'), 'utf8');
  for (const zip of ['teknik-chrome.zip', 'teknik-firefox.zip']) {
    const z = path.join(ROOT, 'dist', zip);
    if (!fs.existsSync(z)) execFileSync('bash', [path.join(ROOT, 'bin/build-extension.sh')], { stdio: 'pipe' });
    assert.equal(unzipText(z, 'lib/connect.js'), shared, `${zip} ships the shared connect code`);
    for (const page of ['options.html', 'sidepanel.html']) {
      const html = unzipText(z, page);
      const at = (f) => html.indexOf(`src="${f}"`);
      assert.ok(at('lib/connect.js') > 0 && at('lib/connect.js') < at('lib/api.js') && at('lib/api.js') < at('lib/setup.js'), `${zip} ${page} loads connect, api, setup in order`);
    }
  }
});

test('Firefox build: device link sign-in against a real Teknik Core on PGlite', { timeout: 60000 }, async () => {
  execFileSync('bash', [path.join(ROOT, 'bin/build-extension.sh')], { stdio: 'pipe' });
  const zip = path.join(ROOT, 'dist/teknik-firefox.zip');
  const manifest = JSON.parse(unzipText(zip, 'manifest.json'));
  const db = require('../core/db');
  const auth = require('../core/auth');
  const { createServer } = require('../core/server');
  await db.migrate();
  await auth.createApiKey('owner', 'setup');
  const uid = (await db.query("SELECT id FROM users WHERE name = 'owner'")).rows[0].id;
  const cookie = (await auth.createSession(uid, 'test-browser')).secret;
  const core = createServer();
  await new Promise((r) => core.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${core.address().port}`;
  const asOwner = async (method, p) => {
    const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json', cookie: `tk_session=${cookie}`, 'x-teknik-app': '1' } });
    return { status: r.status, json: await r.json().catch(() => null) };
  };
  try {
    // Firefox's promise-based chrome.* storage, with this build's manifest.
    const store = {};
    const chrome = {
      runtime: { getManifest: () => manifest, getBrowserInfo: async () => ({ name: 'Firefox' }) }, // Firefox has getBrowserInfo
      storage: { local: {
        get: async (keys) => Object.fromEntries([].concat(keys).filter((k) => k in store).map((k) => [k, store[k]])),
        set: async (o) => { Object.assign(store, o); },
      } },
    };
    const ctx = vm.createContext({ chrome, browser: chrome, fetch, URL, AbortController, setTimeout, clearTimeout, console, Promise });
    ctx.self = ctx;
    for (const f of ['lib/connect.js', 'lib/api.js']) vm.runInContext(unzipText(zip, f), ctx, { filename: f });
    const api = ctx.TeknikApi;
    assert.equal(await api.savedMode(), null, 'a fresh install has no choice made');
    assert.equal(await api.configured(), false);

    const codes = [];
    const signing = api.signIn(`${base}/`, { onCode: (c) => codes.push(c) });
    for (let i = 0; i < 50 && !codes.length; i++) await new Promise((r) => setTimeout(r, 50));
    assert.equal(codes.length, 1, 'the code is shown');
    const [link] = (await asOwner('GET', `/api/device/pending?user_code=${codes[0].user_code}`)).json.data;
    assert.equal(link.name, 'Firefox extension', 'the Teknik app asks "Firefox wants to connect"');
    assert.equal(link.client, 'extension');
    assert.deepEqual(link.scopes, ['chat', 'conversations', 'files', 'tools']);
    assert.equal((await asOwner('POST', `/api/device/${link.id}/approve`)).status, 200);
    const got = await signing;
    assert.deepEqual(got.user, { name: 'owner' });
    assert.equal(store.coreUrl, base, 'the typed address is kept, without the trailing slash');
    assert.equal(store.mode, 'core');
    assert.equal(store.apiKey, got.api_key);
    assert.equal(await api.savedMode(), 'core');
    assert.equal(await api.configured(), true);
    const me = await api.check(base, store.apiKey);
    assert.deepEqual(me.user, { name: 'owner' }, 'the collected key works through the extension client');
    // The same approval paired this browser: no pairing code (contracts section 43).
    assert.match(store.browserToken, /^tb_/);
    assert.match(store.browserName, /^Firefox on /);
    assert.equal(store.browserCore, base);
    assert.equal(store.browserOn, true);
  } finally {
    core.closeAllConnections?.(); core.close();
    await auth.stopRevokeListener().catch(() => {});
    await db.pool.end();
  }
});

// ---------- phase 18 B2: the browser endpoint on Firefox (content scripts, no chrome.debugger, no tab groups) ----------
// The zip's background scripts run in a vm with Firefox's APIs faked; the page functions themselves (tkSnapshot, tkAct)
// run in a real page in test/extension-browser.test.js with this same path forced in Chromium.
function firefoxBackground({ granted = [], tabs = [] } = {}) {
  const zip = path.join(ROOT, 'dist/teknik-firefox.zip');
  if (!fs.existsSync(zip)) execFileSync('bash', [path.join(ROOT, 'bin/build-extension.sh')], { stdio: 'pipe' });
  const manifest = JSON.parse(unzipText(zip, 'manifest.json'));
  const calls = { scripts: [], captured: [], captureTab: [], created: [], fetches: [], grouped: 0 };
  const area = () => { const d = {}; return { d,
    get: async (k) => Object.fromEntries((k == null ? Object.keys(d) : [].concat(k)).filter((x) => x in d).map((x) => [x, d[x]])),
    set: async (o) => { Object.assign(d, o); }, remove: async (k) => { for (const x of [].concat(k)) delete d[x]; } }; };
  const local = area(); const session = area();
  let nextId = 100;
  const allTabs = tabs.map((t) => ({ status: 'complete', active: false, windowId: 1, ...t }));
  const ev = () => ({ addListener: () => {} });
  const chrome = {
    runtime: { onInstalled: ev(), onStartup: ev(), onMessage: { fns: [], addListener(f) { this.fns.push(f); } }, getManifest: () => manifest, openOptionsPage: () => {}, getPlatformInfo: (cb) => cb && cb({}) },
    contextMenus: { removeAll: (cb) => cb && cb(), create: () => {}, onClicked: ev() },
    action: { onClicked: ev(), setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
    commands: { onCommand: ev() },
    alarms: { create: () => {}, onAlarm: ev() },
    storage: { local, session, onChanged: ev() },
    permissions: { contains: async ({ origins }) => origins.every((o) => granted.includes(o)) },
    tabs: {
      query: async () => allTabs.slice(),
      get: async (id) => { const t = allTabs.find((x) => x.id === id); if (!t) throw new Error('No tab'); return { ...t }; },
      create: async ({ url }) => { const t = { id: nextId++, url, title: 'Shop', status: 'complete', active: true, windowId: 1 }; allTabs.push(t); calls.created.push(url); return { ...t }; },
      update: async (id, o) => { const t = allTabs.find((x) => x.id === id); Object.assign(t, o); return { ...t }; },
      remove: async (id) => { allTabs.splice(allTabs.findIndex((x) => x.id === id), 1); },
      captureVisibleTab: async (win, o) => { calls.captured.push([win, o]); return 'data:image/png;base64,iVBORw0KGgo='; },
      group: () => { calls.grouped++; },
    },
    scripting: {
      executeScript: async ({ target, func, args }) => {
        calls.scripts.push([func.name, target.tabId, args]);
        if (func.name === 'tkSnapshot') return [{ result: { title: 'Shop', url: allTabs.find((x) => x.id === target.tabId).url, snapshot: '- button "Buy" [ref=e1]', refs: [{ ref: 'e1', role: 'button', name: 'Buy' }] } }];
        if (func.name === 'tkAct') return [{ result: { ok: true } }];
        if (func.name === 'tkBar') return [{ result: true }];
        return [{ result: { w: 1000, h: 3000 } }];
      },
    },
  };
  delete chrome.tabs.group; // Firefox: no tab groups API to rely on
  const browser = { ...chrome, runtime: { ...chrome.runtime, getBrowserInfo: async () => ({ name: 'Firefox' }) }, sidebarAction: { open: async () => {}, toggle: async () => {} },
    tabs: { ...chrome.tabs, captureTab: async (id, o) => { calls.captureTab.push([id, o]); return 'data:image/png;base64,iVBORw0KGgo='; } } };
  const fetchFake = async (url, init = {}) => {
    calls.fetches.push([url, init.method || 'GET', init.body || null]);
    if (url.endsWith('/api/browser/connect')) return { status: 200, ok: true, body: { getReader: () => ({ read: () => new Promise(() => {}) }) } };
    return { status: 200, ok: true, json: async () => ({}) };
  };
  const ctx = vm.createContext({ chrome, browser, fetch: fetchFake, URL, AbortController, TextDecoder, setTimeout, clearTimeout, console, Promise });
  for (const f of manifest.background.scripts) vm.runInContext(unzipText(zip, f), ctx, { filename: f });
  return { ctx, chrome, calls, local, session, allTabs };
}

test('Firefox endpoint: picks the content-script driver and works only in tabs it opened or was given', async () => {
  const env = firefoxBackground({ granted: ['https://shop.test/*'], tabs: [{ id: 1, url: 'https://bank.test/account', title: 'My bank', active: true }] });
  const E = env.ctx.TeknikEndpoint;
  assert.ok(E, 'the endpoint loads from the manifest scripts');
  assert.equal(E.browserKind(), 'firefox');
  assert.equal(env.ctx.TeknikPageDriver.kind, 'page');
  const r = await E._exec('browser_open', { url: 'https://shop.test/cart' }, new AbortController().signal);
  assert.equal(r.ok, true);
  assert.deepEqual(env.calls.created, ['https://shop.test/cart']);
  assert.equal(env.calls.grouped, 0, 'no tab groups in Firefox');
  assert.deepEqual(env.session.d.tkOpened, [100]);
  assert.ok(env.calls.scripts.some(([f, id, a]) => f === 'tkBar' && id === 100 && a[0] === true), 'the page bar is shown');
  assert.ok(env.calls.scripts.some(([f, id]) => f === 'tkSnapshot' && id === 100), 'the snapshot comes from the content script');
  assert.equal(r.refs[0].ref, 'e1');
  assert.ok(!env.calls.scripts.some(([, id]) => id === 1), 'the bank tab is never touched');

  await E._exec('browser_click', { ref: 'e1' }, new AbortController().signal);
  assert.deepEqual(env.calls.scripts.filter(([f]) => f === 'tkAct').at(-1).slice(1), [100, ['click', 'e1', null, null]]);
  await E._exec('browser_type', { ref: 'e1', text: 'hi', submit: true }, new AbortController().signal);
  assert.deepEqual(env.calls.scripts.filter(([f]) => f === 'tkAct').at(-1)[2], ['type', 'e1', 'hi', true]);
  await E._exec('browser_scroll', { direction: 'down' }, new AbortController().signal);
  assert.deepEqual(env.calls.scripts.filter(([f]) => f === 'tkAct').at(-1)[2], ['scrollPage', null, 'down', null]);

  const shot = await E._exec('browser_screenshot', {}, new AbortController().signal);
  assert.match(shot.image, /^data:image\/png;base64,/);
  assert.equal(env.calls.captured.length, 1, 'tabs.captureVisibleTab');
  const full = await E._exec('browser_screenshot', { full_page: true }, new AbortController().signal);
  assert.ok(full.image);
  assert.deepEqual(env.calls.captureTab[0], [100, { format: 'png', rect: { x: 0, y: 0, width: 1000, height: 3000 } }], 'a whole page through browser.tabs.captureTab');

  let tabs = await E._exec('browser_tabs', { action: 'list' }, new AbortController().signal);
  assert.deepEqual(tabs.tabs.map((x) => x.url), ['https://shop.test/cart'], 'only tabs Teknik opened');
  await E.shareTab(1);
  tabs = await E._exec('browser_tabs', { action: 'list' }, new AbortController().signal);
  assert.deepEqual(tabs.tabs.map((x) => x.url).sort(), ['https://bank.test/account', 'https://shop.test/cart'], 'a tab the owner shares joins them');

  // A site this browser has not allowed: refused before anything happens, and the side panel is asked to offer Allow.
  await assert.rejects(E._exec('browser_open', { url: 'https://evil.test/', new_tab: true }, new AbortController().signal), (e) => e.code === 'no_site_permission' && e.site === 'evil.test');
  assert.equal(env.calls.created.length, 1);
  assert.equal(env.session.d.tkSiteRequest.host, 'evil.test');
  await assert.rejects(E._exec('browser_open', { url: 'about:config' }, new AbortController().signal), (e) => e.code === 'not_web');
});

test('Firefox endpoint: the page bar Stop posts a stop to Core', async () => {
  const env = firefoxBackground();
  await env.local.set({ browserToken: 'tb_x', browserCore: 'https://core.test', browserOn: true });
  const [onMessage] = env.chrome.runtime.onMessage.fns;
  await new Promise((resolve) => onMessage({ teknik: 'stop' }, { tab: { id: 5 } }, resolve));
  const stop = env.calls.fetches.find(([u, m]) => u === 'https://core.test/api/browser/event' && m === 'POST');
  assert.ok(stop, 'stop sent');
  assert.equal(stop[2], JSON.stringify({ type: 'stop' }));
  // A content script can never share a tab; only the extension's own pages can.
  assert.equal(onMessage({ teknik: 'share', tabId: 5 }, { tab: { id: 5 } }, () => {}), undefined);
});
