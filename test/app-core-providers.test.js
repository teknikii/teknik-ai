'use strict';
// The web app in Core mode with no PC: add a provider in Settings, Providers (tested through the Core),
// it becomes "Used for Teknik", and a chat is answered by it. Skips if playwright-core or Chromium is missing.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const fs = require('fs');
const net = require('net');
const crypto = require('crypto');
const { spawn } = require('child_process');

const PW = process.env.PLAYWRIGHT_CORE || '/tmp/claude-1001/-srv/3a895e85-f957-5a6e-a91d-0afd13916c91/scratchpad/appvendor/node_modules/playwright-core';
const CHROME = process.env.CHROMIUM || '/usr/bin/chromium';
const have = fs.existsSync(PW) && fs.existsSync(CHROME);
const SHOTS = process.env.SHOTS || '';

const envFile = fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8');
process.env.DATABASE_URL = envFile.match(/DATABASE_URL=(.*)/)[1].replace(/\/teknik_ai$/, '/teknik_ai_test');
process.env.NODE_ENV = 'test';
process.env.TEKNIK_SECRET_KEY = crypto.randomBytes(32).toString('base64');

const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });

test('Core mode: add a provider in Settings and chat with it (no PC)', { skip: !have && 'playwright-core or chromium missing' }, async () => {
  const db = require('../core/db');
  const auth = require('../core/auth');
  require('../core/tools')._setSearchOk(false);
  const { createServer } = require('../core/server');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await db.migrate();
  await auth.setPassword('owner', 'providers-test-pass');
  const mport = await freePort();
  const mock = spawn(process.execPath, [path.join(__dirname, '..', 'app/dev/mock-providers.js'), String(mport)], { stdio: 'ignore' });
  const mockBase = `http://127.0.0.1:${mport}`;
  for (let i = 0; i < 50; i++) { try { await fetch(`${mockBase}/_requests`); break; } catch { await new Promise((r) => setTimeout(r, 100)); } }
  const core = createServer(); await new Promise((r) => core.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${core.address().port}`;
  const { chromium } = require(PW);
  const browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
  const errors = [];
  try {
    const page = await (await browser.newContext({ viewport: { width: 1280, height: 860 } })).newPage();
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(base + '/');
    await page.fill('#login-password', 'providers-test-pass'); await page.keyboard.press('Enter');
    await page.waitForSelector('#open-settings');
    // RD2: Settings > AI and models lists the providers; adding one opens Computers and models.
    await page.click('#open-settings');
    await page.click('#settings-nav .sn-item[data-group="ai"]');
    await page.click('[data-section="providers"] [data-action="add-provider"]');
    await page.waitForSelector('.cm-page .provider-form');
    await page.locator('.cm-list .cm-empty', { hasText: 'None yet.' }).waitFor();
    await page.selectOption('.provider-form select', 'llamacpp');
    await page.fill('.provider-form input[inputmode="url"]', `${mockBase}/v1`);
    await page.getByRole('button', { name: 'Load models' }).click();
    await page.waitForFunction(() => /Connected|Could|rejected/.test(document.querySelector('.provider-form .form-msg').textContent), null, { timeout: 10000 });
    assert.equal(await page.textContent('.provider-form .form-msg'), 'Connected. 2 models found.');
    assert.equal(await page.inputValue('.provider-form input[list]'), 'mock-llama');
    await page.getByRole('button', { name: 'Add provider' }).click();
    await page.getByText('Used for Teknik').waitFor();
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'core-providers.png') });
    await page.click('#new-chat');
    await page.fill('#input', 'hello from the app');
    await page.keyboard.press('Enter');
    await page.getByText('You said: hello from the app').waitFor({ timeout: 15000 });
    const reqs = await (await fetch(`${mockBase}/_requests`)).json();
    assert.equal(reqs.at(-1).body.model, 'mock-llama');
    assert.deepEqual(errors, []);
  } finally {
    await browser.close(); mock.kill(); core.closeAllConnections?.(); core.close(); await db.pool.end();
  }
});
