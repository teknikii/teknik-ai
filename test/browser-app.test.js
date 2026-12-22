'use strict';
// Phase 18 in the app, against app/dev/mock-core.js in Chromium: a Hands-on chat that browses. The approval card says
// why the step asks ("go to a new site, shop.example"), a password step shows how much is typed but never what, and
// offers no "Always allow here"; previews after actions are small, the asked-for screenshot is full size (also after a
// reload); a model that cannot read images gets a note; the chat's browser picker saves meta.browser; Settings >
// Computers shows the browser download (asked first) and computer use with its warning, off unless turned on there.
// Skips without playwright-core or Chromium.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const PW = process.env.PLAYWRIGHT_CORE || '/home/ubuntu/.cache/teknik-testvendor/node_modules/playwright-core';
const CHROME = process.env.CHROMIUM || '/usr/bin/chromium';
const have = fs.existsSync(PW) && fs.existsSync(CHROME);
const SHOTS = process.env.SHOTS || '';

test('browsing in a Hands-on chat: reasons on the approval card, passwords masked, previews and screenshots, Settings card', { skip: !have && 'playwright-core or chromium missing', timeout: 120000 }, async (t) => {
  const { chromium } = require(PW);
  const port = 20000 + Math.floor(Math.random() * 20000);
  const core = spawn(process.execPath, [path.join(ROOT, 'app', 'dev', 'mock-core.js'), String(port)], { stdio: ['ignore', 'pipe', 'pipe'] });
  await new Promise((resolve, reject) => { core.stdout.on('data', (d) => { if (String(d).includes('http://')) resolve(); }); core.on('exit', (c) => reject(new Error(`mock-core exited ${c}`))); });
  const browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
  t.after(async () => { await browser.close(); core.kill(); });
  const page = await (await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: SHOTS ? 2 : 1 })).newPage();
  const errors = [];
  page.on('pageerror', (e) => { errors.push(e.message); if (process.env.DEBUG_STACK) console.log(e.stack); });
  const patches = [];
  page.on('request', (r) => { if (r.method() === 'PATCH' && /\/api\/conversations\//.test(r.url())) patches.push(r.postDataJSON()); });
  // Browsers paired through the Teknik extension (core/browser-endpoint.js on wp/extension-v3).
  const unpaired = [];
  await page.route('**/api/browser/endpoints**', async (route) => {
    const req = route.request();
    if (req.method() === 'DELETE') { unpaired.push(req.url().split('/').pop()); return route.fulfill({ json: { ok: true } }); }
    return route.fulfill({ json: { data: [{ id: 7, name: 'Chrome on laptop', connected: true }, { id: 8, name: 'Firefox on desk', connected: false }] } });
  });

  await page.goto(`http://127.0.0.1:${port}/`);
  await page.waitForSelector('#login:not([hidden])');
  await page.fill('#login-password', 'teknik');
  await page.click('#login-form button[type=submit]');
  await page.waitForSelector('.conv-item');
  await page.click('#place-chip'); await page.click('#place-menu [data-mode="cowork"]');
  await page.waitForSelector('#cowork-banner:not([hidden])');
  // The chat's browser: the AI's own on the computer by default, or yours through the extension.
  await page.waitForSelector('#cowork-browser-pick:not([hidden])');
  await page.waitForFunction(() => /Chrome on laptop/.test(document.querySelector('#cowork-browser option[value="your-browser"]').title));
  assert.deepEqual(await page.locator('#cowork-browser option').allTextContents(), ['Its own', 'Yours'], 'short options; the full meaning is the tooltip');
  assert.match(await page.locator('#cowork-browser option[value="your-browser"]').getAttribute('title'), /Teknik extension: Chrome on laptop$/, 'only connected browsers are named');
  assert.equal(await page.inputValue('#cowork-browser'), 'computer');

  await page.fill('#input', 'browse the shop, no vision');
  await page.click('#send-btn');

  // 1. A new site: the reason, the address, and "Always allow here" for that site.
  await page.waitForSelector('.tool-approve .ap-card');
  let card = page.locator('.tool-approve .ap-card').last();
  assert.equal(await card.locator('.ap-q').textContent(), 'Teknik wants to go to a new site, shop.example (on my-computer). Allow it?');
  assert.deepEqual(await card.locator('.ap-code').allTextContents(), ['https://shop.example/']);
  assert.deepEqual(await card.locator('.ap-btn').evaluateAll((bs) => bs.map((b) => b.firstChild.textContent)), ['Allow once', 'Always allow here', 'Refuse']);
  assert.match(await card.locator('.ap-always').getAttribute('title'), /Allow everything on shop\.example from now on without asking \(passwords and card numbers still ask\)/);
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'browser-approval-site.png') });
  await card.locator('.ap-once').click();

  // 2. A password field: masked, only once or refuse.
  await page.waitForFunction(() => document.querySelectorAll('.tool-approve .ap-card').length === 1 && /password/.test(document.querySelector('.tool-approve .ap-q').textContent));
  card = page.locator('.tool-approve .ap-card').last();
  assert.equal(await card.locator('.ap-q').textContent(), 'Teknik wants to type into a password field (textbox "Password") (on my-computer). Allow it?');
  const res = await card.locator('.ap-code').allTextContents();
  assert.deepEqual(res, ['e3: \u2022\u2022\u2022\u2022\u2022\u2022\u2022 (7 characters)']);
  assert.deepEqual(await card.locator('.ap-btn').evaluateAll((bs) => bs.map((b) => b.firstChild.textContent)), ['Allow once', 'Refuse']);
  assert.ok(!(await page.locator('.turn').last().locator('.tool-head').allTextContents()).join(' ').includes('hunter2'), 'the typed text is not in the tool summaries');
  assert.ok(!(await page.locator('.turn').last().locator('.tool-body pre').allTextContents()).join(' ').includes('hunter2'), 'the typed text is not in the Input block');
  assert.ok((await page.locator('.tool-head').allTextContents()).some((x) => /e3, 7 characters/.test(x)));
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'browser-approval-password.png') });
  await card.locator('.ap-once').click();

  // 3. Previews after actions are small; the screenshot is full size; the no-vision note shows.
  await page.waitForSelector('.turn-actions');
  assert.equal(await page.locator('.gen-image.tool-shot').count(), 2);
  assert.equal(await page.locator('.gen-image:not(.tool-shot)').count(), 1);
  assert.equal(await page.locator('.gen-image:not(.tool-shot)').getAttribute('alt'), 'Screenshot of the page');
  assert.equal(await page.locator('.gen-image.tool-shot').first().getAttribute('alt'), 'Screenshot of the page');
  const small = await page.locator('.gen-image.tool-shot').first().evaluate((n) => n.getBoundingClientRect().width);
  assert.ok(small <= 320, `preview is small (${small})`);
  assert.match(await page.locator('.notice.soft').last().textContent(), /cannot see images.*reads images/);
  assert.equal(await page.locator('.tool[data-state="ok"]').count(), 3);
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'browser-chat.png') });

  // 4. After a reload the same pictures come back the same size.
  await page.reload();
  await page.waitForSelector('.tool .tool-computer');
  await page.waitForSelector('.gen-image');
  assert.equal(await page.locator('.gen-image.tool-shot').count(), 2);
  assert.equal(await page.locator('.gen-image:not(.tool-shot)').count(), 1);

  // 5. The browser picker saves meta.browser on the chat.
  await page.waitForSelector('#cowork-browser-pick:not([hidden])');
  await page.selectOption('#cowork-browser', 'your-browser');
  await page.waitForFunction(() => document.querySelector('#cowork-browser').value === 'your-browser');
  for (let i = 0; i < 40 && !patches.length; i++) await page.waitForTimeout(50);
  assert.deepEqual(patches.at(-1), { meta: { browser: 'your-browser' } });

  // 6. Settings > Computers: the browser card (download asked first) and computer use with its warning.
  const posted = [];
  await page.route('**/api/engines', (route) => route.fulfill({ json: { data: [{ name: 'my-computer', version: '0.10.3', models: [], admin_ops: [] }], latest_version: '0.10.3' } }));
  await page.route('**/api/computers/my-computer/browser', async (route) => {
    const req = route.request();
    if (req.method() === 'POST') { posted.push(req.postDataJSON()); return route.fulfill({ json: { browser: { ready: true } } }); }
    return route.fulfill({ json: { browser: { ready: false, engine: null, download: { name: 'Chromium headless shell 149.0.7827.55', size: 119778157 }, can_show_window: true, show_window: false, sandbox: 'chromium' }, computer_use: { on: false, ready: false, platform: 'linux', hotkey: 'Ctrl+Alt+Shift+Esc' } } });
  });
  await page.goto(`http://127.0.0.1:${port}/models/pc/my-computer`);
  await page.waitForSelector('.eng-hands .eng-browser-install');
  const hands = page.locator('.eng-hands');
  assert.match(await hands.textContent(), /not installed yet \(Chromium headless shell 149\.0\.7827\.55, 120 MB\)/);
  assert.match(await hands.locator('.eng-warn').textContent(), /see the whole screen and use the mouse and keyboard in any app/);
  assert.match(await hands.locator('.eng-cu-off').textContent(), /Only someone at my-computer can turn it on: in the Teknik app on that computer, open This computer and switch on Desktop control/);
  assert.equal(await hands.locator('.eng-cu-turn-off').count(), 0);
  let dialog = '';
  page.once('dialog', (d) => { dialog = d.message(); d.accept(); });
  await hands.locator('.eng-browser-install').click();
  for (let i = 0; i < 40 && !posted.length; i++) await page.waitForTimeout(50);
  assert.match(dialog, /Download Chromium headless shell .* \(120 MB\) to my-computer\? The files are checked against pinned checksums/);
  assert.deepEqual(posted[0], { confirm: true, action: 'install' });
  // Settings > Computers lists the paired browsers, connected or not, with Unpair.
  const rows = page.locator('.cm-row.cm-browser');
  assert.deepEqual(await rows.locator('.cm-name').allTextContents(), ['Chrome on laptop', 'Firefox on desk']);
  assert.match(await rows.nth(1).textContent(), /Not connected/);
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'browser-settings.png') });
  page.once('dialog', (d) => { dialog = d.message(); d.accept(); });
  await rows.nth(1).locator('.cm-forget').click();
  for (let i = 0; i < 40 && !unpaired.length; i++) await page.waitForTimeout(50);
  assert.match(dialog, /Unpair Firefox on desk\?/);
  assert.deepEqual(unpaired, ['8']);
  assert.deepEqual(errors, []);
});
