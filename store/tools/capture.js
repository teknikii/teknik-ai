// Captures real Teknik for Chrome side panel screenshots against a mock core with realistic replies.
const fs = require('fs'); const os = require('os'); const path = require('path');
const puppeteer = require(process.env.PUPPETEER_CORE || 'puppeteer-core');
const { createMockCore } = require('./store-mock');
const OUT = process.env.RAW_DIR || path.join(__dirname, 'raw'); fs.mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  const { server } = createMockCore(); await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const core = `http://127.0.0.1:${server.address().port}`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-ext-'));
  fs.cpSync(path.join(__dirname, '..', '..', 'extension'), dir, { recursive: true, filter: (s) => !s.includes(`${path.sep}dev`) });
  const mf = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'))); mf.host_permissions.push('<all_urls>'); fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(mf));
  const browser = await puppeteer.launch({ executablePath: process.env.CHROME || '/usr/lib/chromium/chromium', headless: true, userDataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'tp-')), pipe: true, enableExtensions: [dir],
    args: ['--no-sandbox', `--disable-extensions-except=${dir}`, `--load-extension=${dir}`] });
  const swT = await browser.waitForTarget((t) => t.type() === 'service_worker' && t.url().endsWith('/background.js'));
  const extId = new URL(swT.url()).host;
  const sw = async (fn, ...a) => { const t = await browser.waitForTarget((x) => x.type() === 'service_worker' && x.url().endsWith('/background.js')); return (await t.worker()).evaluate(fn, ...a); };
  const errors = [];
  const opts = await browser.newPage(); opts.on('pageerror', (e) => errors.push(e.message));
  await opts.setViewport({ width: 760, height: 560, deviceScaleFactor: 2 });
  await opts.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'dark' }]);
  await opts.goto(`chrome-extension://${extId}/options.html`); await sleep(500);
  await opts.evaluate((u) => { document.querySelector('#setup-url').value = u; }, core);
  await opts.type('#setup-key', 'tk_test'); await opts.click('#setup-save'); await sleep(1200);
  await opts.evaluate(() => { document.querySelector('#setup-url').value = 'https://core.example.com'; }); await opts.screenshot({ path: `${OUT}/options.png` });
  const web = await browser.newPage(); await web.setViewport({ width: 900, height: 800 }); await web.goto(`${core}/test-page`); await sleep(300);
  await web.screenshot({ path: `${OUT}/article.png` });
  const tabId = await sw(async (u) => (await chrome.tabs.query({ url: u + '/test-page' }))[0].id, core);
  await sw((id, u) => chrome.windows.create({ url: `${u}?tab=${id}`, type: 'popup', width: 420, height: 820 }), tabId, `chrome-extension://${extId}/sidepanel.html`);
  const pt = await browser.waitForTarget((t) => t.url().includes('sidepanel.html'));
  const panel = await pt.page(); panel.on('pageerror', (e) => errors.push(e.message));
  await panel.setViewport({ width: 400, height: 760, deviceScaleFactor: 2 });
  await panel.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'dark' }]); await sleep(800);
  const ask = async (q, before) => { if (before) await before(); await panel.type('#input', q); await panel.click('#btn-send'); await sleep(2600); };
  // 1. summarize the page
  await ask('Summarize this page in three points', async () => { await panel.click('#btn-page'); await sleep(300); });
  await panel.screenshot({ path: `${OUT}/page.png` });
  // 2. selection / explain
  await panel.click('#btn-new'); await sleep(500);
  await ask('Explain the first paragraph in simple terms', async () => { const on = await panel.$eval('#btn-page', (b) => b.getAttribute('aria-pressed')); if (on !== 'true') await panel.click('#btn-page'); await sleep(300); });
  await panel.screenshot({ path: `${OUT}/explain.png` });
  // 3. screenshot
  await panel.click('#btn-new'); await sleep(500);
  const on = await panel.$eval('#btn-page', (b) => b.getAttribute('aria-pressed')); if (on === 'true') { await panel.click('#btn-page'); await sleep(200); }
  await panel.click('#btn-shot'); await sleep(1500);
  await ask('What stands out in this screenshot?');
  await panel.screenshot({ path: `${OUT}/shot.png` });
  // 4. approval
  await panel.click('#btn-new'); await sleep(500);
  await panel.type('#input', 'List the files in my garden plan folder'); await panel.click('#btn-send');
  await panel.waitForSelector('.tool.pending-approval .approve button.primary', { timeout: 10000 }); await sleep(600);
  await panel.screenshot({ path: `${OUT}/approval.png` });
  await panel.click('.tool.pending-approval .approve button.primary'); await sleep(2800);
  await panel.screenshot({ path: `${OUT}/approved.png` });
  // 5. light mode of the summary
  await panel.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'light' }]); await sleep(400);
  await panel.screenshot({ path: `${OUT}/approved-light.png` });
  console.log('errors:', errors); await browser.close(); server.close();
})().catch((e) => { console.error(e); process.exit(1); });
