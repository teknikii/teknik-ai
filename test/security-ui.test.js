'use strict';
// Phase 8 in the browser: the Cowork banner warns when the PC has no sandbox; Settings > API keys picks scopes.
// Real Core + fake PC + the real app in Chromium. Skips if playwright-core or Chromium is missing.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const fs = require('fs');
const WebSocket = require('ws');

const PW = process.env.PLAYWRIGHT_CORE || '/tmp/claude-1001/-srv/3a895e85-f957-5a6e-a91d-0afd13916c91/scratchpad/appvendor/node_modules/playwright-core';
const CHROME = process.env.CHROMIUM || '/usr/bin/chromium';
const have = fs.existsSync(PW) && fs.existsSync(CHROME);

const envFile = fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8');
process.env.DATABASE_URL = envFile.match(/DATABASE_URL=(.*)/)[1].replace(/\/teknik_ai$/, `/${process.env.TEKNIK_TEST_DB || 'teknik_ai_test_sec'}`);
process.env.NODE_ENV = 'test';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('sandbox warning and key scopes in the app', { skip: !have && 'playwright-core or chromium missing' }, async () => {
  const db = require('../core/db');
  const auth = require('../core/auth');
  const nodes = require('../core/nodes');
  const { createServer } = require('../core/server');
  const { chromium } = require(PW);
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await db.migrate();
  await auth.setPassword('owner', 'security ui pass 123');
  const core = createServer();
  await new Promise((r) => core.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${core.address().port}`;
  const pc = (sandbox) => new Promise(async (resolve) => {
    const ws = new WebSocket(base.replace('http', 'ws') + '/node/connect', { headers: { authorization: `Bearer ${await auth.createNodeToken('ui-pc')}` } });
    ws.on('open', () => { ws.send(JSON.stringify({ t: 'hello', name: 'ui-pc', version: 'test', models: ['main'], capabilities: { tools: ['pc_shell'], workspace: '/home/me/TeknikWork', sandbox } })); setTimeout(() => resolve(ws), 150); });
    ws.on('error', () => {});
  });
  const browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
  const errors = [];
  try {
    let ws = await pc('none');
    const page = await (await browser.newContext({ viewport: { width: 1280, height: 800 } })).newPage();
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(base + '/');
    await page.fill('#login-password', 'security ui pass 123');
    await page.click('#login-form button[type=submit]');
    await page.waitForSelector('#shell:not([hidden])');
    await page.click('#place-chip'); await page.click('#place-menu [data-mode="cowork"]'); // RD1: Hands-on mode is in the composer's place chip
    await page.waitForSelector('#cowork-banner:not([hidden])');
    await page.waitForFunction(() => document.querySelector('#cowork-banner').textContent.includes('No sandbox'), null, { timeout: 25000 });
    const banner = await page.locator('#cowork-banner').innerText();
    // 0.10.4: a short "No sandbox" chip keeps the strip on one line; the full warning is its tooltip.
    assert.match(banner, /No sandbox/);
    assert.match(await page.locator('#cowork-banner .sandbox-flag').getAttribute('title'), /No sandbox on \S+: commands run with your full user access/);
    assert.equal(await page.locator('#cowork-banner a[href*="security.md#pc-sandbox"]').count(), 1);
    if (process.env.SHOTS) await page.screenshot({ path: path.join(process.env.SHOTS, 'cowork-unsandboxed.png') });

    // PC comes back with bubblewrap working: no warning
    ws.close(); await sleep(300);
    ws = await pc('bwrap');
    await page.reload(); await page.waitForSelector('#shell:not([hidden])');
    await page.click('#place-chip'); await page.click('#place-menu [data-mode="cowork"]'); // RD1: Hands-on mode is in the composer's place chip
    await page.waitForFunction(() => /TeknikWork/.test(document.querySelector('#cowork-banner').textContent), null, { timeout: 25000 });
    assert.doesNotMatch(await page.locator('#cowork-banner').innerText(), /No sandbox/);
    ws.close();

    // Settings > API keys: create a chat-only key
    await page.evaluate(() => document.querySelector('[data-open-settings], #settings-btn, .settings-btn, button[aria-label="Settings"]').click());
    // RD2: Settings is one page of groups; API keys are under Keys, SSH and devices.
    await page.click('#settings-nav .sn-item[data-group="keys"]');
    await page.locator('.scope-picker input[type=checkbox]').first().uncheck();
    await page.locator('.scope-picker input[value="chat"]').check();
    await page.fill('input[aria-label="Key name"]', 'ui-chat-only');
    await page.getByRole('button', { name: 'Create key' }).click();
    await page.waitForSelector('.key-reveal');
    if (process.env.SHOTS) await page.screenshot({ path: path.join(process.env.SHOTS, 'keys-scopes.png') });
    const row = await db.query("SELECT scopes FROM api_keys WHERE name = 'ui-chat-only'");
    assert.deepEqual(row.rows[0].scopes, ['chat']);
    assert.match(await page.locator('.row-list').innerText(), /ui-chat-only[\s\S]*chat,/);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    nodes.closeAll(); core.closeAllConnections?.(); core.close(); await auth.stopRevokeListener(); await db.pool.end();
  }
});
