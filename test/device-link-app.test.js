'use strict';
// Device link in the app, in Chromium against a real Core (PGlite in memory): a script starts a link, the owner opens
// /link?code=... signed out, signs in (the code survives sign-in), unticks a scope and approves; the script then
// collects a working key with exactly the ticked scopes. A second link is denied from Settings > API keys.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
process.env.TEKNIK_DB = 'pglite'; process.env.TEKNIK_PGLITE_DIR = 'memory://'; process.env.NODE_ENV = 'test';
process.env.TEKNIK_FILES_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-files-devapp-'));
process.env.TEKNIK_SECRET_KEY = crypto.randomBytes(32).toString('base64');
process.env.TEKNIK_ENV_FILE = path.join(os.tmpdir(), `teknik-devapp-no-env-${process.pid}`); // never read this machine's .env
delete process.env.TEKNIK_PUBLIC_URL;

const PW_CORE = process.env.PLAYWRIGHT_CORE || '/tmp/claude-1001/-srv/3a895e85-f957-5a6e-a91d-0afd13916c91/scratchpad/appvendor/node_modules/playwright-core';
const CHROMIUM = process.env.CHROMIUM || '/usr/bin/chromium';
const skip = !fs.existsSync(PW_CORE) || !fs.existsSync(CHROMIUM) ? 'playwright-core or chromium missing' : false;
const SHOTS = process.env.SHOTS || '';
const PASSWORD = 'device link test password';

test('approve a device in the browser, then the script gets a working scoped key', { skip, timeout: 120000 }, async () => {
  const db = require('../core/db');
  const auth = require('../core/auth');
  const { createServer } = require('../core/server');
  await db.migrate();
  await auth.setPassword('owner', PASSWORD);
  const core = createServer();
  await new Promise((r) => core.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${core.address().port}`;
  const post = async (p, body, key) => {
    const r = await fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) }, body: JSON.stringify(body) });
    return { status: r.status, json: await r.json().catch(() => null) };
  };
  const get = async (p, key) => { const r = await fetch(base + p, { headers: { authorization: `Bearer ${key}` } }); return r.status; };

  const { chromium } = require(PW_CORE);
  const browser = await chromium.launch({ executablePath: CHROMIUM, args: ['--no-sandbox'] });
  const errors = [];
  const shot = async (p, name) => { if (SHOTS) { fs.mkdirSync(SHOTS, { recursive: true }); await p.screenshot({ path: path.join(SHOTS, `${name}.png`) }); } };
  try {
    // The "script": a program asking to sign in, like `teknik login`.
    const s = await post('/api/device/start', { name: 'teknik CLI (test-box)', client: 'cli', host: 'test-box', scopes: ['chat', 'conversations', 'files', 'tools'] });
    assert.equal(s.status, 201, JSON.stringify(s.json));
    assert.equal((await post('/api/device/token', { device_code: s.json.device_code })).json.error.type, 'authorization_pending');

    const ctx = await browser.newContext({ viewport: { width: 1200, height: 900 }, deviceScaleFactor: SHOTS ? 2 : 1 });
    const page = await ctx.newPage();
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => { if (m.type() === 'error' && !/status of 40[13]/.test(m.text())) errors.push(m.text()); });

    // Signed out: /link?code=... shows sign-in first and keeps the code.
    await page.goto(s.json.verify_url_complete);
    await page.waitForSelector('#login:not([hidden])');
    await page.fill('#login-password', PASSWORD);
    await page.click('#login-form button[type=submit]');
    await page.waitForSelector('.link-card');
    assert.equal(new URL(page.url()).pathname, '/link');
    assert.equal(new URL(page.url()).searchParams.get('code'), s.json.user_code);
    const card = page.locator('.link-card');
    assert.equal((await card.locator('.link-code').innerText()).trim(), s.json.user_code);
    const facts = await card.locator('.link-facts').innerText();
    assert.match(facts, /teknik command/); assert.match(facts, /test-box/); assert.match(facts, /127\.0\.0\.1/);
    assert.equal(await card.locator('.link-scope input:checked').count(), 4, 'every requested scope starts ticked');
    assert.equal(await page.locator('#composer').isVisible(), false, 'no chat composer on the link page');
    await shot(page, 'link-page');

    // Untick files, rename, approve.
    await card.locator('.link-scope', { hasText: 'Files' }).locator('input').uncheck();
    await card.locator('input[aria-label="Key name"]').fill('teknik CLI on test-box');
    await card.getByRole('button', { name: 'Approve' }).click();
    await page.waitForSelector('.link-done.approved');
    assert.match(await page.locator('.link-done').innerText(), /teknik CLI on test-box is signed in/);
    await shot(page, 'link-approved');

    // The script polls and gets its key.
    await db.query(`UPDATE device_links SET last_poll_at = now() - interval '10 seconds'`);
    const got = await post('/api/device/token', { device_code: s.json.device_code });
    assert.equal(got.status, 200, JSON.stringify(got.json));
    assert.deepEqual(got.json.scopes, ['chat', 'conversations', 'tools']);
    assert.equal(got.json.name, 'teknik CLI on test-box');
    const key = got.json.api_key;
    assert.equal(await get('/api/me', key), 200);
    assert.equal(await get('/api/conversations', key), 200, 'conversations scope works');
    assert.equal(await get('/api/files/00000000-0000-0000-0000-000000000000', key), 403, 'files was unticked');
    assert.equal(await get('/api/keys', key), 403, 'no admin');
    const conv = await post('/api/conversations', { title: 'From the terminal' }, key);
    assert.ok(conv.status === 200 || conv.status === 201, `create conversation: ${conv.status}`);
    assert.equal((await post('/api/device/token', { device_code: s.json.device_code })).json.error.type, 'invalid_grant', 'single use');

    // A second program: Settings > API keys lists it under "Link a device"; deny it there.
    const s2 = await post('/api/device/start', { name: 'Unknown laptop', client: 'extension' });
    await page.goto(base + '/');
    await page.waitForSelector('#shell:not([hidden])');
    await page.click('#open-settings');
    await page.click('#settings-nav .sn-item[data-group="keys"]'); // RD2: Keys, SSH and devices
    const row = page.locator('.link-waiting .row', { hasText: 'Unknown laptop' });
    await row.waitFor();
    assert.match(await row.innerText(), new RegExp(s2.json.user_code));
    assert.ok(await page.locator('.row', { hasText: 'teknik CLI on test-box' }).count() >= 1, 'the approved key is in the key list');
    await shot(page, 'settings-waiting');
    await row.getByRole('button', { name: 'Deny' }).click();
    await page.waitForSelector('.link-waiting >> text=Sign a program in without copying a key');
    const denied = await post('/api/device/token', { device_code: s2.json.device_code });
    assert.equal(denied.status, 403); assert.equal(denied.json.error.type, 'access_denied');

    // A wrong code on /link says so plainly.
    await page.goto(base + '/link?code=ZZZZ-ZZZZ');
    await page.waitForSelector('text=No device is waiting with that code');
    assert.deepEqual(errors, []);
    await ctx.close();
  } finally {
    await browser.close();
    core.closeAllConnections?.(); core.close();
    await auth.stopRevokeListener().catch(() => {});
    await db.pool.end();
  }
});
