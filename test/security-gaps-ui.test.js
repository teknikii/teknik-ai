'use strict';
// S10/S11 in the browser: Settings > Activity shows sign-ins and storage use, on desktop and phone.
// Real Core + the real app in Chromium. Skips if playwright-core or Chromium is missing.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const fs = require('fs');

const PW = process.env.PLAYWRIGHT_CORE || '/tmp/claude-1001/-srv/3a895e85-f957-5a6e-a91d-0afd13916c91/scratchpad/appvendor/node_modules/playwright-core';
const CHROME = process.env.CHROMIUM || '/usr/bin/chromium';
const have = fs.existsSync(PW) && fs.existsSync(CHROME);

const envFile = fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8');
process.env.DATABASE_URL = envFile.match(/DATABASE_URL=(.*)/)[1].replace(/\/teknik_ai$/, `/${process.env.TEKNIK_TEST_DB || 'teknik_ai_test_sec2'}`);
process.env.NODE_ENV = 'test';
process.env.TEKNIK_FILES_DIR = path.join(require('os').tmpdir(), `teknik-sec2ui-files-${process.pid}`);

test('Settings > Activity lists sign-ins and shows storage', { skip: !have && 'playwright-core or chromium missing' }, async () => {
  const db = require('../core/db');
  const auth = require('../core/auth');
  const nodes = require('../core/nodes');
  const { createServer } = require('../core/server');
  const { chromium } = require(PW);
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await db.migrate();
  await auth.setPassword('owner', 'activity ui pass 123');
  const core = createServer();
  await new Promise((r) => core.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${core.address().port}`;
  const browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
  const errors = [];
  try {
    for (const view of [{ viewport: { width: 1280, height: 800 } }, { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true }]) {
      const page = await (await browser.newContext({ ...view, deviceScaleFactor: process.env.SHOTS ? 2 : 1 })).newPage();
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(base + '/');
      await page.fill('#login-password', 'wrong one');
      await page.click('#login-form button[type=submit]');
      await page.waitForTimeout(300);
      await page.fill('#login-password', 'activity ui pass 123');
      await page.click('#login-form button[type=submit]');
      await page.waitForSelector('#shell:not([hidden])');
      await page.evaluate(() => fetch('/api/files?name=note.txt', { method: 'POST', headers: { 'content-type': 'text/plain', 'x-teknik-app': '1' }, body: 'hello' }));
      await page.evaluate(() => document.querySelector('[data-open-settings], #settings-btn, .settings-btn, button[aria-label="Settings"]').click());
      // RD2: Settings is one page of groups; Activity is under Keys, SSH and devices (a list on phones).
      if (await page.locator('.sp-pick').isVisible()) await page.selectOption('.sp-pick', 'keys'); else await page.click('#settings-nav .sn-item[data-group="keys"]');
      await page.waitForSelector('.act-row');
      const text = await page.locator('.panel').last().innerText();
      assert.match(text, /Activity/);
      assert.match(text, /Signed in/);
      assert.match(text, /Wrong password/);
      assert.match(text, /of 2\.0 GB used by \d+ files/);
      await page.selectOption('.act-tools select', 'auth');
      await page.waitForTimeout(300);
      const rows = await page.locator('.act-what').allInnerTexts();
      assert.ok(rows.length >= 2 && rows.every((r) => /Signed in|Wrong password|Signed out|Second step/.test(r)), rows.join('|'));
      const sideScroll = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
      assert.equal(sideScroll, false, 'no sideways scroll');
      if (process.env.SHOTS) await page.screenshot({ path: path.join(process.env.SHOTS, `activity-${view.isMobile ? 'phone' : 'desktop'}.png`) });
      await page.context().close();
    }
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    nodes.closeAll(); core.closeAllConnections?.(); core.close(); await auth.stopRevokeListener?.(); await db.pool.end();
  }
});
