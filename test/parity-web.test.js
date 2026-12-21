'use strict';
// Parity of Teknik in a browser with the desktop app (WP-W1, docs/contracts.md section 42). No browser needed.
//   - packages/features/registry.json: every feature that lives in the app, the Code view or This computer says where
//     the browser version has it (web.status "has", web.where) or why only the desktop app can (web.status
//     "desktop-only", web.reason). A "has" that names a page points at one that exists.
//   - The Code view's adapters: everything the desktop adapter (adapter-tauri.js) gives the Code view, the browser's
//     adapters (adapter-web.js: a linked computer's folder, a folder this browser opened) give too, except what is
//     listed below as desktop-only, with its reason.
//   - The installed web app: its manifest shortcuts (New conversation, Quick ask, Open a project) go to routes the
//     app handles, and Core serves /code/.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const registry = JSON.parse(read('packages/features/registry.json'));
const IN_SCOPE = ['chat', 'code', 'computer'];

// What the desktop adapter has that a browser cannot, and why (shown in the report of this test when it fails).
const ADAPTER_DESKTOP_ONLY = {
  openFolderWindow: 'a second native window for a folder; in a browser, a project opens in a tab',
  openRemote: 'SSH from the desktop app; a browser cannot open SSH connections',
  recentRemotes: 'SSH from the desktop app',
  checkUpdates: 'the desktop app updates itself; a page is the version Teknik Core serves',
  getAutoUpdates: 'as checkUpdates',
  setAutoUpdates: 'as checkUpdates',
};

const plain = (s) => !/[\u2014\u2013]/.test(s) && !/\p{Extended_Pictographic}/u.test(s);

test('every app, Code view and This computer feature says how the browser version has it', () => {
  assert.deepStrictEqual(registry.enums.web, ['has', 'desktop-only']);
  const problems = [];
  for (const f of registry.features) {
    const scoped = (f.lives || []).some((l) => IN_SCOPE.includes(l));
    if (!scoped) { if (f.web) problems.push(`${f.id}: web only for features in ${IN_SCOPE.join(', ')}`); continue; }
    const w = f.web;
    if (!w || typeof w !== 'object') { problems.push(`${f.id}: no web entry`); continue; }
    if (!registry.enums.web.includes(w.status)) problems.push(`${f.id}: web.status ${w.status}`);
    if (w.status === 'has' && !(typeof w.where === 'string' && w.where.length >= 1)) problems.push(`${f.id}: has, but no where`);
    if (w.status === 'desktop-only' && !(typeof w.reason === 'string' && w.reason.length >= 20)) problems.push(`${f.id}: desktop-only needs a real reason`);
    const text = w.where || w.reason || '';
    if (!plain(text)) problems.push(`${f.id}: no em dashes or emojis in web text`);
    if (Object.keys(w).some((k) => !['status', 'where', 'reason'].includes(k))) problems.push(`${f.id}: unknown web keys`);
  }
  assert.deepStrictEqual(problems, []);
});

test('the browser version reaches the desktop app on the Code view and computers', () => {
  // The Code view itself, files, search, git, the terminal, the coding agent, computers and their models: these are
  // the owner's "match the desktop" list, so none of them may be desktop-only.
  const must = ['code.open-folder', 'code.file-tree', 'code.editor', 'code.search', 'code.palette', 'code.terminal', 'code.git', 'code.ai-panel',
    'code.settings', 'projects.manage', 'approvals.thread', 'settings.computers', 'computer.models', 'computer.files', 'computer.run', 'computer.sessions', 'live.watch', 'web.pwa'];
  const byId = new Map(registry.features.map((f) => [f.id, f]));
  for (const id of must) assert.strictEqual(byId.get(id).web.status, 'has', `${id} must work in a browser`);
  const has = registry.features.filter((f) => f.web && f.web.status === 'has').length;
  const only = registry.features.filter((f) => f.web && f.web.status === 'desktop-only').length;
  assert.ok(has > only * 2, `most features work in a browser (${has} has, ${only} desktop-only)`);
});

test('a "has" that names a page points at a page that exists', () => {
  const app = read('app/app.js');
  const route = app.match(/function routeFromLocation\([^)]*\)\s*\{([\s\S]*?)\n\}/)[1];
  const pages = new Set([...route.matchAll(/\^\\\/([a-z][a-z0-9-]*)/g)].map((m) => m[1]));
  pages.add('code'); // served by core/static.js
  pages.add('manifest.webmanifest');
  for (const f of registry.features) {
    if (!f.web || f.web.status !== 'has') continue;
    for (const m of f.web.where.matchAll(/(?:^|[\s(])\/([a-z][a-z0-9.-]*)/g)) assert.ok(pages.has(m[1]), `${f.id}: /${m[1]} is not a page`);
  }
});

// The property names at the top of the object an adapter factory returns (4-space indent in these files).
function adapterKeys(src, fn) {
  const start = src.indexOf(`function ${fn}(`);
  assert.ok(start >= 0, `${fn} not found`);
  const rest = src.slice(start, src.indexOf('\n}\n', start) + 2);
  const m0 = /\n {2}(?:return|const adapter =) \{/.exec(rest);
  assert.ok(m0, `${fn} returns no object`);
  const ret = m0.index;
  const end = rest.indexOf('\n  };', ret);
  const body = rest.slice(ret, end);
  const keys = new Set();
  for (const m of body.matchAll(/^ {4}(?:async |get )?([A-Za-z_$][\w$]*)\s*[:(,]/gm)) keys.add(m[1]);
  for (const m of body.matchAll(/^ {4}([A-Za-z_$][\w$]*)(?:, [A-Za-z_$][\w$]*)+,?$/gm)) for (const k of m[0].split(',')) if (k.trim()) keys.add(k.trim());
  if (/^ {4}\.\.\.webCommon\(\)/m.test(body)) for (const k of adapterKeys(src, 'webCommon')) keys.add(k);
  return keys;
}

test('the browser adapters give the Code view what the desktop adapter does', () => {
  const tauri = adapterKeys(read('desktop/code/src/adapter-tauri.js'), 'createTauriAdapter');
  const web = read('desktop/code/src/adapter-web.js');
  assert.ok(tauri.size >= 15, `read the desktop adapter (${[...tauri]})`);
  for (const fn of ['createComputerAdapter', 'createBrowserAdapter']) {
    const keys = adapterKeys(web, fn);
    const missing = [...tauri].filter((k) => k !== 'kind' && !keys.has(k) && !ADAPTER_DESKTOP_ONLY[k]);
    assert.deepStrictEqual(missing, [], `${fn} lacks what the desktop adapter has`);
  }
  // A linked computer's folder runs the coding agent there; a folder in this browser says why it has none.
  assert.match(web, /agent: info\.sessions \? createLiveAgent\(/);
  assert.match(web, /agentMissing: 'The coding agent runs programs, which a browser cannot\./);
  // Every desktop-only entry is something the desktop adapter really has (no stale excuses).
  for (const k of Object.keys(ADAPTER_DESKTOP_ONLY)) assert.ok(tauri.has(k), `${k} is not in the desktop adapter any more`);
});

test('the installed web app: shortcuts go to routes the app handles, and Core serves /code/', () => {
  const m = JSON.parse(read('app/manifest.webmanifest'));
  assert.deepStrictEqual(m.shortcuts.map((s) => [s.name, s.url]), [['New conversation', '/'], ['Quick ask', '/?do=ask'], ['Open a project', '/?do=project']]);
  const app = read('app/app.js');
  assert.match(app, /\[\?&\]do=\(ask\|project\)/, 'the app reads ?do=');
  assert.match(app, /function webShortcut\(what\)/);
  const stat = read('core/static.js');
  assert.match(stat, /pathname === '\/code' \|\| pathname\.startsWith\('\/code\/'\)/);
  // The service worker keeps the new browser modules for offline starts.
  const sw = read('app/sw.js');
  for (const f of ['/js/web-projects.js', '/js/web-os.js', '/js/mobile.js']) assert.ok(sw.includes(`'${f}'`), `${f} in the service worker shell`);
  for (const f of ['app/js/web-projects.js', 'app/js/web-os.js', 'desktop/code/fold.css']) assert.ok(fs.existsSync(path.join(ROOT, f)), f);
});
