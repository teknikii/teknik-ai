'use strict';
// WP-M1: Teknik on phones and foldables (app/js/mobile.js, app/mobile.css, desktop/scripts/android-setup.mjs,
// desktop/mobile/android/MainActivity.kt).
// 1. Window size classes and the hinge, as pure functions.
// 2. The Android project setup: no activity restart on fold, unfold, split screen or rotation; resizable; Share to
//    Teknik; WindowManager for the hinge; the activity's message channel is top-frame only.
// 3. Chromium with the Android app's user agent and shim: the phone layout at 390x844 and 412x915 (no desktop window
//    controls, drawer, Back closes the drawer without re-routing, touch sizes, read first in a computer's files).
// 4. Folded and unfolded sizes (344x882, 412x915, 673x841, 884x1104, 1812x2176 at 2.625): compact is the drawer,
//    medium and expanded keep the sidebar.
// 5. Folding and unfolding mid-session: no reload, the draft, the open conversation and the reading position stay.
// 6. The hinge: book and tabletop postures from the Viewport Segments API and from the Android app, and Share to
//    Teknik through the Android app's channel.
// Screenshots go to $M1_SHOTS when it is set.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { pathToFileURL } = require('url');

const ROOT = path.join(__dirname, '..');
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), 'utf8');
const PW = process.env.PLAYWRIGHT_CORE || '/tmp/claude-1001/-srv/3a895e85-f957-5a6e-a91d-0afd13916c91/scratchpad/appvendor/node_modules/playwright-core';
const CHROME = process.env.CHROMIUM || '/usr/bin/chromium';
const have = fs.existsSync(PW) && fs.existsSync(CHROME);
const SHOTS = process.env.M1_SHOTS || '';
const SHIM = read('desktop', 'shim', 'teknik-native.js');
const PLACEHOLDER = '/*TEKNIK_NATIVE_INIT*/null';
// What the Android app's Rust side puts in the shim (native.rs init on a phone: no Code view, no frame, no os).
const ANDROID_INIT = { version: '0.10.0', features: { code: false, coreHere: false, coreHereOn: false }, recentFolders: [], codeCore: null };
const ANDROID_UA = 'Mozilla/5.0 (Linux; Android 15; Pixel 9 Pro Fold) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Mobile Safari/537.36';
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

// app/ is ES modules in a CommonJS package: load a copy as .mjs.
const os = require('os');
const load = (rel) => {
  if (rel.endsWith('.mjs')) return import(pathToFileURL(path.join(ROOT, rel)).href);
  const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-m1-')), path.basename(rel).replace(/\.js$/, '.mjs'));
  fs.writeFileSync(tmp, read(rel));
  return import(pathToFileURL(tmp).href);
};

/* ------------------------------ 1. pure ------------------------------ */

test('window size classes and the hinge', async () => {
  const m = await load('app/js/mobile.js');
  assert.deepEqual([344, 390, 412, 599, 600, 673, 839, 840, 884, 1280].map(m.sizeClass),
    ['compact', 'compact', 'compact', 'compact', 'medium', 'medium', 'medium', 'expanded', 'expanded', 'expanded']);
  // The Android app's hinge (CSS pixels of the page).
  const v = { orientation: 'vertical', state: 'flat', separating: true, x: 430, y: 0, width: 24, height: 1104 };
  assert.deepEqual(m.foldFrom({ native: v, width: 884, height: 1104 }), { posture: 'book', start: 430, end: 454 });
  assert.deepEqual(m.foldFrom({ native: { ...v, orientation: 'horizontal', state: 'half-opened', separating: false, x: 0, y: 420, width: 1104, height: 0 }, width: 1104, height: 884 }),
    { posture: 'tabletop', start: 420, end: 420 });
  assert.equal(m.foldFrom({ native: { ...v, separating: false, state: 'flat' }, width: 884, height: 1104 }), null, 'a flat fold that does not split the screen is no hinge');
  assert.equal(m.foldFrom({ native: { ...v, x: 900 }, width: 884, height: 1104 }), null, 'outside the page');
  assert.equal(m.foldFrom({ native: 'x', width: 884, height: 1104 }), null);
  // The browser's viewport segments.
  assert.deepEqual(m.foldFrom({ segments: [{ left: 0, top: 0, right: 432, bottom: 1104 }, { left: 452, top: 0, right: 884, bottom: 1104 }] }), { posture: 'book', start: 432, end: 452 });
  assert.deepEqual(m.foldFrom({ segments: [{ left: 0, top: 0, right: 1104, bottom: 420 }, { left: 0, top: 444, right: 1104, bottom: 884 }] }), { posture: 'tabletop', start: 420, end: 444 });
  assert.equal(m.foldFrom({ segments: [{ left: 0, top: 0, right: 884, bottom: 1104 }] }), null);
  assert.equal(m.foldFrom({ segments: [{ left: 0 }, { left: 1 }] }), null);
  // Shared items: subject, text and files.
  assert.deepEqual(m.shareParts({ subject: 'A page', text: 'https://example.com/a', files: [{ name: 'x' }, null] }), { text: 'A page\n\nhttps://example.com/a', files: [{ name: 'x' }] });
  assert.deepEqual(m.shareParts({ subject: 'https://e.com', text: 'see https://e.com' }), { text: 'see https://e.com', files: [] }, 'no subject twice');
});

/* ------------------------------ 2. the Android project ------------------------------ */

const GENERATED_MANIFEST = `<?xml version="1.0" encoding="utf-8"?>
<manifest xmlns:android="http://schemas.android.com/apk/res/android">
    <uses-permission android:name="android.permission.INTERNET" />
    <application
        android:icon="@mipmap/ic_launcher"
        android:label="@string/app_name"
        android:theme="@style/Theme.teknik"
        android:usesCleartextTraffic="\${usesCleartextTraffic}">
        <activity
            android:configChanges="orientation|keyboardHidden|keyboard|screenSize|locale|smallestScreenSize|screenLayout|uiMode"
            android:launchMode="singleTask"
            android:screenOrientation="portrait"
            android:label="@string/main_activity_title"
            android:name=".MainActivity"
            android:exported="true">
            <intent-filter>
                <action android:name="android.intent.action.MAIN" />
                <category android:name="android.intent.category.LAUNCHER" />
            </intent-filter>
        </activity>
    </application>
</manifest>
`;

test('Android setup: folding never restarts the activity, resizable, Share to Teknik, the hinge', async () => {
  const s = await load('desktop/scripts/android-setup.mjs');
  const xml = s.manifest(GENERATED_MANIFEST);
  assert.equal(s.manifest(xml), xml, 'running it twice changes nothing');
  const act = xml.match(/<activity\b[^>]*>/)[0];
  const changes = act.match(/android:configChanges="([^"]*)"/)[1].split('|');
  for (const c of ['screenSize', 'smallestScreenSize', 'screenLayout', 'orientation', 'density', 'uiMode', 'keyboardHidden']) assert.ok(changes.includes(c), `configChanges has ${c}`);
  assert.match(act, /android:resizeableActivity="true"/);
  assert.doesNotMatch(xml, /screenOrientation/, 'no orientation lock');
  assert.match(xml.match(/<application\b[^>]*>/)[0], /android:resizeableActivity="true"/);
  // The app must not depend on Play Services: EmojiCompat start-up is removed (the emulator showed DEPENDENCY DIED).
  assert.match(xml, /androidx\.emoji2\.text\.EmojiCompatInitializer" tools:node="remove"/);
  assert.match(xml, /xmlns:tools="http:\/\/schemas\.android\.com\/tools"/);
  const inside = xml.slice(xml.indexOf(act), xml.indexOf('</activity>'));
  for (const a of ['android.intent.action.SEND', 'android.intent.action.SEND_MULTIPLE']) assert.ok(inside.includes(`<action android:name="${a}" />`), a);
  assert.match(inside, /<data android:mimeType="text\/\*" \/>/); assert.match(inside, /<data android:mimeType="image\/\*" \/>/);
  assert.match(inside, /android.intent.category.LAUNCHER/, 'the launcher entry stays');
  for (const p of ['RECORD_AUDIO', 'MODIFY_AUDIO_SETTINGS', 'POST_NOTIFICATIONS']) assert.match(xml, new RegExp(`android.permission.${p}`));

  const kts = 'android {\n}\ndependencies {\n    implementation("androidx.webkit:webkit:1.14.0")\n}\n';
  const k2 = s.gradle(kts);
  for (const l of s.WINDOW_LIBS) assert.equal(k2.split(l).length, 2, l);
  assert.equal(s.gradle(k2), k2);

  const kt = s.activity('package sh.teknik.app\n\nclass MainActivity : TauriActivity() {}\n');
  assert.match(kt, /^package sh\.teknik\.app$/m);
  assert.doesNotMatch(kt, /__PACKAGE__/);
  assert.match(kt, /class MainActivity : TauriActivity\(\)/);
  assert.match(kt, /enableEdgeToEdge\(\)/);
  assert.match(kt, /setOnApplyWindowInsetsListener/); assert.match(kt, /WindowInsetsCompat\.Type\.ime\(\)/); assert.match(kt, /displayCutout\(\)/);
  assert.match(kt, /WindowInfoTracker\.getOrCreate/); assert.match(kt, /FoldingFeature/);
  assert.match(kt, /addWebMessageListener\(webView, "teknikAndroid"/);
  assert.match(kt, /if \(isMainFrame\)/, 'only the top frame talks to the activity');
  assert.doesNotMatch(kt, /addJavascriptInterface|evaluateJavascript/, 'no object for every frame, no script into the page');
  assert.match(kt, /Intent\.ACTION_SEND_MULTIPLE/);
  // Notifications: only when the app is not in front and allowed; a tap opens a path inside the app, nothing else.
  assert.match(kt, /if \(inFront \|\| notifyState\(\) != "granted"\) return/);
  assert.match(kt, /Manifest\.permission\.POST_NOTIFICATIONS/);
  assert.match(kt, /setSupportZoom\(false\)/, 'an app: no pinch zoom'); assert.match(kt, /builtInZoomControls = false/);
  assert.match(kt, /PendingIntent\.FLAG_IMMUTABLE/);
  assert.equal((kt.match(/startsWith\("\/"\) && !it\.startsWith\("\/\/"\)|!path\.startsWith\("\/"\) \|\| path\.startsWith\("\/\/"\)/g) || []).length, 2, 'paths only, on the way in and on the way out');
  assert.match(kt, /10L \* 1024 \* 1024/); assert.match(kt, /512L \* 1024/);
  assert.doesNotMatch(kt, /recreate\(\)/);
  assert.match(JSON.parse(read('desktop', 'package.json')).scripts['android:init'], /node scripts\/android-setup\.mjs/);
  assert.ok(!fs.existsSync(path.join(ROOT, 'desktop', 'scripts', 'android-permissions.mjs')), 'one setup script');
  // Desktop-only commands stay off the phones.
  for (const f of ['code.json', 'computer.json', 'notify.json', 'quick.json']) {
    assert.deepEqual(JSON.parse(read('desktop', 'src-tauri', 'capabilities', f)).platforms.sort(), ['linux', 'macOS', 'windows'], f);
  }
});

test('Android app notifications: Settings asks Android, a hidden page hands them to the app, a tap opens the place', { skip: !have && 'playwright-core or chromium missing', timeout: 90000 }, async (t) => {
  const env = await startCore(t);
  const { ctx, page, errors } = await phone(env, { width: 412, height: 915, init: FAKES });
  // In the app: no zoom, app-like controls. (A browser keeps zoom: see the next lines with a plain page.)
  assert.match(await page.evaluate(() => document.querySelector('meta[name="viewport"]').content), /maximum-scale=1, user-scalable=no/);
  assert.equal(await page.evaluate(() => document.documentElement.dataset.app), 'android');
  assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector('#new-chat')).userSelect), 'none');
  const plain = await phone(env, { width: 412, height: 915 });
  assert.doesNotMatch(await plain.page.evaluate(() => document.querySelector('meta[name="viewport"]').content), /user-scalable/, 'a browser keeps pinch zoom');
  assert.equal(await plain.page.evaluate(() => document.documentElement.dataset.app), undefined);
  await plain.ctx.close();
  await page.evaluate(() => window.__fromApp({ notify: 'default' }));
  await page.evaluate(() => { history.pushState({}, '', '/settings/notifications'); dispatchEvent(new PopStateEvent('popstate')); });
  const sw = page.locator('input[data-web-notify="1"]');
  await sw.waitFor({ state: 'attached' });
  assert.match(await page.textContent('[data-section-id="notify"]'), /Android asks once/);
  assert.doesNotMatch(await page.textContent('[data-section-id="notify"]'), /Count on the app icon|This browser cannot show/);
  await page.evaluate(() => { window.__sent.length = 0; document.querySelector('input[data-web-notify="1"]').click(); });
  await page.waitForFunction(() => window.__sent.includes(JSON.stringify({ notifyPermission: true })));
  await page.evaluate(() => window.__fromApp({ notifyPermission: 'granted' }));
  await page.waitForFunction(() => localStorage.getItem('teknik.web.notify') === '1');
  assert.equal(await sw.isChecked(), true);
  // In the background the notification goes to the app (it shows it only when the app is not in front).
  await page.evaluate(() => { Object.defineProperty(document, 'hidden', { configurable: true, get: () => true }); });
  const shown = await page.evaluate(async () => (await import('/js/web-os.js')).webNotify('approval', 'Allow pc_shell on my-pc?', '/c/abc'));
  assert.equal(shown, true);
  const msg = await page.evaluate(() => window.__sent.map((m) => { try { return JSON.parse(m); } catch { return null; } }).find((m) => m && m.notify));
  assert.deepEqual(msg.notify, { kind: 'approval', title: 'Teknik is waiting for you', body: 'Allow pc_shell on my-pc?', url: '/c/abc' });
  // A tap: the app tells the page where to go; it moves there without a reload.
  await page.evaluate(() => { window.__keep = 1; window.__fromApp({ open: '/settings/general' }); });
  await page.waitForFunction(() => location.pathname === '/settings/general');
  assert.equal(await page.evaluate(() => window.__keep), 1, 'no reload');
  await page.evaluate(() => window.__fromApp({ open: '//evil.example/x' }));
  await page.waitForTimeout(200);
  assert.equal(await page.evaluate(() => location.pathname), '/settings/general', 'only paths in the app');
  assert.deepEqual(errors, []);
  await ctx.close();
});

// v0.10.1 opened to a black screen on Android and then died: the main window's navigation handler asked the webview
// for its address (url()) on the UI thread, where wry answers it, so it waited 10 s and then panicked
// (wry main_pipe.rs `SendError`). The handler and everything the phones run on the UI thread must not ask.
test('Android and iOS: the navigation handler never asks the webview for its address', () => {
  const rs = read('desktop', 'src-tauri', 'src', 'native.rs');
  const nav = rs.slice(rs.indexOf('.on_navigation('), rs.indexOf('.on_page_load('));
  assert.ok(nav.length > 100, 'found the handler');
  const calls = [...nav.matchAll(/^(.*)\.url\(\)/gm)];
  assert.ok(calls.length >= 1, 'the desktop still checks the page it shows');
  for (const c of calls) {
    const before = nav.slice(0, c.index).trimEnd().split('\n').pop().trim();
    assert.equal(before, '#[cfg(desktop)]', `url() in the navigation handler is desktop only: ${c[0].trim()}`);
  }
  assert.match(nav, /if page_kind\(url\) != Page::Code \{\s*return true;/, 'only Code pages reach the gate');
  const page = rs.slice(rs.indexOf('.on_page_load('), rs.indexOf('.on_page_load(') + 2500);
  for (const line of page.split('\n').filter((l) => /\.url\(\)/.test(l) && !/payload\.url\(\)/.test(l))) assert.fail(`url() in on_page_load: ${line.trim()}`);
  // The emulator smoke test (apps.yml android-smoke) starts the APK and must pass before a release.
  const yml = read('.github', 'workflows', 'apps.yml');
  assert.match(yml, /\n  android-smoke:\n/);
  assert.match(yml, /needs: \[[^\]]*\bandroid-smoke\b[^\]]*\]/);
  assert.match(yml, /android-smoke-report\.mjs "\$GITHUB_WORKSPACE\/smoke" --assert/);
});

/* ------------------------------ the app in Chromium ------------------------------ */

async function startCore(t) {
  const port = 20000 + Math.floor(Math.random() * 20000);
  const core = spawn(process.execPath, [path.join(ROOT, 'app', 'dev', 'mock-core.js'), String(port)], { stdio: ['ignore', 'pipe', 'pipe'] });
  await new Promise((r, j) => { core.stdout.on('data', (d) => { if (String(d).includes('http://')) r(); }); core.on('exit', (c) => j(new Error(`mock-core ${c}`))); });
  const { chromium } = require(PW);
  const browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
  t.after(async () => { await browser.close(); core.kill(); });
  return { port, browser };
}

// The app as the Android app shows it, signed in, with a conversation open.
async function phone({ port, browser }, { width, height, dpr = 2, scheme = 'light', init = '', ua = ANDROID_UA }) {
  const ctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: dpr, isMobile: true, hasTouch: true, userAgent: ua, colorScheme: scheme });
  await ctx.addInitScript(SHIM.replace(PLACEHOLDER, JSON.stringify(ANDROID_INIT)));
  if (init) await ctx.addInitScript(init);
  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  const errors = []; page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`http://127.0.0.1:${port}/`);
  await page.fill('#login-password', 'teknik'); await page.click('#login-form button[type=submit]');
  await page.waitForSelector('.conv-item', { state: 'attached' });
  await page.evaluate(() => document.querySelector('.conv-item a').click());
  await page.waitForFunction(() => /^\/c\//.test(location.pathname) && document.querySelectorAll('#thread > *').length >= 2);
  return { ctx, page, errors };
}
const shot = async (page, name) => { if (SHOTS) { fs.mkdirSync(SHOTS, { recursive: true }); await page.screenshot({ path: path.join(SHOTS, `${name}.png`) }); } };
const box = (page, sel) => page.evaluate((s) => { const r = document.querySelector(s).getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }; }, sel);
const drawerShown = (page) => page.evaluate(() => { const r = document.getElementById('sidebar').getBoundingClientRect(); return r.right > 10 && r.left >= -1; });

test('phone layout (Android, 390x844 and 412x915): no desktop frame, drawer, Back, touch sizes, read first', { skip: !have && 'playwright-core or chromium missing', timeout: 120000 }, async (t) => {
  const env = await startCore(t);
  for (const [width, height] of [[390, 844], [412, 915]]) {
    for (const scheme of ['light', 'dark']) {
      const { ctx, page, errors } = await phone(env, { width, height, scheme });
      const html = await page.evaluate(() => ({ ...document.documentElement.dataset }));
      assert.equal(html.phone, 'android'); assert.equal(html.size, 'compact');
      assert.equal(html.os, undefined, 'no desktop OS look'); assert.equal(html.frame, undefined, 'no desktop frame');
      assert.equal(await page.isVisible('#window-controls'), false, 'no window controls');
      assert.equal(await page.isVisible('#app-menu-btn'), false, 'no app menu button');
      assert.equal(await page.isVisible('#toggle-sidebar'), false);
      assert.equal(await drawerShown(page), false, 'the sidebar is a closed drawer');
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'nothing wider than the screen');
      const comp = await box(page, '#composer');
      assert.ok(comp.bottom <= height && comp.left >= 8 && comp.right <= width - 8, `composer inside the screen ${JSON.stringify(comp)}`);
      const send = await box(page, '#send-btn');
      assert.ok(send.width >= 38 && send.height >= 38, 'a send button a thumb can hit');
      assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector('kbd[data-keys]')).display), 'none', 'no keyboard hints');
      await shot(page, `phone-${width}x${height}-${scheme}-chat`);

      // The drawer opens over everything, Back closes it without leaving the conversation or re-rendering it.
      const where = await page.evaluate(() => location.pathname);
      await page.evaluate(() => { document.querySelector('#thread > *').dataset.keep = '1'; });
      await page.click('#open-drawer');
      await page.waitForFunction(() => document.getElementById('shell').classList.contains('drawer-open'));
      await page.waitForTimeout(300);
      assert.equal(await drawerShown(page), true);
      assert.ok(await page.evaluate(() => { const r = document.getElementById('sidebar').getBoundingClientRect(); return document.getElementById('sidebar').contains(document.elementFromPoint(r.left + 40, r.top + 20)); }), 'the drawer is on top, title bar included');
      await shot(page, `phone-${width}x${height}-${scheme}-drawer`);
      await page.goBack();
      await page.waitForFunction(() => !document.getElementById('shell').classList.contains('drawer-open'));
      assert.equal(await page.evaluate(() => location.pathname), where, 'Back closed the drawer, the conversation stays');
      assert.equal(await page.evaluate(() => !!document.querySelector('#thread > [data-keep="1"]')), true, 'not re-rendered');
      assert.equal(await page.isHidden('#scrim'), true);
      // Closed by the scrim: the drawer's step in history is taken back, so the next Back leaves the conversation.
      await page.click('#open-drawer');
      await page.waitForFunction(() => history.state && history.state.teknikDrawer === true);
      await page.waitForTimeout(250);
      await page.mouse.click(width - 10, height / 2);
      await page.waitForFunction(() => !document.getElementById('shell').classList.contains('drawer-open') && !(history.state && history.state.teknikDrawer));
      assert.equal(await page.evaluate(() => location.pathname), where);
      // An overlay (here: Search everything) adds a step too: Back closes it and the conversation stays.
      await page.keyboard.press('Control+k');
      await page.waitForFunction(() => !document.getElementById('palette').hidden && history.state && history.state.teknikOverlay === true);
      await page.goBack();
      await page.waitForFunction(() => document.getElementById('palette').hidden);
      assert.equal(await page.evaluate(() => location.pathname), where, 'Back closed the search, the conversation stays');
      assert.equal(await page.evaluate(() => !!document.querySelector('#thread > [data-keep="1"]')), true, 'not re-rendered');
      // Closed with Escape: its step is taken back, so Back is not used up by a closed overlay.
      await page.keyboard.press('Control+k');
      await page.waitForFunction(() => !document.getElementById('palette').hidden && history.state && history.state.teknikOverlay === true);
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => document.getElementById('palette').hidden && !(history.state && history.state.teknikOverlay));
      assert.equal(await page.evaluate(() => location.pathname), where);

      if (scheme === 'light' && width === 390) {
        // A linked computer's files open read first on a phone; Edit makes the file editable.
        await page.evaluate(() => { history.pushState({}, '', '/computers/my-computer'); dispatchEvent(new PopStateEvent('popstate')); });
        await page.click('.pc-row:has-text("notes.md")');
        await page.waitForSelector('.pc-editor');
        assert.equal(await page.evaluate(() => document.querySelector('.pc-editor').readOnly), true, 'read first');
        await shot(page, `phone-${width}x${height}-${scheme}-files`);
        await page.click('.pc-file-bar button:has-text("Edit")');
        assert.equal(await page.evaluate(() => document.querySelector('.pc-editor').readOnly), false);
        assert.equal(await page.isVisible('.pc-file-bar button:has-text("Save")'), true);
        for (const [p, n] of [['/waiting', 'waiting'], ['/models', 'models'], ['/settings', 'settings']]) {
          await page.evaluate((p) => { history.pushState({}, '', p); dispatchEvent(new PopStateEvent('popstate')); }, p);
          await page.waitForTimeout(500);
          assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${n}: nothing wider than the screen`);
          await shot(page, `phone-${width}x${height}-${scheme}-${n}`);
        }
      }
      assert.deepEqual(errors, []);
      await ctx.close();
    }
  }
});

test('foldables: compact when folded, the sidebar beside the conversation when unfolded', { skip: !have && 'playwright-core or chromium missing', timeout: 120000 }, async (t) => {
  const env = await startCore(t);
  // [name, width, height, dpr, size class]. 1812x2176 physical pixels at 2.625 is a large foldable's inner screen.
  const sizes = [['folded-344x882', 344, 882, 3, 'compact'], ['folded-412x915', 412, 915, 2.625, 'compact'], ['unfolded-673x841', 673, 841, 2.625, 'medium'],
    ['unfolded-884x1104', 884, 1104, 2, 'expanded'], ['unfolded-1812x2176', Math.round(1812 / 2.625), Math.round(2176 / 2.625), 2.625, 'medium']];
  for (const [name, width, height, dpr, size] of sizes) {
    for (const scheme of ['light', 'dark']) {
      const { ctx, page, errors } = await phone(env, { width, height, dpr, scheme });
      assert.equal(await page.getAttribute('html', 'data-size'), size, name);
      if (size === 'compact') {
        assert.equal(await drawerShown(page), false, `${name}: drawer closed`);
        assert.equal(await page.isVisible('#open-drawer'), true);
      } else {
        const side = await box(page, '#sidebar'); const main = await box(page, '#main');
        assert.ok(side.left >= 0 && side.width >= 220 && main.left >= side.right - 1, `${name}: sidebar beside the conversation ${JSON.stringify({ side, main })}`);
        assert.equal(await page.isVisible('#open-drawer'), false, `${name}: no drawer button`);
        assert.equal(await page.isVisible('#window-controls'), false, `${name}: still no window controls`);
      }
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${name}: nothing wider than the screen`);
      await shot(page, `${name}-${scheme}`);
      assert.deepEqual(errors, []);
      await ctx.close();
    }
  }
});

test('folding and unfolding mid-session: no reload, the draft, the conversation and the reading position stay', { skip: !have && 'playwright-core or chromium missing', timeout: 90000 }, async (t) => {
  const env = await startCore(t);
  const { ctx, page, errors } = await phone(env, { width: 344, height: 882, dpr: 3 });
  // A long conversation: the open one's messages, many times over.
  await page.evaluate(() => {
    const th = document.getElementById('thread'); const first = [...th.children];
    for (let i = 0; i < 30; i++) for (const c of first) { const n = c.cloneNode(true); n.dataset.n = String(i); th.append(n); }
    window.__sameDocument = true;
  });
  const where = await page.evaluate(() => location.pathname);
  await page.fill('#input', 'A draft I have not sent yet');
  // Read somewhere in the middle.
  await page.evaluate(() => { const s = document.getElementById('thread-scroll'); s.scrollTop = s.scrollHeight * 0.45; s.dispatchEvent(new Event('scroll')); });
  await page.waitForTimeout(150);
  const anchor = () => page.evaluate(() => {
    const s = document.getElementById('thread-scroll'); const top = s.getBoundingClientRect().top;
    const kids = [...document.getElementById('thread').children];
    const i = kids.findIndex((c) => c.getBoundingClientRect().bottom > top + 1);
    return { i, offset: Math.round(kids[i].getBoundingClientRect().top - top) };
  });
  const before = await anchor();
  // Open the drawer while folded, then unfold: the drawer becomes the sidebar.
  await page.click('#open-drawer');
  await page.waitForFunction(() => document.getElementById('shell').classList.contains('drawer-open'));
  for (const [w, h, size] of [[884, 1104, 'expanded'], [673, 841, 'medium'], [344, 882, 'compact'], [884, 1104, 'expanded']]) {
    await page.setViewportSize({ width: w, height: h });
    await page.waitForFunction((s) => document.documentElement.dataset.size === s, size);
    await page.waitForTimeout(250);
    assert.equal(await page.evaluate(() => window.__sameDocument === true), true, `${w}x${h}: no reload`);
    assert.equal(await page.inputValue('#input'), 'A draft I have not sent yet', `${w}x${h}: draft kept`);
    assert.equal(await page.evaluate(() => location.pathname), where, `${w}x${h}: same conversation`);
    const now = await anchor();
    assert.equal(now.i, before.i, `${w}x${h}: same message at the top of the view`);
    assert.ok(Math.abs(now.offset - before.offset) <= 60, `${w}x${h}: about the same place (${now.offset} vs ${before.offset})`);
    if (size !== 'compact') {
      assert.equal(await page.evaluate(() => document.getElementById('shell').classList.contains('drawer-open')), false, 'unfolded: no drawer left open');
      assert.equal(await page.isHidden('#scrim'), true);
    }
  }
  // At the bottom it stays at the bottom.
  await page.evaluate(() => { const s = document.getElementById('thread-scroll'); s.scrollTop = s.scrollHeight; s.dispatchEvent(new Event('scroll')); });
  await page.waitForTimeout(100);
  await page.setViewportSize({ width: 344, height: 882 });
  await page.waitForTimeout(300);
  assert.ok(await page.evaluate(() => { const s = document.getElementById('thread-scroll'); return s.scrollHeight - s.scrollTop - s.clientHeight < 30; }), 'still at the latest message');
  assert.deepEqual(errors, []);
  await ctx.close();
});

// A stand-in for the browser's Viewport Segments API (Chromium 141 headless ignores Emulation.setDisplayFeaturesOverride,
// so window.viewport.segments is replaced) and for the Android app's message channel.
const FAKES = `(() => {
  const segListeners = [];
  window.__segs = null;
  Object.defineProperty(window, 'viewport', { configurable: true, value: {
    get segments() { return window.__segs; },
    addEventListener(t, f) { if (t === 'segmentschange') segListeners.push(f); },
  } });
  window.__setSegments = (s) => { window.__segs = s; segListeners.forEach((f) => f()); };
  window.__sent = [];
  window.teknikAndroid = { postMessage(m) { window.__sent.push(m); }, addEventListener(t, f) { if (t === 'message') window.__fromApp = (d) => f({ data: JSON.stringify(d) }); } };
})();`;

test('the hinge: book and tabletop postures, from the browser and from the Android app; Share to Teknik', { skip: !have && 'playwright-core or chromium missing', timeout: 90000 }, async (t) => {
  const env = await startCore(t);
  for (const scheme of ['light', 'dark']) {
    const { ctx, page, errors } = await phone(env, { width: 884, height: 1104, scheme, init: FAKES });
    assert.deepEqual(await page.evaluate(() => window.__sent.slice(0, 1)), ['hello'], 'the page says hello to the app');
    // Book: the hinge from x 432 to 452. The sidebar fills the left part, the conversation the right, nothing under it.
    await page.evaluate(() => window.__setSegments([{ left: 0, top: 0, right: 432, bottom: 1104 }, { left: 452, top: 0, right: 884, bottom: 1104 }]));
    await page.waitForFunction(() => document.documentElement.dataset.fold === 'book');
    let side = await box(page, '#sidebar'); let main = await box(page, '#main');
    assert.ok(side.left <= 0.5 && Math.abs(side.right - 432) <= 1, `sidebar on the left part ${JSON.stringify(side)}`);
    assert.ok(Math.abs(main.left - 452) <= 1 && main.right <= 884.5, `conversation on the right part ${JSON.stringify(main)}`);
    await shot(page, `fold-book-${scheme}`);
    // Hidden sidebar or not, the left part is its place.
    await page.evaluate(() => document.body.classList.add('side-hidden'));
    side = await box(page, '#sidebar'); assert.ok(side.width > 400, 'the sidebar shows in book posture');
    await page.evaluate(() => document.body.classList.remove('side-hidden'));

    // Tabletop (landscape, half open): the conversation above the hinge, the composer below it.
    await page.setViewportSize({ width: 1104, height: 884 });
    await page.evaluate(() => window.__setSegments([{ left: 0, top: 0, right: 1104, bottom: 420 }, { left: 0, top: 444, right: 1104, bottom: 884 }]));
    await page.waitForFunction(() => document.documentElement.dataset.fold === 'tabletop');
    await page.waitForTimeout(100);
    const thread = await box(page, '#thread-scroll'); const comp = await box(page, '#composer');
    assert.ok(thread.bottom <= 420.5, `conversation above the hinge ${JSON.stringify(thread)}`);
    assert.ok(comp.top >= 444, `composer below the hinge ${JSON.stringify(comp)}`);
    assert.ok(comp.bottom <= 884, 'composer on screen');
    await shot(page, `fold-tabletop-${scheme}`);
    await page.evaluate(() => window.__setSegments(null));
    await page.waitForFunction(() => !document.documentElement.dataset.fold);

    // The Android app's hinge wins over the browser's.
    await page.setViewportSize({ width: 884, height: 1104 });
    await page.evaluate(() => window.__fromApp({ fold: { orientation: 'vertical', state: 'flat', separating: true, x: 430, y: 0, width: 24, height: 1104 } }));
    await page.waitForFunction(() => document.documentElement.dataset.fold === 'book');
    main = await box(page, '#main');
    assert.ok(Math.abs(main.left - 454) <= 1, `conversation after the app's hinge ${JSON.stringify(main)}`);
    await page.evaluate(() => window.__fromApp({ fold: null }));
    await page.waitForFunction(() => !document.documentElement.dataset.fold);

    if (scheme === 'light') {
      // Share to Teknik: the app says something was shared, the ready page asks for it once, it lands in a new
      // conversation's composer. Nothing is sent.
      await page.evaluate(() => window.__fromApp({ share: true }));
      await page.waitForFunction(() => window.__sent.includes('share'));
      await page.evaluate((png) => window.__fromApp({ shared: { subject: 'Look at this', text: 'https://example.com/post', files: [
        { name: 'notes.txt', type: 'text/plain', text: 'hello from my phone' }, { name: 'p.png', type: 'image/png', data: png }, { name: 'a.zip', type: 'application/zip', error: 'not_supported' }] } }), PNG);
      await page.waitForFunction(() => document.getElementById('input').value.includes('hello from my phone'));
      const text = await page.inputValue('#input');
      assert.match(text, /^Look at this\n\nhttps:\/\/example\.com\/post\n\nnotes\.txt:\n```\nhello from my phone\n```$/);
      assert.equal(await page.evaluate(() => location.pathname), '/', 'a new conversation');
      await page.waitForFunction(() => document.querySelectorAll('#attachments .att').length === 1);
      assert.match(await page.textContent('#toasts'), /a\.zip cannot be attached/);
      assert.equal(await page.evaluate(() => document.querySelectorAll('#thread .msg-user, #thread .bubble').length), 0, 'nothing sent');
    }
    assert.deepEqual(errors, []);
    await ctx.close();
  }
});
