'use strict';
// WP-D7: the farewell builds of Teknik Code and Teknik Core hand over to Teknik (docs/plans/one-app.md 4.8).
// - hand-off JSON shapes (test/fixtures/handoff-{editor,core}.json, the same fixtures the Rust tests in
//   editor/src-tauri/src/farewell.rs, core-app/src-tauri/src/farewell.rs and desktop/src-tauri/src/migrate.rs use)
// - the Code view's hand-off builder keeps keys out of the file, and the banner only shows in the farewell build
// - Teknik's browser-side import script (desktop/src-tauri/src/migrate_apply.js)
// - the old Core dashboard's banner, "Move to Teknik" and the moved page (Chromium, skipped without it)
// - import once and adopting the Core data folder without copying are cargo tests in migrate.rs (CI runs them);
//   here the source is checked so those guarantees cannot quietly go away.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const http = require('http');
const { pathToFileURL } = require('url');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const EDITOR = JSON.parse(read('test/fixtures/handoff-editor.json'));
const CORE = JSON.parse(read('test/fixtures/handoff-core.json'));
const SECRET = /\b(tk_|tke_|tkn_|sk-|hf_)[A-Za-z0-9_-]+/;
const PW = process.env.PLAYWRIGHT_CORE || '/tmp/claude-1001/-srv/3a895e85-f957-5a6e-a91d-0afd13916c91/scratchpad/appvendor/node_modules/playwright-core';
const CHROME = process.env.CHROMIUM || '/usr/bin/chromium';
const noBrowser = !fs.existsSync(PW) || !fs.existsSync(CHROME) ? 'playwright-core or chromium not found' : false;

// Node reads desktop/code as CommonJS; farewell.js imports nothing, so a copy with the .mjs extension loads as is.
let farewellMod = null;
const farewellJs = () => {
  if (!farewellMod) {
    const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'tk-farewell-'));
    const f = path.join(dir, 'farewell.mjs');
    fs.writeFileSync(f, read('desktop/code/src/farewell.js'));
    farewellMod = import(pathToFileURL(f).href).finally(() => fs.rmSync(dir, { recursive: true, force: true }));
  }
  return farewellMod;
};

/* ------------------------------ shapes ------------------------------ */

test('editor hand-off shape: settings, recent folders, own AI without keys, Core address, keys by reference', () => {
  assert.deepStrictEqual(Object.keys(EDITOR).sort(), ['app_version', 'core', 'format', 'from', 'own_ai', 'recent_folders', 'schema', 'secrets', 'settings', 'updates', 'written_at']);
  assert.strictEqual(EDITOR.format, 'teknik-handoff');
  assert.strictEqual(EDITOR.schema, 1);
  assert.strictEqual(EDITOR.from, 'sh.teknik.code');
  assert.ok(Array.isArray(EDITOR.recent_folders) && EDITOR.recent_folders.every((p) => typeof p === 'string'));
  assert.ok(EDITOR.settings.ai && EDITOR.settings.editor);
  assert.strictEqual(EDITOR.settings.recent, undefined, 'the recent list travels as recent_folders');
  for (const p of EDITOR.own_ai.providers) assert.strictEqual(p.apiKey, undefined, 'no provider key in the file');
  assert.deepStrictEqual(EDITOR.secrets, { file: 'credentials.json', sections: ['code', 'own_ai_keys'] });
  assert.doesNotMatch(JSON.stringify(EDITOR), SECRET);
});

test('Core hand-off shape: facts and a folder path, never a token or key', () => {
  assert.deepStrictEqual(Object.keys(CORE).sort(), ['app_version', 'autostart', 'data_dir', 'format', 'from', 'mode', 'moved', 'moved_at', 'port', 'schema', 'updates', 'written_at']);
  assert.strictEqual(CORE.from, 'sh.teknik.core');
  assert.ok(path.isAbsolute(CORE.data_dir));
  assert.ok(['local', 'attach', null].includes(CORE.mode));
  assert.ok(Number.isInteger(CORE.port) && CORE.port > 0 && CORE.port < 65536);
  assert.strictEqual(typeof CORE.autostart, 'boolean');
  assert.strictEqual(typeof CORE.moved, 'boolean');
  assert.doesNotMatch(JSON.stringify(CORE), SECRET);
});

test('the Rust writers and the importer use the shared fixtures and the same file names', () => {
  const ed = read('editor/src-tauri/src/farewell.rs');
  const core = read('core-app/src-tauri/src/farewell.rs');
  const mig = read('desktop/src-tauri/src/migrate.rs');
  for (const src of [ed, core]) {
    assert.match(src, /pub const HANDOFF: &str = "handoff\.json";/);
    assert.match(src, /"format": "teknik-handoff",\s*"schema": 1,/);
    assert.match(src, /opts\.mode\(0o600\)/, 'the hand-off is written with mode 600');
  }
  assert.match(ed, /include_str!\("\.\.\/\.\.\/\.\.\/test\/fixtures\/handoff-editor\.json"\)/);
  assert.match(core, /include_str!\("\.\.\/\.\.\/\.\.\/test\/fixtures\/handoff-core\.json"\)/);
  assert.match(mig, /handoff-editor\.json/); assert.match(mig, /handoff-core\.json/);
  assert.match(mig, /pub const OLD_EDITOR_ID: &str = "sh\.teknik\.code";/);
  assert.match(mig, /pub const OLD_CORE_ID: &str = "sh\.teknik\.core";/);
  // The editor's window identity is the identifier the importer looks for.
  assert.match(read('editor/src-tauri/tauri.conf.json'), /"identifier": "sh\.teknik\.code"/);
  assert.match(read('core-app/src-tauri/tauri.conf.json'), /"identifier": "sh\.teknik\.core"/);
});

/* ------------------------------ import once, adopt without copying (guards on the Rust source) ------------------------------ */

test('migrate.rs imports each part once and adopts the Core folder by path only', () => {
  const mig = read('desktop/src-tauri/src/migrate.rs');
  const code = mig.slice(0, mig.indexOf('#[cfg(test)]'));
  assert.match(code, /if !state\.contains_key\("editor"\)/);
  assert.match(code, /if !state\.contains_key\("core"\)/);
  assert.match(code, /pub const IMPORTED: &str = "imported\.json";/);
  assert.doesNotMatch(code, /fs::copy|copy_dir|fs_extra|remove_dir|remove_file|hard_link/, 'nothing is copied, moved or deleted');
  // The only rename is the atomic write of our own small JSON files.
  assert.deepStrictEqual([...code.matchAll(/fs::rename\(([^)]*)\)/g)].map((m) => m[1]), ['&tmp, path']);
  assert.match(code, /v\.insert\("dataDir"\.into\(\)/, 'the folder is stored as dataDir in core-here.json');
  // The cargo tests that cover it are there.
  for (const name of ['import_happens_once', 'core_folder_is_adopted_in_place_without_copying', 'autostart_off_stays_off', 'core_waits_for_move_and_keeps_teknik_own', 'old_app_still_running_is_not_turned_on', 'editor_import_merges_recent_and_sign_in']) {
    assert.match(mig, new RegExp(`fn ${name}\\(`), name);
  }
  // Hooked in: once at start (before the main window), and on the main window's page loads.
  const lib = read('desktop/src-tauri/src/lib.rs');
  assert.ok(lib.indexOf('migrate::run(app.handle())') > 0 && lib.indexOf('migrate::run(app.handle())') < lib.indexOf('native::main_window('));
  assert.match(read('desktop/src-tauri/src/native.rs'), /crate::migrate::on_page_load\(&w\)/);
});

/* ------------------------------ the Code view's side of the hand-off ------------------------------ */

test('buildEditorHandoff keeps keys out of the hand-off and returns them apart', async () => {
  const { buildEditorHandoff } = await farewellJs();
  const settings = { ai: { mode: 'own', providerId: 'p1', model: 'm', coreUrl: '', coreKey: 'tk_old', apiKey: 'sk-old' }, editor: { fontSize: 13 }, lsp: false, servers: {}, recent: ['/home/me/a', '', 5, '/home/me/b'] };
  const shared = { providers: [{ id: 'p1', name: 'Mine', baseUrl: 'https://ai.example.net/v1', apiKey: 'sk-live', model: 'm' }, { id: 'p2', name: 'Local', baseUrl: 'http://127.0.0.1:8080/v1', apiKey: '' }], activeProvider: 'p1', settings: { tools: true } };
  const before = JSON.stringify(shared);
  const { handoff, providerKeys } = buildEditorHandoff({ settings, shared });
  assert.deepStrictEqual(Object.keys(handoff).sort(), ['own_ai', 'recent_folders', 'settings']);
  for (const k of Object.keys(handoff)) assert.ok(k in EDITOR, `${k} is a field of the hand-off file`);
  assert.deepStrictEqual(handoff.recent_folders, ['/home/me/a', '/home/me/b']);
  assert.strictEqual(handoff.settings.recent, undefined);
  assert.doesNotMatch(JSON.stringify(handoff), SECRET);
  assert.deepStrictEqual(providerKeys, { p1: 'sk-live' });
  assert.strictEqual(handoff.own_ai.providers.length, 2);
  assert.strictEqual(JSON.stringify(shared), before, 'the live config is not changed');
  assert.strictEqual(buildEditorHandoff({ settings: {}, shared: { providers: [] } }).handoff.own_ai, null);
});

// A small stand-in for the DOM, enough for the banner.
function fakeDoc() {
  const mk = (tag) => {
    const n = { tag, children: [], attrs: {}, style: {}, listeners: {}, textContent: '', parent: null, disabled: false };
    n.setAttribute = (k, v) => { n.attrs[k] = v; };
    n.append = (...kids) => { for (const k of kids) { k.parent = n; n.children.push(k); } };
    n.addEventListener = (ev, fn) => { n.listeners[ev] = fn; };
    n.remove = () => { if (n.parent) n.parent.children = n.parent.children.filter((c) => c !== n); n.parent = null; };
    n.click = () => n.listeners.click && n.listeners.click({ preventDefault() {} });
    return n;
  };
  const body = mk('body');
  const all = (n) => [n, ...n.children.flatMap(all)];
  return { createElement: mk, body, find: (text) => all(body).find((n) => n.textContent === text) };
}

test('the banner shows only in the farewell build: Move to Teknik, Download Teknik, Not now', async () => {
  const { startFarewell } = await farewellJs();
  const calls = [];
  const invoke = async (cmd, args) => { calls.push([cmd, args]); return cmd === 'farewell_info' ? { download_url: 'https://github.com/someone/fork/releases/latest', dismissed: false } : null; };
  const getSettings = () => ({ ai: { mode: 'core', coreUrl: 'https://core.example.net' }, editor: {}, recent: ['/p'] });
  const loadShared = () => ({ providers: [{ id: 'x1', apiKey: 'sk-1', baseUrl: 'https://ai.example.net/v1' }], activeProvider: 'x1', settings: {} });

  // Teknik's own Code view: nothing happens.
  global.window = {};
  let doc = fakeDoc();
  assert.strictEqual(await startFarewell({ invoke, getSettings, loadShared, doc }), null);
  assert.strictEqual(calls.length, 0);

  // The farewell build.
  global.window = { __teknikFarewell: { app: 'code' } };
  doc = fakeDoc();
  const box = await startFarewell({ invoke, getSettings, loadShared, doc });
  assert.ok(box && doc.body.children.includes(box));
  const [cmd, args] = calls[0];
  assert.strictEqual(cmd, 'farewell_handoff', 'the hand-off is written at start');
  assert.doesNotMatch(JSON.stringify(args.handoff), SECRET);
  assert.deepStrictEqual(args.providerKeys, { x1: 'sk-1' });
  assert.ok(doc.find('Teknik Code is now part of Teknik'));
  const link = doc.find('Download Teknik');
  assert.strictEqual(link.href, 'https://github.com/someone/fork/releases/latest');
  calls.length = 0;
  await doc.find('Move to Teknik').click();
  await new Promise((r) => setImmediate(r));
  assert.deepStrictEqual(calls.map((c) => c[0]), ['farewell_handoff', 'farewell_open_download']);
  calls.length = 0;
  doc.find('Not now').click();
  assert.ok(!doc.body.children.includes(box));
  assert.deepStrictEqual(calls.map((c) => c[0]), ['farewell_dismiss']);

  // No update feed: no link. Dismissed: no banner, but the hand-off is still refreshed.
  const noFeed = async (c) => (c === 'farewell_info' ? { download_url: null, dismissed: false } : null);
  doc = fakeDoc();
  await startFarewell({ invoke: noFeed, getSettings, loadShared, doc });
  assert.ok(doc.find('Move to Teknik'));
  assert.strictEqual(doc.find('Download Teknik'), undefined);
  calls.length = 0;
  doc = fakeDoc();
  const dismissed = async (c, a) => { calls.push([c, a]); return c === 'farewell_info' ? { download_url: null, dismissed: true } : null; };
  assert.strictEqual(await startFarewell({ invoke: dismissed, getSettings, loadShared, doc }), null);
  assert.strictEqual(doc.body.children.length, 0);
  assert.deepStrictEqual(calls.map((c) => c[0]), ['farewell_handoff', 'farewell_info']);
  delete global.window;
});

test('the Code view hooks the farewell only behind the farewell flag, and opens folders in place there', () => {
  const main = read('desktop/code/src/main.js');
  assert.match(main, /if \(isFarewell\(\)\) delete adapter\.openFolderWindow;/);
  assert.match(main, /if \(isFarewell\(\)\) aiReady\.then\(\(\) => startFarewell\(/);
  const lib = read('editor/src-tauri/src/lib.rs');
  assert.match(lib, /\.initialization_script\(farewell::INIT_SCRIPT\)/);
  assert.match(read('editor/src-tauri/src/farewell.rs'), /window\.__teknikFarewell=Object\.freeze/);
  // The desktop app never sets the flag.
  for (const f of ['desktop/src-tauri/src/lib.rs', 'desktop/src-tauri/src/native.rs', 'desktop/src-tauri/src/code/mod.rs', 'desktop/shim/teknik-native.js']) {
    assert.doesNotMatch(read(f), /__teknikFarewell/, f);
  }
});

/* ------------------------------ Teknik's browser-side import ------------------------------ */

function runApply(origin, pathname, store, payload) {
  const APPLY = read('desktop/src-tauri/src/migrate_apply.js');
  let reloaded = false;
  const { protocol, hostname } = new URL(origin + pathname);
  const localStorage = { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); } };
  const window = { location: { protocol, hostname, pathname, reload: () => { reloaded = true; } }, localStorage };
  // The same composition Rust makes in apply_script: (<file>)(<json>);
  const result = vm.runInNewContext(`(${APPLY})(${JSON.stringify(payload)});`, { window, JSON });
  return { result, reloaded };
}

test('browser import: on the bundled origin it fills an empty chat app and Code view, and reloads the chat page', () => {
  const payload = { code_settings: { ai: { mode: 'own' }, editor: { fontSize: 16 }, recent: ['/p'] }, own_ai: { providers: [{ id: 'p1', apiKey: 'sk-1' }], activeProvider: 'p1', settings: {} } };
  for (const origin of ['tauri://localhost', 'http://tauri.localhost', 'https://tauri.localhost']) {
    const store = {};
    const r = runApply(origin, '/index.html', store, payload);
    assert.strictEqual(r.result, true);
    assert.strictEqual(r.reloaded, true);
    assert.deepStrictEqual(JSON.parse(store['teknik.local.v1']), payload.own_ai);
    assert.deepStrictEqual(JSON.parse(store['teknik.code.settings']), payload.code_settings);
  }
  const store = {};
  assert.strictEqual(runApply('tauri://localhost', '/connect.html', store, payload).reloaded, false, 'the start page is not reloaded');
});

test('browser import: never replaces what Teknik already has, and does nothing on a remote origin', () => {
  const payload = { code_settings: { editor: { fontSize: 16 } }, own_ai: { providers: [{ id: 'p1', apiKey: 'sk-1' }] } };
  const mine = { 'teknik.local.v1': JSON.stringify({ providers: [{ id: 'mine' }] }), 'teknik.code.settings': '{"editor":{"fontSize":12}}' };
  const store = { ...mine };
  const r = runApply('tauri://localhost', '/index.html', store, payload);
  assert.strictEqual(r.reloaded, false);
  assert.deepStrictEqual(store, mine);
  // An empty provider list counts as none.
  const empty = { 'teknik.local.v1': JSON.stringify({ providers: [], activeProvider: null }) };
  runApply('tauri://localhost', '/connect.html', empty, payload);
  assert.strictEqual(JSON.parse(empty['teknik.local.v1']).providers[0].id, 'p1');
  for (const origin of ['https://core.example.net', 'http://tauri.localhost.evil.example', 'tauri://evil']) {
    const s = {};
    const out = runApply(origin, '/index.html', s, payload);
    assert.strictEqual(out.result, false, origin);
    assert.deepStrictEqual(s, {}, origin);
  }
});

/* ------------------------------ the old Core dashboard (Chromium) ------------------------------ */

function serveComputer() {
  const dir = path.join(ROOT, 'desktop', 'computer');
  const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };
  return http.createServer((req, res) => {
    const f = path.join(dir, new URL(req.url, 'http://x').pathname.replace(/^\/+(computer\/)?/, '') || 'index.html');
    if (!f.startsWith(dir) || !fs.existsSync(f)) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-type': types[path.extname(f)] || 'application/octet-stream' }); fs.createReadStream(f).pipe(res);
  });
}

async function dashboard(browser, port, urlPath, answer) {
  const ctx = await browser.newContext({ viewport: { width: 1100, height: 800 } });
  const calls = [];
  await ctx.exposeFunction('__inv', (cmd) => { calls.push(cmd); const v = answer(cmd); return v === undefined ? null : v; });
  await ctx.addInitScript(() => { window.__TAURI__ = { core: { invoke: (cmd, args) => window.__inv(cmd, args || null).then((r) => (r && r.__error ? Promise.reject(r.__error) : r)) } }; });
  const p = await ctx.newPage();
  const errors = []; p.on('pageerror', (e) => errors.push(e.message));
  await p.goto(`http://127.0.0.1:${port}${urlPath}`);
  return { p, ctx, calls, errors };
}

test('old Core dashboard: banner with Move to Teknik and the download link; moved page; nothing in Teknik', { skip: noBrowser }, async () => {
  const { chromium } = require(PW);
  const server = serveComputer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
  try {
    // Before the move: the banner above the normal dashboard (the runtime here reports a start error).
    let moved = false;
    const answer = (cmd) => {
      if (cmd === 'farewell_info') return { download_url: 'https://github.com/someone/fork/releases/latest', moved };
      if (cmd === 'farewell_move') { moved = true; return true; }
      if (cmd === 'runtime_info') return { __error: 'fatal: test runtime is off' };
      if (cmd === 'runtime_log') return [];
      return null;
    };
    let d = await dashboard(browser, port, '/index.html', answer);
    await d.p.waitForSelector('[data-farewell="banner"]');
    assert.match(await d.p.textContent('[data-farewell="banner"]'), /Teknik Core is now part of Teknik/);
    await d.p.waitForSelector('text=Teknik Core could not start');
    await d.p.click('[data-farewell="banner"] >> text=Download Teknik');
    await d.p.click('text=Move to Teknik');
    await d.p.waitForSelector('text=Moving to Teknik. Open Teknik once it is installed.');
    assert.ok(d.calls.includes('farewell_open_download') && d.calls.includes('farewell_move'));
    assert.deepStrictEqual(d.errors, []);
    await d.ctx.close();

    // After the move: the runtime is not asked for; the page says where Teknik Core went.
    d = await dashboard(browser, port, '/index.html', answer);
    await d.p.waitForSelector('[data-farewell="moved"]');
    assert.match(await d.p.textContent('#main'), /Teknik Core has moved to Teknik/);
    assert.ok(!d.calls.includes('runtime_info'), 'the runtime is not waited for');
    await d.p.click('text=Keep using it here');
    assert.ok(d.calls.includes('farewell_stay'));
    await d.ctx.close();

    // No update feed: no download button.
    d = await dashboard(browser, port, '/index.html', (cmd) => (cmd === 'farewell_info' ? { download_url: null, moved: true } : null));
    await d.p.waitForSelector('[data-farewell="moved"]');
    assert.strictEqual(await d.p.$('text=Download Teknik'), null);
    await d.ctx.close();

    // Teknik's own computer window never asks for the farewell.
    d = await dashboard(browser, port, '/computer/index.html', (cmd) => (cmd === 'core_here_status' ? { supported: true, on: false, phase: 'off' } : cmd === 'core_here_info' ? { __error: 'off' } : null));
    await d.p.waitForSelector('[data-core-here="off"]');
    assert.ok(!d.calls.some((c) => c.startsWith('farewell_')));
    assert.strictEqual(await d.p.$('[data-farewell]'), null);
    await d.ctx.close();
  } finally {
    await browser.close();
    server.close();
  }
});
