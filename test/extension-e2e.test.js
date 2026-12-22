'use strict';
// Loads the real unpacked Chrome extension in headless Chromium against the mock core
// (extension/dev/mock-core.js) and drives the side panel like a person would.
// A second run signs in by device link (docs/contracts.md section 25) against a real Teknik Core on PGlite in memory.
// Skips itself when Chromium or puppeteer-core is not available.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { createMockCore } = require('../extension/dev/mock-core');

// The real Core for the device link run: PGlite in memory, never this machine's .env or databases.
process.env.TEKNIK_DB = 'pglite'; process.env.TEKNIK_PGLITE_DIR = 'memory://'; process.env.NODE_ENV = 'test';
process.env.TEKNIK_FILES_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-files-ext-'));
process.env.TEKNIK_SECRET_KEY = crypto.randomBytes(32).toString('base64');
process.env.TEKNIK_ENV_FILE = path.join(os.tmpdir(), `teknik-ext-no-env-${process.pid}`);
delete process.env.TEKNIK_PUBLIC_URL;

const CHROME = process.env.CHROME || '/usr/lib/chromium/chromium';
const PUPPETEER = process.env.PUPPETEER_CORE || '/srv/apps/luna/node_modules/puppeteer-core';
const SHOTS = process.env.EXT_SHOTS || '';
let puppeteer = null;
try { puppeteer = require(PUPPETEER); } catch { /* skip */ }
const canRun = puppeteer && fs.existsSync(CHROME);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// The list re-renders when it opens, so wait for the fresh items before clicking one.
async function openRecent(panel) {
  if (await panel.$eval('#recent', (n) => n.classList.contains('hidden'))) await panel.click('#btn-history');
  await sleep(400);
  await panel.waitForSelector('#recent .item');
  await panel.click('#recent .item');
}
const EXT_SRC = path.join(__dirname, '..', 'extension');
// A port nothing listens on: the settings page looks for Teknik Core on this computer by itself, and this machine may
// run one on 47320 or 3420. The test points that look at a closed port so it finds nothing.
async function closedPort() {
  const srv = require('net').createServer();
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const p = srv.address().port; await new Promise((r) => srv.close(r));
  return p;
}
const lookedHere = (e) => /net::ERR_CONNECTION_REFUSED/.test(e); // that look, finding nothing

// Copy the extension and grant <all_urls> up front: a headless browser cannot click
// Chrome's permission prompt, and the production manifest asks for it at runtime.
function stageExtension() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-ext-'));
  fs.cpSync(EXT_SRC, dir, { recursive: true, filter: (src) => !src.includes(`${path.sep}dev`) });
  const mf = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  mf.host_permissions = [...(mf.host_permissions || []), '<all_urls>'];
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(mf, null, 2));
  return dir;
}

test('Chrome extension end to end against the mock core', { skip: !canRun && 'no Chromium/puppeteer-core', timeout: 120000 }, async () => {
  const { server, log } = createMockCore();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const core = `http://127.0.0.1:${server.address().port}`;
  const extDir = stageExtension();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-prof-'));
  const browser = await puppeteer.launch({
    executablePath: CHROME, headless: true, userDataDir: profile, pipe: true, enableExtensions: [extDir],
    args: ['--no-sandbox', `--disable-extensions-except=${extDir}`, `--load-extension=${extDir}`],
  });
  const errors = [];
  const watch = (page, name) => {
    page.on('console', (m) => { if (m.type() === 'error') errors.push(`${name}: ${m.text()}`); });
    page.on('pageerror', (e) => errors.push(`${name}: ${e.message}`));
  };
  const shot = async (page, name) => { if (SHOTS) { fs.mkdirSync(SHOTS, { recursive: true }); await page.screenshot({ path: path.join(SHOTS, `${name}.png`) }); } };

  try {
    const swTarget = await browser.waitForTarget((t) => t.type() === 'service_worker' && t.url().endsWith('/background.js'), { timeout: 15000 });
    const extId = new URL(swTarget.url()).host;
    // MV3 service workers can be stopped and restarted at any time, so find the live one per call.
    const sw = {
      async evaluate(fn, ...args) {
        for (let i = 0; ; i++) {
          try {
            const t = await browser.waitForTarget((x) => x.type() === 'service_worker' && x.url().endsWith('/background.js'), { timeout: 10000 });
            return await (await t.worker()).evaluate(fn, ...args);
          } catch (e) {
            if (i >= 4 || !/target|detached|closed|context/i.test(e.message)) throw e;
            await sleep(300);
          }
        }
      },
    };

    // 1. Options page: the equal first-run choices with nothing picked. The mock is a Teknik Core from before the
    //    device link, so Connect falls back to pasting a key: a wrong key is refused, the right one is saved.
    await sw.evaluate((p) => chrome.storage.local.set({ devLocalCorePorts: [p] }), await closedPort());
    const opts = await browser.newPage();
    watch(opts, 'options');
    await opts.setViewport({ width: 760, height: 560, deviceScaleFactor: 2 });
    await opts.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'dark' }]);
    await opts.goto(`chrome-extension://${extId}/options.html`);
    await opts.waitForSelector('#choice-core');
    assert.deepEqual(await opts.$$eval('.choice', (b) => b.map((x) => [x.id, x.getAttribute('aria-checked')])),
      [['choice-chat', 'false'], ['choice-core', 'false']], 'two choices, none preselected, no "run it here" in a browser');
    assert.equal(await opts.$eval('#mode-body', (n) => n.children.length), 0, 'no form until the person picks');
    await opts.click('#choice-core');
    await opts.waitForSelector('#setup-url');
    assert.equal(await opts.$eval('#setup-url', (n) => n.value), '', 'no Teknik Core address is built in');
    await opts.click('#setup-connect');
    await opts.waitForFunction(() => /Type the address/.test(document.querySelector('#setup-msg').textContent));
    await opts.evaluate((u) => { document.querySelector('#setup-url').value = u; }, core);
    await opts.click('#setup-connect');
    await opts.waitForFunction(() => /too old for sign-in by approval/.test(document.querySelector('#setup-msg').textContent));
    assert.equal(await opts.$eval('#key-box', (n) => n.classList.contains('hidden')), false, 'falls back to an API key');
    await opts.type('#setup-key', 'tk_wrong');
    await opts.click('#setup-save');
    await opts.waitForFunction(() => /not accepted/.test(document.querySelector('#setup-msg').textContent));
    await opts.evaluate(() => { document.querySelector('#setup-key').value = ''; });
    await opts.type('#setup-key', 'tk_test');
    await opts.click('#setup-save');
    await opts.waitForFunction(() => /Connected as owner/.test(document.querySelector('#setup-msg').textContent));
    await shot(opts, '01-options');
    const stored = await sw.evaluate(() => chrome.storage.local.get(['coreUrl', 'apiKey']));
    assert.equal(stored.apiKey, 'tk_test');
    assert.equal(stored.coreUrl, core);

    // 2. A normal web page to read, and the side panel in its own window pinned to that tab.
    const web = await browser.newPage();
    await web.goto(`${core}/test-page`);
    await web.evaluate(() => { const r = document.createRange(); r.selectNodeContents(document.getElementById('p1')); getSelection().addRange(r); });
    const tabId = await sw.evaluate(async (u) => (await chrome.tabs.query({ url: u + '/test-page' }))[0].id, core);
    await sw.evaluate((id, extUrl) => chrome.windows.create({ url: `${extUrl}?tab=${id}`, type: 'popup', width: 420, height: 820 }), tabId, `chrome-extension://${extId}/sidepanel.html`);
    const panelTarget = await browser.waitForTarget((t) => t.url().includes('/sidepanel.html'));
    const panel = await panelTarget.page();
    watch(panel, 'panel');
    await panel.setViewport({ width: 400, height: 760, deviceScaleFactor: 2 });
    await panel.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'dark' }]);
    await panel.waitForFunction(() => document.querySelector('#status-dot').classList.contains('online'), { timeout: 10000 });
    const modelOpts = await panel.$$eval('#model option', (o) => o.map((x) => x.textContent));
    // The mock is a Core from before the rename (old ids only): the roles still show as Main, Quick, Coder.
    assert.deepEqual(modelOpts, ['Main', 'Quick', 'Coder']);
    // Availability lives in a tooltip, never in the label.
    assert.deepEqual(await panel.$$eval('#model option', (o) => o.map((x) => !!x.dataset.offline)), [false, false, true]);
    assert.equal(await panel.$eval('#offline-notice', (n) => n.classList.contains('hidden')), true, 'no offline notice while a computer is online');
    assert.match(await panel.$eval('#status', (n) => n.getAttribute('aria-label')), /online/);

    // 3. Send a message that needs a tool approval; approve it.
    await panel.type('#input', 'Please run something on my PC');
    await panel.keyboard.press('Enter');
    await panel.waitForSelector('.tool.pending-approval .approve button.primary', { timeout: 10000 });
    await shot(panel, '02-approval');
    await panel.click('.tool.pending-approval .approve button.primary');
    await panel.waitForFunction(() => /Finished\./.test(document.querySelector('.msg.assistant:last-child').textContent), { timeout: 10000 });
    await panel.waitForFunction(() => !document.querySelector('#btn-send').classList.contains('hidden'));
    assert.deepEqual(log.approvals.at(-1).approve, true);
    assert.equal(log.sends.at(-1).source, 'chrome', 'conversation was created with source chrome');
    const toolState = await panel.$eval('.tool', (t) => t.className + '|' + t.querySelector('.state').textContent);
    assert.match(toolState, /ok\|Done/);
    assert.ok(await panel.$('.msg.assistant pre .copy'), 'code block got a copy button');
    await shot(panel, '03-approved');

    // 4. Use this page.
    await panel.click('#btn-page');
    await panel.waitForSelector('#attach-row .chip');
    await panel.type('#input', 'What should I know?');
    await panel.click('#btn-send');
    await panel.waitForFunction(() => /I read the page/.test(document.querySelector('.msg.assistant:last-child').textContent), { timeout: 10000 });
    const sentPage = log.sends.at(-1).body.content;
    assert.match(sentPage, /^\[Page context\]\nTitle: Mock Test Page\nURL: http:\/\/127\.0\.0\.1:\d+\/test-page\nSelected text:\nTomatoes need about six hours/);
    assert.match(sentPage, /Water deeply twice a week\.\n\[\/Page context\]\n\nWhat should I know\?$/);
    assert.match(await panel.$eval('.msg.user:nth-last-child(2) details.ctx summary', (s) => s.textContent), /With page: Mock Test Page/);
    await shot(panel, '04-page');

    // 5. Screenshot of the tab, sent as an image part.
    await panel.click('#btn-shot');
    await panel.waitForSelector('#attach-row .chip img', { timeout: 10000 });
    await panel.type('#input', 'What do you see?');
    await panel.click('#btn-send');
    await panel.waitForFunction(() => /I can see 1 image/.test(document.querySelector('.msg.assistant:last-child').textContent), { timeout: 10000 });
    const parts = log.sends.at(-1).body.content;
    assert.equal(parts[0].type, 'text');
    assert.match(parts[1].image_url.url, /^\/api\/files\/[\w-]+$/);
    await panel.waitForFunction(() => { const i = document.querySelector('.msg.user .imgs img'); return i && i.src.startsWith('blob:') && i.naturalWidth > 0; }, { timeout: 5000 });
    await shot(panel, '05-screenshot');

    // 6. Recent chats show only Chrome chats; reopening one renders its history.
    await panel.click('#btn-history');
    await panel.waitForSelector('#recent .item');
    const titles = await panel.$$eval('#recent .item', (b) => b.map((x) => x.textContent));
    assert.ok(!titles.includes('From the app'), 'chats from other apps are filtered out');
    assert.equal(titles.length, 1);
    await shot(panel, '06-recent');
    await panel.click('#btn-new');
    await panel.waitForSelector('#welcome');
    await openRecent(panel);
    await panel.waitForFunction(() => document.querySelectorAll('.msg.user').length === 3);
    assert.ok(await panel.$('.tool .state'), 'tool rows come back from history');

    // 7. Stop a long answer.
    await panel.click('#btn-new');
    await panel.type('#input', 'slow please');
    await panel.click('#btn-send');
    await panel.waitForFunction(() => document.querySelector('.msg.assistant:last-child').textContent.includes('word word'), { timeout: 10000 });
    const abortedBefore = log.aborted;
    await panel.click('#btn-stop');
    await panel.waitForFunction(() => /Stopped/.test(document.querySelector('.msg.assistant:last-child').textContent));
    for (let i = 0; i < 30 && log.aborted === abortedBefore; i++) await sleep(100);
    assert.equal(log.aborted, abortedBefore + 1, 'the request to the core was cancelled');

    // 8. Context menu hand-offs (the menu itself cannot be clicked headless; the worker writes the same record).
    await sw.evaluate(() => chrome.storage.session.set({ pending: { id: Date.now(), type: 'selection', selection: 'Tomatoes need sun', title: 'Mock Test Page', url: 'x' } }));
    await panel.waitForFunction(() => document.querySelector('#input').value.includes('> Tomatoes need sun'));
    await panel.evaluate(() => { document.querySelector('#input').value = ''; });
    await sw.evaluate(() => chrome.storage.session.set({ pending: { id: Date.now(), type: 'summarize', title: 'Mock Test Page', url: 'x', page: { title: 'Mock Test Page', url: 'http://x/', selection: '', text: 'Body text' } } }));
    await panel.waitForFunction(() => /I read the page/.test((document.querySelector('.msg.assistant:last-child') || {}).textContent || ''), { timeout: 10000 });
    assert.match(log.sends.at(-1).body.content, /Page text:\nBody text\n\[\/Page context\]\n\nSummarize this page\.$/);

    // 9. Narrow panels (Firefox sidebar 300-360 px, Chrome side panel 360-500): no sideways scroll,
    //    a one-line header and one row of composer controls at every width.
    const NARROW = process.env.EXT_NARROW_SHOTS || '';
    await panel.click('#btn-new');
    await panel.waitForSelector('#welcome');
    for (const [width, scheme] of [[300, 'dark'], [340, 'dark'], [420, 'dark'], [340, 'light']]) {
      await panel.setViewport({ width, height: 640, deviceScaleFactor: 2 });
      await panel.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: scheme }]);
      await sleep(150);
      const m = await panel.evaluate(() => {
        const vis = (n) => n.offsetParent !== null && getComputedStyle(n).display !== 'none';
        const tools = [...document.querySelectorAll('.tools-row > *')].filter((n) => vis(n) && !n.classList.contains('spacer'));
        const head = [...document.querySelectorAll('header.top > *')].filter((n) => vis(n) && !n.classList.contains('spacer'));
        const mid = (n) => { const r = n.getBoundingClientRect(); return Math.round(r.top + r.height / 2); };
        const last = (arr) => arr[arr.length - 1].getBoundingClientRect();
        return {
          scroll: document.documentElement.scrollWidth, inner: window.innerWidth,
          headH: document.querySelector('header.top').getBoundingClientRect().height,
          headRows: new Set(head.map(mid)).size, headRight: last(head).right,
          toolRows: new Set(tools.map(mid)).size, toolsRight: last(tools).right,
          labelLines: Math.round(document.querySelector('#status').getBoundingClientRect().height / 16),
        };
      });
      assert.ok(m.scroll <= m.inner, `${width}px: no sideways scroll (${m.scroll} > ${m.inner})`);
      assert.ok(m.headH <= 52 && m.headRows === 1, `${width}px: header is one line (h=${m.headH}, rows=${m.headRows})`);
      assert.ok(m.headRight <= width, `${width}px: header buttons fit (${m.headRight})`);
      assert.equal(m.toolRows, 1, `${width}px: composer controls on one row`);
      assert.ok(m.toolsRight <= width - 8, `${width}px: send button fits (${m.toolsRight})`);
      assert.ok(m.labelLines <= 2, `${width}px: status never wraps`);
      if (NARROW) { fs.mkdirSync(NARROW, { recursive: true }); await panel.screenshot({ path: path.join(NARROW, `panel-${width}-${scheme}.png`) }); }
    }
    // The offline notice replaces "(offline)" labels when nothing can answer.
    await panel.setViewport({ width: 340, height: 640, deviceScaleFactor: 2 });
    await panel.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'dark' }]);
    await panel.evaluate(() => { setStatus('offline', 'No computer online', 'Offline'); setNotice('Your computer is offline. Teknik can still answer if you add a provider in the app.'); });
    assert.equal(await panel.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    if (NARROW) await panel.screenshot({ path: path.join(NARROW, 'panel-340-offline.png') });
    await panel.evaluate(() => setNotice(''));
    await panel.setViewport({ width: 400, height: 760, deviceScaleFactor: 2 });

    // 10. Light mode looks right too.
    await panel.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'light' }]);
    await openRecent(panel);
    await panel.waitForFunction(() => document.querySelectorAll('.msg.user').length >= 1);
    await sleep(200);
    await shot(panel, '07-light');

    const realErrors = errors.filter((e) => !/Failed to load resource: the server responded with a status of (401|404)/.test(e) && !lookedHere(e));
    assert.deepEqual(realErrors, [], 'no console errors');
  } finally {
    await browser.close();
    server.close();
    fs.rmSync(extDir, { recursive: true, force: true });
    fs.rmSync(profile, { recursive: true, force: true });
  }
});

// Launches Chromium with a fresh staged copy of the extension; returns its id and a service worker helper.
async function launchExtension() {
  const extDir = stageExtension();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-prof-'));
  const browser = await puppeteer.launch({
    executablePath: CHROME, headless: true, userDataDir: profile, pipe: true, enableExtensions: [extDir],
    args: ['--no-sandbox', `--disable-extensions-except=${extDir}`, `--load-extension=${extDir}`],
  });
  const swTarget = await browser.waitForTarget((t) => t.type() === 'service_worker' && t.url().endsWith('/background.js'), { timeout: 15000 });
  const extId = new URL(swTarget.url()).host;
  const sw = async (fn, ...args) => {
    for (let i = 0; ; i++) {
      try {
        const t = await browser.waitForTarget((x) => x.type() === 'service_worker' && x.url().endsWith('/background.js'), { timeout: 10000 });
        return await (await t.worker()).evaluate(fn, ...args);
      } catch (e) {
        if (i >= 4 || !/target|detached|closed|context/i.test(e.message)) throw e;
        await sleep(300);
      }
    }
  };
  const close = async () => { await browser.close(); fs.rmSync(extDir, { recursive: true, force: true }); fs.rmSync(profile, { recursive: true, force: true }); };
  return { browser, extId, sw, close };
}

test('Chrome extension signs in to a real Teknik Core by device link', { skip: !canRun && 'no Chromium/puppeteer-core', timeout: 120000 }, async () => {
  const db = require('../core/db');
  const auth = require('../core/auth');
  const { createServer } = require('../core/server');
  await db.migrate();
  await auth.createApiKey('owner', 'setup'); // makes the owner account
  const uid = (await db.query("SELECT id FROM users WHERE name = 'owner'")).rows[0].id;
  const cookie = (await auth.createSession(uid, 'test-browser')).secret;
  const core = createServer();
  await new Promise((r) => core.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${core.address().port}`;
  const asOwner = async (method, p, body) => {
    const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json', cookie: `tk_session=${cookie}`, 'x-teknik-app': '1' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, json: await r.json().catch(() => null) };
  };
  const ext = await launchExtension();
  const errors = [];
  try {
    await ext.sw((p) => chrome.storage.local.set({ devLocalCorePorts: [p] }), await closedPort());
    const opts = await ext.browser.newPage();
    opts.on('pageerror', (e) => errors.push(e.message));
    opts.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    await opts.goto(`chrome-extension://${ext.extId}/options.html`);
    await opts.waitForSelector('#choice-chat');
    assert.equal(await opts.$$eval('.choice[aria-checked="true"]', (b) => b.length), 0, 'nothing preselected');
    const shot = async (name) => { if (SHOTS) { fs.mkdirSync(SHOTS, { recursive: true }); await opts.screenshot({ path: path.join(SHOTS, `${name}.png`) }); } };
    await shot('10-first-run');
    // The own-provider choice is a full equal: its form opens with no hosted address in it.
    await opts.click('#choice-chat');
    await opts.waitForSelector('#loc-preset');
    assert.doesNotMatch(await opts.$eval('#loc-url', (n) => n.value), /teknik\.sh/);
    await opts.click('#choice-core');
    await opts.waitForSelector('#setup-url');
    await opts.evaluate((u) => { document.querySelector('#setup-url').value = u; }, base);

    const showCode = async () => {
      await opts.click('#setup-connect');
      await opts.waitForFunction(() => document.querySelector('#link-code').textContent.length === 9 && !document.querySelector('#link-box').classList.contains('hidden'), { timeout: 10000 });
      return opts.$eval('#link-code', (n) => n.textContent);
    };
    const pendingFor = async (code) => (await asOwner('GET', `/api/device/pending?user_code=${code}`)).json.data;

    // a. Cancel while waiting: nothing is saved and the waiting link stays undecided.
    let code = await showCode();
    await opts.click('#link-cancel');
    await opts.waitForFunction(() => /Sign-in stopped/.test(document.querySelector('#setup-msg').textContent));
    assert.equal((await ext.sw(() => chrome.storage.local.get('apiKey'))).apiKey, undefined);

    // b. Denied in Teknik: the extension says so and saves nothing.
    code = await showCode();
    let [link] = await pendingFor(code);
    assert.equal((await asOwner('POST', `/api/device/${link.id}/deny`)).status, 200);
    await opts.waitForFunction(() => /turned down/.test(document.querySelector('#setup-msg').textContent), { timeout: 15000 });
    assert.equal((await ext.sw(() => chrome.storage.local.get('apiKey'))).apiKey, undefined);

    // c. Approved in Teknik: the extension collects a scoped key and keeps the address as typed.
    code = await showCode();
    assert.match(code, /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
    assert.equal(await opts.$eval('#link-open', (a) => a.getAttribute('href')), `${base}/link?code=${code}`);
    await shot('11-device-link-code');
    [link] = await pendingFor(code);
    assert.equal(link.client, 'extension');
    assert.equal(link.name, 'Chrome extension', 'the Teknik app asks "Chrome wants to connect"');
    assert.deepEqual(link.scopes, ['chat', 'conversations', 'files', 'tools']);
    assert.equal((await asOwner('POST', `/api/device/${link.id}/approve`, {})).status, 200);
    await opts.waitForFunction(() => /Connected as owner/.test(document.querySelector('#setup-msg').textContent), { timeout: 15000 });
    await shot('12-connected');
    const stored = await ext.sw(() => chrome.storage.local.get(['coreUrl', 'apiKey', 'mode']));
    assert.equal(stored.coreUrl, base);
    assert.equal(stored.mode, 'core');
    assert.match(stored.apiKey, /^tk_/);
    const me = await fetch(`${base}/api/me`, { headers: { authorization: `Bearer ${stored.apiKey}` } });
    assert.equal(me.status, 200, 'the collected key works');

    // d. The side panel now starts connected, and the settings remember the choice.
    const panel = await ext.browser.newPage();
    await panel.goto(`chrome-extension://${ext.extId}/sidepanel.html`);
    await panel.waitForSelector('#composer:not(.hidden)', { timeout: 10000 });
    assert.equal(await panel.$eval('#setup', (n) => n.classList.contains('hidden')), true);
    await opts.reload();
    await opts.waitForSelector('#choice-core[aria-checked="true"]');
    await opts.waitForFunction((u) => document.querySelector('#setup-url').value === u, {}, base);
    assert.deepEqual(errors.filter((e) => !/status of (400|403|404|429)/.test(e) && !lookedHere(e)), [], 'no console errors');
  } finally {
    await ext.close();
    core.closeAllConnections?.(); core.close();
    await auth.stopRevokeListener().catch(() => {});
    await db.pool.end();
  }
});
