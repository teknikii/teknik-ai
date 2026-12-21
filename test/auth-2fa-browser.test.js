'use strict';
// Browser flow for two-step sign-in against a real core: set up an authenticator app from the Security tab,
// add a passkey (Chromium's virtual authenticator), then sign in with a code (phone) and with the passkey.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const fs = require('fs');
const net = require('net');

const PW_CORE = process.env.PLAYWRIGHT_CORE || '/tmp/claude-1001/-srv/3a895e85-f957-5a6e-a91d-0afd13916c91/scratchpad/appvendor/node_modules/playwright-core';
const CHROMIUM = '/usr/bin/chromium';
const skip = !fs.existsSync(PW_CORE) || !fs.existsSync(CHROMIUM) ? 'playwright-core or chromium missing' : false;
const SHOTS = process.env.AUTH_SHOTS || '';
const PW = 'correct horse battery staple';

function freePort() { return new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); }); }

test('two-step sign-in in the browser: app code, passkey, phone', { skip, timeout: 180000 }, async () => {
  const port = await freePort();
  const envFile = fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8');
  process.env.DATABASE_URL = envFile.match(/DATABASE_URL=(.*)/)[1].replace(/\/teknik_ai$/, '/teknik_ai_test');
  process.env.NODE_ENV = 'test';
  process.env.TEKNIK_PUBLIC_URL = `http://localhost:${port}`;
  process.env.TEKNIK_FILES_DIR = path.join(require('os').tmpdir(), `teknik-files-2fab-${process.pid}`);
  const db = require('../core/db');
  const auth = require('../core/auth');
  const { createServer } = require('../core/server');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await db.migrate();
  await auth.setPassword('owner', PW);
  const core = createServer();
  await new Promise((r) => core.listen(port, '127.0.0.1', r));
  const base = `http://localhost:${port}`;
  const { chromium, devices } = require(PW_CORE);
  const browser = await chromium.launch({ executablePath: CHROMIUM, args: ['--no-sandbox'] });
  const errors = [];
  const watch = (p, tag) => {
    p.on('pageerror', (e) => errors.push(`${tag}: ${e.message}`));
    p.on('console', (m) => { if (m.type() === 'error' && !/status of 40[13]/.test(m.text())) errors.push(`${tag}: ${m.text()}`); });
  };
  const shot = async (p, name) => { if (SHOTS) { fs.mkdirSync(SHOTS, { recursive: true }); await p.screenshot({ path: path.join(SHOTS, `${name}.png`) }); } };
  const step = () => Math.floor(Date.now() / 1000 / 30);
  try {
    // ---- desktop: password sign-in, then turn on the authenticator app and add a passkey ----
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: SHOTS ? 2 : 1 });
    const page = await ctx.newPage(); watch(page, 'desktop');
    const cdp = await ctx.newCDPSession(page);
    await cdp.send('WebAuthn.enable');
    const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
    await page.goto(base + '/');
    await page.waitForSelector('#login:not([hidden])');
    await page.fill('#login-password', PW);
    await page.click('#login-form button[type=submit]');
    await page.waitForSelector('#shell:not([hidden])');
    // RD2: two-step sign-in is a part of Settings > Account and sign-in.
    await page.click('#open-settings');
    await page.click('#settings-nav .sn-item[data-group="account"]');
    await page.waitForSelector('text=Authenticator app');
    const card = page.locator('.sec-card', { hasText: 'Authenticator app' });
    await card.locator('input[type=password]').fill(PW);
    await card.getByRole('button', { name: 'Set up' }).click();
    await page.waitForSelector('.sec-qr img');
    const secret = (await page.locator('.sec-secret').innerText()).replace(/\s/g, '');
    await shot(page, 'security-setup');
    await card.locator('input[autocomplete=one-time-code]').fill(auth.hotp(auth.base32Decode(secret), step()));
    await card.getByRole('button', { name: 'Turn on' }).click();
    await page.waitForSelector('.sec-codes');
    const codes = await page.locator('.sec-codes span').allInnerTexts();
    assert.equal(codes.length, 10);
    await shot(page, 'security-codes');
    const pk = page.locator('.sec-card', { hasText: 'Passkeys' });
    await pk.locator('input[aria-label="Passkey name"]').fill('Test laptop');
    await pk.locator('input[type=password]').fill(PW);
    await pk.getByRole('button', { name: 'Add passkey' }).click();
    await page.waitForSelector('text=Test laptop');
    const creds = await cdp.send('WebAuthn.getCredentials', { authenticatorId });
    assert.equal(creds.credentials.length, 1, 'the virtual authenticator holds the new passkey');
    await shot(page, 'security-on');

    // ---- desktop: sign out, sign in with password + passkey ----
    await page.evaluate(() => fetch('/api/auth/logout', { method: 'POST', headers: { 'x-teknik-app': '1' } }));
    await page.goto(base + '/');
    await page.waitForSelector('#login:not([hidden])');
    await page.fill('#login-password', PW);
    await page.click('#login-form button[type=submit]');
    await page.waitForSelector('.second-step');
    await shot(page, 'login-second-step-desktop');
    await page.getByRole('button', { name: 'Use a passkey' }).click();
    await page.waitForSelector('#shell:not([hidden])');
    assert.equal(await page.locator('.second-step').count(), 0);
    await ctx.close();

    // ---- phone: password + authenticator code, and a wrong code first ----
    const phone = await browser.newContext({ ...devices['iPhone 13'] });
    const pp = await phone.newPage(); watch(pp, 'phone');
    await pp.goto(base + '/');
    await pp.waitForSelector('#login:not([hidden])');
    await pp.fill('#login-password', PW);
    await pp.locator('#login-form button[type=submit]').tap();
    await pp.waitForSelector('.second-step');
    await pp.fill('.second-step .code-input', '000000');
    await pp.locator('.second-step button[type=submit]').tap();
    await pp.waitForSelector('.second-step .sec-err:not([hidden])');
    assert.match(await pp.locator('.second-step .sec-err').innerText(), /not right/);
    await shot(pp, 'login-second-step-phone');
    const noScroll = await pp.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
    assert.ok(noScroll, 'no horizontal scroll on phone');
    await pp.fill('.second-step .code-input', auth.hotp(auth.base32Decode(secret), step() + 1));
    await pp.locator('.second-step button[type=submit]').tap();
    await pp.waitForSelector('#shell:not([hidden])');
    await phone.close();

    // ---- recovery code path ----
    const rc = await browser.newContext({ viewport: { width: 1000, height: 800 } });
    const rp = await rc.newPage(); watch(rp, 'recovery');
    await rp.goto(base + '/');
    await rp.fill('#login-password', PW);
    await rp.click('#login-form button[type=submit]');
    await rp.waitForSelector('.second-step');
    await rp.getByRole('button', { name: 'Use a recovery code' }).click();
    await rp.fill('.second-step .code-input', codes[0]);
    await rp.click('.second-step button[type=submit]');
    await rp.waitForSelector('#shell:not([hidden])');
    await rc.close();

    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    core.closeAllConnections?.(); core.close();
    await db.pool.end();
  }
});
