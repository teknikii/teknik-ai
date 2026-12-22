'use strict';
// Pairing the extension with the Teknik app on this computer, in the app: a waiting request opens the
// "Firefox wants to connect" sheet with the same code and Allow / Deny (also in Waiting for you), and the /link page on
// the app's own Core, opened from this computer without a session, says "Approve this in the Teknik app on this
// computer" instead of asking for a password the owner never set. Against app/dev/mock-core.js in Chromium; skips
// without playwright-core or Chromium.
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
const ITEM = { id: 'device:0b8f2f1e-6a51-4f0e-9a8e-2f1d0d7f4a11', kind: 'device', here: true, tool: null, title: 'Firefox wants to connect', code: 'PJPW-YX5M', client: 'extension',
  name: 'Firefox extension', scopes: ['chat', 'conversations', 'files', 'tools'], arguments: { code: 'PJPW-YX5M', address: '127.0.0.1' }, computer: null,
  created_at: new Date().toISOString(), expires_at: new Date(Date.now() + 600000).toISOString(), decisions: ['once', 'refuse'] };

test('the /link page on the app\'s own Core says to approve in the app, not a password; elsewhere it keeps the sign-in', { skip: !have && 'playwright-core or chromium missing', timeout: 120000 }, async (t) => {
  const { chromium } = require(PW);
  const port = 20000 + Math.floor(Math.random() * 20000);
  const core = spawn(process.execPath, [path.join(ROOT, 'app', 'dev', 'mock-core.js'), String(port)], { stdio: ['ignore', 'pipe', 'pipe'] });
  await new Promise((resolve, reject) => { core.stdout.on('data', (d) => { if (String(d).includes('http://')) resolve(); }); core.on('exit', (c) => reject(new Error(`mock-core exited ${c}`))); });
  const browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
  t.after(async () => { await browser.close(); core.kill(); });
  for (const here of [true, false]) {
    const ctx = await browser.newContext({ viewport: { width: 1000, height: 760 }, deviceScaleFactor: SHOTS ? 2 : 1 });
    const page = await ctx.newPage();
    const errors = []; page.on('pageerror', (e) => errors.push(e.message));
    await page.route('**/api/device/here', (route) => route.fulfill({ json: { approve_in_app: here } }));
    await page.goto(`http://127.0.0.1:${port}/link?code=PJPW-YX5M`);
    await page.waitForSelector('#login:not([hidden])');
    if (here) {
      await page.waitForSelector('.link-here');
      assert.equal(await page.locator('.link-here h1').textContent(), 'Approve this in the Teknik app on this computer');
      assert.equal(await page.locator('.link-here-code').textContent(), 'PJPW-YX5M');
      assert.equal(await page.locator('#login-password').isVisible(), false, 'no password form');
      if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'link-page-here.png') });
    } else {
      assert.equal(await page.locator('#login-password').isVisible(), true, 'a remote Core keeps the sign-in');
      assert.equal(await page.locator('.link-here').count(), 0);
    }
    assert.deepEqual(errors, []);
    await ctx.close();
  }
});

test('"Firefox wants to connect": a sheet with the same code, Allow sends once; Waiting for you lists it too', { skip: !have && 'playwright-core or chromium missing', timeout: 120000 }, async (t) => {
  const { chromium } = require(PW);
  const port = 20000 + Math.floor(Math.random() * 20000);
  const core = spawn(process.execPath, [path.join(ROOT, 'app', 'dev', 'mock-core.js'), String(port)], { stdio: ['ignore', 'pipe', 'pipe'] });
  await new Promise((resolve, reject) => { core.stdout.on('data', (d) => { if (String(d).includes('http://')) resolve(); }); core.on('exit', (c) => reject(new Error(`mock-core exited ${c}`))); });
  const browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
  t.after(async () => { await browser.close(); core.kill(); });
  const page = await (await browser.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: SHOTS ? 2 : 1 })).newPage();
  const errors = []; page.on('pageerror', (e) => errors.push(e.message));
  let waiting = [ITEM]; const decided = [];
  await page.route('**/api/approvals', (route) => route.fulfill({ json: { data: waiting, count: waiting.length } }));
  await page.route('**/api/approvals/*/decide', async (route) => {
    decided.push({ id: decodeURIComponent(route.request().url().split('/api/approvals/')[1].split('/')[0]), body: route.request().postDataJSON() });
    waiting = [];
    return route.fulfill({ json: { id: ITEM.id, decision: 'once', status: 'allowed', name: 'Firefox extension', scopes: ITEM.scopes } });
  });
  await page.goto(`http://127.0.0.1:${port}/`);
  await page.fill('#login-password', 'teknik');
  await page.click('#login-form button[type=submit]');
  await page.waitForSelector('.device-ask');
  assert.equal(await page.locator('#device-ask-title').textContent(), 'Firefox wants to connect');
  assert.equal(await page.locator('.device-ask .device-ask-code').textContent(), 'PJPW-YX5M');
  assert.match(await page.locator('.device-ask .device-ask-check').textContent(), /Check that Firefox shows this same code/);
  assert.deepEqual(await page.locator('.device-ask .device-ask-actions button').allTextContents(), ['Deny', 'Allow']);
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'device-ask-sheet.png') });
  // Decide later: it stays in Waiting for you, with the same card.
  await page.click('.device-ask-close');
  assert.equal(await page.locator('.device-ask').count(), 0);
  await page.evaluate(() => { history.pushState({}, '', '/waiting'); dispatchEvent(new PopStateEvent('popstate')); });
  await page.click('#waiting-nav').catch(() => {});
  await page.waitForSelector('.waiting-item[data-id^="device:"]');
  assert.match(await page.locator('.waiting-page').innerText(), /Devices that want to connect[\s\S]*Firefox wants to connect[\s\S]*PJPW-YX5M/);
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'device-ask-waiting.png') });
  await page.locator('.waiting-item[data-id^="device:"] [data-device="allow"]').click();
  await page.waitForFunction(() => document.querySelectorAll('.waiting-item[data-id^="device:"]').length === 0);
  assert.deepEqual(decided, [{ id: ITEM.id, body: { decision: 'once' } }]);
  await page.waitForSelector('.toast');
  assert.match(await page.locator('.toast').last().textContent(), /Firefox is connected/);
  assert.deepEqual(errors, []);
});
