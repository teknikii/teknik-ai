'use strict';
// Firefox port: the build makes dist/teknik-firefox.zip with a Firefox manifest, and background.js
// picks sidebarAction (Firefox) or sidePanel (Chrome) by feature detection.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { execFileSync } = require('child_process');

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
