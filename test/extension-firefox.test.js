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
  assert.deepEqual(m.background, { scripts: ['background.js'] });
  assert.equal(m.sidebar_action.default_panel, 'sidepanel.html');
  assert.equal(m.side_panel, undefined);
  assert.ok(!m.permissions.includes('sidePanel'));
  assert.equal(m.minimum_chrome_version, undefined);
  assert.equal(m.browser_specific_settings.gecko.id, 'teknik@teknik.sh');
  const files = execFileSync('unzip', ['-Z1', zip], { encoding: 'utf8' }).split('\n');
  assert.ok(!files.some((f) => f.startsWith('dev/')), 'no dev files');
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
      runtime: { getManifest: () => manifest },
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
    assert.equal(link.name, 'Teknik for Firefox');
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
  } finally {
    core.closeAllConnections?.(); core.close();
    await auth.stopRevokeListener().catch(() => {});
    await db.pool.end();
  }
});
