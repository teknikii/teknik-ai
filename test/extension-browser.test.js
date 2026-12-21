'use strict';
// Phase 18 B4 + B2 in a real Chromium with the unpacked extension loaded (Playwright persistent context), against the
// mock core (extension/dev/mock-core.js) and its test pages:
//   B4: the quick ask shortcut is registered and opens the quick ask window, which asks about the page; "Open in
//       Teknik" opens the chat in the app; the tab picker sends several tabs; "On this computer" finds a local Core.
//   B2: pairing with a code, then the B0 tools in the Teknik tab group (open, snapshot, type, click, select, scroll,
//       screenshot, tabs) through chrome.debugger, the badge and the page bar with Stop, a site without permission is
//       refused, other tabs are never read, and the Firefox content-script path (forced with tkDriver = 'page').
// A headless browser cannot press a browser-level shortcut, so the test checks the registered shortcut and then calls
// the same handler the shortcut calls. Skips when Chromium or playwright-core is missing.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createMockCore } = require('../extension/dev/mock-core');

const PW = process.env.PLAYWRIGHT_CORE || '/home/ubuntu/.cache/teknik-testvendor/node_modules/playwright-core';
const CHROME = process.env.CHROMIUM || '/usr/bin/chromium';
let chromium = null;
try { ({ chromium } = require(PW)); } catch { /* skip */ }
const canRun = !!chromium && fs.existsSync(CHROME);
if (!canRun) console.log(`# skipping: needs playwright-core (PLAYWRIGHT_CORE=${PW}) and Chromium at ${CHROME}`);
const SHOTS = process.env.EXT_SHOTS || '';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const EXT_SRC = path.join(__dirname, '..', 'extension');

// The unpacked extension without dev files. Only 127.0.0.1 is granted, so http://localhost is a site without permission.
function stageExtension() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-ext-b2-'));
  fs.cpSync(EXT_SRC, dir, { recursive: true, filter: (src) => !src.includes(`${path.sep}dev`) });
  const mf = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  mf.host_permissions = ['http://127.0.0.1/*'];
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(mf, null, 2));
  return dir;
}
async function until(fn, what, ms = 10000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(100);
  }
}

test('extension B4 + B2 in Chromium against the mock core', { skip: !canRun && 'no Chromium/playwright-core', timeout: 240000 }, async (t) => {
  const { server, log, browser: br } = createMockCore();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const core = `http://127.0.0.1:${port}`;
  const extDir = stageExtension();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-prof-b2-'));
  const ctx = await chromium.launchPersistentContext(profile, {
    executablePath: CHROME, headless: true, viewport: { width: 1100, height: 800 },
    args: ['--no-sandbox', `--disable-extensions-except=${extDir}`, `--load-extension=${extDir}`],
  });
  const errors = [];
  const watch = (page, name) => { page.on('pageerror', (e) => errors.push(`${name}: ${e.message}`)); };
  const shot = async (page, name) => { if (SHOTS) { fs.mkdirSync(SHOTS, { recursive: true }); await page.screenshot({ path: path.join(SHOTS, `${name}.png`) }); } };
  // MV3 service workers can stop and start again: find the live one for each call.
  const sw = async () => ctx.serviceWorkers().find((w) => w.url().endsWith('/background.js')) || ctx.waitForEvent('serviceworker', { timeout: 15000 });
  const inSw = async (fn, arg) => {
    for (let i = 0; ; i++) {
      try { return await (await sw()).evaluate(fn, arg); } catch (e) {
        if (i >= 4 || !/Target|closed|context|destroyed/i.test(e.message)) throw e;
        await sleep(300);
      }
    }
  };
  const newPageFor = (match) => ctx.waitForEvent('page', { predicate: (p) => match.test(p.url()), timeout: 15000 });
  const tabIdOf = (url) => inSw(async (u) => (await chrome.tabs.query({ url: u }))[0].id, url);

  try {
    const extId = new URL((await sw()).url()).host;
    await inSw((c) => chrome.storage.local.set({ mode: 'core', coreUrl: c, apiKey: 'tk_test' }), core);
    const web = await ctx.newPage(); watch(web, 'web');
    await web.goto(`${core}/test-page`);
    const web2 = await ctx.newPage();
    await web2.goto(`${core}/test-page-2`);
    await web.bringToFront();

    await t.test('B4: the quick ask shortcut is registered and opens a quick ask about the page', async () => {
      const cmds = await inSw(() => chrome.commands.getAll());
      const qa = cmds.find((c) => c.name === 'quick-ask');
      assert.ok(qa, 'quick-ask command registered');
      assert.equal(qa.shortcut, 'Alt+Shift+K');
      const opened = newPageFor(/quickask\.html\?tab=\d+/);
      await inSw(async (u) => { const [tab] = await chrome.tabs.query({ url: u }); await globalThis.teknikCommand('quick-ask', tab); }, `${core}/test-page`);
      const qp = await opened; watch(qp, 'quickask');
      await qp.waitForSelector('#qa-page-wrap:not(.hidden)');
      assert.match(await qp.textContent('#qa-page-label'), /Mock Test Page/);
      await qp.fill('#qa-input', 'What should I know?');
      await qp.press('#qa-input', 'Enter');
      await qp.waitForFunction(() => /I read the page/.test(document.querySelector('#qa-answer').textContent), null, { timeout: 15000 });
      const sent = log.sends.at(-1);
      assert.equal(sent.source, 'chrome');
      assert.match(sent.body.content, /^\[Page context\]\nTitle: Mock Test Page\n/);
      assert.match(sent.body.content, /What should I know\?$/);
      await shot(qp, 'b4-quick-ask');
      // Open in Teknik: the same chat in the app.
      assert.equal(await qp.isVisible('#qa-open'), true);
      const app = newPageFor(/\/c\//);
      await qp.click('#qa-open');
      const appPage = await app;
      assert.equal(appPage.url(), `${core}/c/${sent.conversation}`);
      await appPage.close();
    });

    let panel;
    await t.test('B4: ask across tabs: the picker lists this window\'s pages and sends the chosen ones', async () => {
      const tabId = await tabIdOf(`${core}/test-page`);
      const opened = newPageFor(/sidepanel\.html/);
      await inSw(({ id, url }) => chrome.windows.create({ url: `${url}?tab=${id}`, type: 'popup', width: 420, height: 820 }), { id: tabId, url: `chrome-extension://${extId}/sidepanel.html` });
      panel = await opened; watch(panel, 'panel');
      await panel.waitForFunction(() => document.querySelector('#status-dot').classList.contains('online'), null, { timeout: 10000 });
      await panel.click('#btn-tabs');
      await panel.waitForSelector('#tab-picker:not(.hidden) .tp-row');
      const rows = await panel.$$eval('.tp-row', (r) => r.map((x) => [x.querySelector('.tp-title').textContent, x.querySelector('input').checked]));
      assert.deepEqual(rows.filter((r) => /Mock Test Page|Second Page/.test(r[0])).sort(), [['Mock Test Page', true], ['Second Page', false]], 'the tab being looked at is picked first');
      await panel.check('.tp-row:has-text("Second Page") input');
      await shot(panel, 'b4-tab-picker');
      await panel.click('#tp-use');
      assert.match(await panel.textContent('#attach-row'), /2 tabs will be sent/);
      await panel.fill('#input', 'Which plant needs more sun?');
      await panel.click('#btn-send');
      await panel.waitForFunction(() => { const m = document.querySelector('.msg.assistant:last-child'); return m && /Finished\./.test(m.textContent); }, null, { timeout: 15000 });
      const body = log.sends.at(-1).body.content;
      assert.match(body, /^\[Page context\]\nTitle: 2 tabs\n--- Tab 1: Mock Test Page\nURL: http:\/\/127\.0\.0\.1:\d+\/test-page\n/);
      assert.match(body, /--- Tab 2: Second Page\n[\s\S]*Peppers like warm soil\./);
      assert.match(body, /Which plant needs more sun\?$/);
      assert.match((await panel.$$eval('.msg.user details.ctx summary', (x) => x.map((y) => y.textContent))).at(-1), /With page: 2 tabs/);
      assert.equal(await panel.textContent('#attach-row'), '', 'the tabs go with one message only');
      // Open in Teknik from the side panel: the chat it already has.
      const app = newPageFor(/\/c\//);
      await panel.click('#btn-open-app');
      const appPage = await app;
      assert.equal(appPage.url(), `${core}/c/${log.sends.at(-1).conversation}`);
      await appPage.close();
    });

    let opts;
    await t.test('B4: "On this computer" finds Teknik Core on 127.0.0.1 and signs in to it', async () => {
      await inSw((p) => chrome.storage.local.set({ devLocalCorePorts: [1, p] }), port);
      opts = await ctx.newPage(); watch(opts, 'options');
      await opts.goto(`chrome-extension://${extId}/options.html`);
      await opts.click('#choice-core');
      await opts.waitForSelector('#setup-local');
      await opts.fill('#setup-url', '');
      await opts.click('#setup-local');
      // The mock is a Core from before the device link, so sign-in falls back to an API key: the address is the point.
      await opts.waitForFunction(() => /too old for sign-in by approval/.test(document.querySelector('#setup-msg').textContent), null, { timeout: 10000 });
      assert.equal(await opts.inputValue('#setup-url'), core, 'the local Core address was found and filled in');
      await inSw(() => chrome.storage.local.set({ devLocalCorePorts: [1] }));
      await opts.reload();
      await opts.click('#choice-core');
      await opts.click('#setup-local');
      await opts.waitForFunction(() => /No Teknik Core answered on this computer/.test(document.querySelector('#setup-msg').textContent), null, { timeout: 10000 });
      await inSw(() => chrome.storage.local.remove('devLocalCorePorts'));
    });

    await t.test('B2: pairing with a code connects this browser as "Chrome on <name>"', async () => {
      await opts.reload();
      await opts.waitForSelector('#br-code');
      await opts.fill('#br-code', 'WXYZ-2345');
      await opts.fill('#br-name', 'test-pc');
      await opts.click('#br-pair');
      await opts.waitForFunction(() => /wrong, used or expired/.test(document.querySelector('#br-msg').textContent));
      await opts.fill('#br-code', 'abcd-efgh');
      await opts.click('#br-pair');
      await opts.waitForSelector('#br-toggle');
      assert.deepEqual(log.browser.pairs.at(-1), { code: 'abcd-efgh', browser: 'chrome', name: 'test-pc' });
      await until(() => br.connected(), 'the browser to connect');
      assert.equal(br.name(), 'Chrome on test-pc');
      await opts.waitForFunction(() => /^On\. Teknik can use/.test(document.querySelector('#br-status').textContent), null, { timeout: 10000 });
      assert.match(await opts.textContent('.browser-setup'), /Paired as Chrome on test-pc/);
      await shot(opts, 'b2-paired');
    });

    const refOf = (r, role, name) => (r.refs.find((x) => x.role === role && x.name === name) || {}).ref;
    let formTab;
    await t.test('B2 Chrome (CDP): open, type, click, select, scroll, screenshot in the Teknik tab group', async () => {
      const r = await br.command('browser_open', { url: `${core}/form` });
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.equal(r.title, 'Mock Form');
      assert.match(r.snapshot, /- heading "Contact"/);
      assert.match(r.snapshot, /- textbox "Message" \[ref=e\d+\]/);
      assert.match(r.snapshot, /- button "Send" \[ref=e\d+\]/);
      const pw = r.refs.find((x) => x.name === 'Password');
      assert.equal(pw.type, 'password'); assert.equal(pw.secret, true); assert.equal(pw.autocomplete, 'current-password');
      assert.match(r.refs.find((x) => x.role === 'link').href, /\/test-page$/, 'links carry their target for the approval rules');
      formTab = await tabIdOf(`${core}/form`);
      const group = await inSw(async (id) => { const tab = await chrome.tabs.get(id); return tab.groupId >= 0 ? (await chrome.tabGroups.get(tab.groupId)).title : null; }, formTab);
      assert.equal(group, 'Teknik', 'the tab it opened is in the Teknik group');
      assert.equal(await inSw((id) => chrome.action.getBadgeText({ tabId: id }), formTab), 'AI');
      const formPage = ctx.pages().find((p) => p.url() === `${core}/form`);
      await formPage.waitForSelector('#teknik-bar-host');
      assert.match(await formPage.locator('#teknik-bar-host .t').textContent(), /Teknik is using this tab/);
      assert.ok(!/Stop Teknik|Teknik is using this tab/.test(r.snapshot), 'the bar is not part of the page the AI reads');

      const typed = await br.command('browser_type', { ref: refOf(r, 'textbox', 'Message'), text: 'hello' });
      assert.equal(typed.ok, true, JSON.stringify(typed));
      assert.match(typed.snapshot, /- textbox "Message" \[ref=e\d+\] value="hello"/);
      const pwTyped = await br.command('browser_type', { ref: refOf(typed, 'textbox', 'Password'), text: 'hunter2' });
      assert.match(pwTyped.snapshot, /- textbox "Password" \[ref=e\d+\] value="\(hidden\)"/, 'a password never comes back in the snapshot');
      assert.ok(!pwTyped.snapshot.includes('hunter2'));
      const clicked = await br.command('browser_click', { ref: refOf(pwTyped, 'button', 'Send') });
      assert.equal(clicked.ok, true, JSON.stringify(clicked));
      assert.match(clicked.snapshot, /Sent: hello/);
      assert.equal(await formPage.textContent('#out'), 'Sent: hello', 'a real click submitted the form');
      const picked = await br.command('browser_select', { ref: refOf(clicked, 'combobox', 'Size'), value: 'Large' });
      assert.equal(picked.ok, true, JSON.stringify(picked));
      assert.equal(await formPage.inputValue('#size'), 'l');
      const missing = await br.command('browser_select', { ref: refOf(clicked, 'combobox', 'Size'), value: 'Huge' });
      assert.equal(missing.ok, false); assert.match(missing.error, /no option "Huge"/);
      const scrolled = await br.command('browser_scroll', { direction: 'down' });
      assert.equal(scrolled.ok, true);
      assert.ok(await formPage.evaluate(() => scrollY) > 100, 'the page scrolled');
      const stale = await br.command('browser_click', { ref: 'e999' });
      assert.equal(stale.ok, false); assert.equal(stale.code, 'stale_ref');
      const s = await br.command('browser_screenshot', {});
      assert.equal(s.ok, true);
      assert.equal(Buffer.from(s.image, 'base64').readUInt32BE(0), 0x89504e47, 'a PNG');
      const tabs = await br.command('browser_tabs', { action: 'list' });
      assert.deepEqual(tabs.tabs.map((x) => [x.title, x.current]), [['Mock Form', true]], 'only Teknik tabs are listed');
      await shot(formPage, 'b2-chrome-form');
    });

    await t.test('B2: other tabs are never read, and a site without permission is refused', async () => {
      // Point "current" at a tab Teknik did not open and the owner did not share: it is ignored.
      const other = await tabIdOf(`${core}/test-page`);
      await inSw((id) => chrome.storage.session.set({ tkCurrent: id }), other);
      const snap = await br.command('browser_snapshot', {});
      assert.equal(snap.url, `${core}/form`, 'it reads the Teknik tab, never the other one');
      const bad = await br.command('browser_tabs', { action: 'switch', index: 3 });
      assert.equal(bad.ok, false);
      // localhost is not 127.0.0.1: no permission, nothing opened, the side panel offers Allow.
      const before = (await inSw(() => chrome.tabs.query({}))).length;
      const r = await br.command('browser_open', { url: `http://localhost:${port}/form` });
      assert.equal(r.ok, false);
      assert.equal(r.code, 'no_site_permission');
      assert.equal(r.site, `localhost:${port}`);
      assert.equal((await inSw(() => chrome.tabs.query({}))).length, before, 'no tab was opened');
      assert.equal((await br.command('browser_snapshot', {})).url, `${core}/form`, 'the Teknik tab stayed where it was');
      const req = await inSw(() => chrome.storage.session.get('tkSiteRequest'));
      assert.equal(req.tkSiteRequest.host, `localhost:${port}`);
      await panel.waitForSelector('#btn-allow-site', { timeout: 10000 });
      assert.match(await panel.textContent('#browser-strip'), new RegExp(`Teknik asked to use localhost:${port}`));
      await shot(panel, 'b2-allow-site');
      const notWeb = await br.command('browser_open', { url: 'chrome://settings' });
      assert.equal(notWeb.ok, false);
    });

    await t.test('B2: Stop on the page tells Core, takes the bar and badge down', async () => {
      const formPage = ctx.pages().find((p) => p.url() === `${core}/form`);
      await formPage.waitForSelector('#teknik-bar-host');
      const stops = log.browser.events.length;
      await formPage.locator('#teknik-bar-host button').click();
      await until(() => log.browser.events.length > stops, 'the stop event');
      assert.deepEqual(log.browser.events.at(-1), { type: 'stop' });
      await until(async () => (await inSw((id) => chrome.action.getBadgeText({ tabId: id }), formTab)) === '', 'the badge to clear');
      assert.equal(await formPage.$('#teknik-bar-host'), null, 'the bar is gone');
      // A page script cannot press Stop: only a real click counts.
      await br.command('browser_snapshot', {});
      await formPage.waitForSelector('#teknik-bar-host');
      const n = log.browser.events.length;
      await formPage.evaluate(() => document.querySelector('#teknik-bar-host').shadowRoot.querySelector('button').click());
      await sleep(500);
      assert.equal(log.browser.events.length, n, 'a scripted click is ignored');
    });

    await t.test('Firefox path (content scripts, forced in Chromium): snapshot, type, click, screenshot', async () => {
      await inSw(() => chrome.storage.local.set({ tkDriver: 'page' }));
      const r = await br.command('browser_open', { url: `${core}/form` });
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.match(r.snapshot, /- textbox "Message" \[ref=e\d+\]/);
      assert.match(r.snapshot, /- button "Send" \[ref=e\d+\]/);
      assert.ok(!/Teknik is using this tab/.test(r.snapshot), 'the bar is left out');
      assert.equal(r.refs.find((x) => x.name === 'Password').secret, true);
      const typed = await br.command('browser_type', { ref: refOf(r, 'textbox', 'Message'), text: 'world' });
      assert.equal(typed.ok, true, JSON.stringify(typed));
      const clicked = await br.command('browser_click', { ref: refOf(typed, 'button', 'Send') });
      assert.equal(clicked.ok, true, JSON.stringify(clicked));
      assert.match(clicked.snapshot, /Sent: world/);
      const sub = await br.command('browser_type', { ref: refOf(clicked, 'textbox', 'Message'), text: 'again', submit: true });
      assert.match(sub.snapshot, /Sent: again/, 'submit presses Enter / submits the form');
      // tabs.captureVisibleTab needs access to every site (or activeTab); this browser only allowed 127.0.0.1.
      const s = await br.command('browser_screenshot', {});
      assert.equal(s.ok, false);
      assert.equal(s.code, 'needs_all_sites');
      assert.match(s.error, /access to all sites/);
      await inSw(() => chrome.storage.local.remove('tkDriver'));
    });

    await t.test('B2: turning it off disconnects; unpair forgets the token', async () => {
      await opts.reload();
      await opts.click('#br-toggle');
      await until(() => !br.connected(), 'disconnect');
      await opts.click('#br-toggle');
      await until(() => br.connected(), 'reconnect');
      await opts.click('#br-unpair');
      await opts.waitForSelector('#br-code');
      await until(() => !br.connected(), 'disconnect after unpair');
      const st = await inSw(() => chrome.storage.local.get(['browserToken', 'browserOn']));
      assert.deepEqual(st, {});
    });

    assert.deepEqual(errors, [], 'no page errors');
  } finally {
    await ctx.close().catch(() => {});
    server.closeAllConnections?.();
    server.close();
  }
});
