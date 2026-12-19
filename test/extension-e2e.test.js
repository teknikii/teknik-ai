'use strict';
// Loads the real unpacked Chrome extension in headless Chromium against the mock core
// (extension/dev/mock-core.js) and drives the side panel like a person would.
// Skips itself when Chromium or puppeteer-core is not available.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createMockCore } = require('../extension/dev/mock-core');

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

    // 1. Options page: wrong key is refused, right key is saved.
    const opts = await browser.newPage();
    watch(opts, 'options');
    await opts.setViewport({ width: 760, height: 560, deviceScaleFactor: 2 });
    await opts.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'dark' }]);
    await opts.goto(`chrome-extension://${extId}/options.html`);
    await opts.waitForSelector('#setup-url');
    await opts.evaluate((u) => { document.querySelector('#setup-url').value = u; }, core);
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

    const realErrors = errors.filter((e) => !/Failed to load resource: the server responded with a status of 401/.test(e));
    assert.deepEqual(realErrors, [], 'no console errors');
  } finally {
    await browser.close();
    server.close();
    fs.rmSync(extDir, { recursive: true, force: true });
    fs.rmSync(profile, { recursive: true, force: true });
  }
});
