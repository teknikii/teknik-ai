'use strict';
// Settings > Sync and backup in "your own AI" mode, in Chromium: no target is preselected; device A picks a Teknik
// Cloud server, creates an account and syncs a chat; device B signs in with the same passphrase and gets it; a wrong
// passphrase is refused; the Cloud database never holds the chat text; device D backs up to a WebDAV folder. Real Cloud server (teknik_cloud_test). Skips if playwright-core or Chromium is missing.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const os = require('os');
const crypto = require('crypto');
// Teknik Core for the Backups tab test: PGlite in memory, its own files folder and secret key.
process.env.TEKNIK_DB = 'pglite'; process.env.TEKNIK_PGLITE_DIR = 'memory://'; process.env.NODE_ENV = 'test';
process.env.TEKNIK_FILES_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-files-cloudui-'));
process.env.TEKNIK_SECRET_KEY = crypto.randomBytes(32).toString('base64');
const { startCloud } = require('./cloud-helpers');
const { startWebDav } = require('./webdav-mock');

const PW = process.env.PLAYWRIGHT_CORE || '/tmp/claude-1001/-srv/3a895e85-f957-5a6e-a91d-0afd13916c91/scratchpad/appvendor/node_modules/playwright-core';
const CHROME = process.env.CHROMIUM || '/usr/bin/chromium';
const SHOTS = process.env.SHOTS || '';
const have = fs.existsSync(PW) && fs.existsSync(CHROME);
const MARK = 'Synced chat 5e2b';

test('Teknik Cloud sync between two browsers', { skip: !have && 'playwright-core or chromium missing' }, async (t) => {
  const { chromium } = require(PW);
  const cloud = await startCloud();
  const H = 20000 + Math.floor(Math.random() * 20000);
  const host = spawn(process.execPath, [path.join(__dirname, '..', 'app', 'dev', 'static-host.js'), String(H)], { stdio: ['ignore', 'pipe', 'ignore'] });
  await new Promise((r) => host.stdout.on('data', (d) => { if (String(d).includes('http://')) r(); }));
  const browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
  t.after(async () => { await browser.close(); host.kill(); await cloud.stop(); });
  const errors = [];

  async function device(name) {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 }, colorScheme: 'dark' });
    // A provider is already set up, so the app opens straight into chat (it does not need to answer).
    await ctx.addInitScript((n) => {
      if (!localStorage.getItem('teknik.local.v1')) localStorage.setItem('teknik.local.v1', JSON.stringify({ providers: [{ id: `p${n}`, name: `Mock ${n}`, kind: 'openai', baseUrl: 'http://127.0.0.1:9/v1', apiKey: `key-${n}`, model: 'm' }], activeProvider: `p${n}`, settings: { instructions: '', default_model: null, tools: true } }));
    }, name);
    const page = await ctx.newPage();
    page.on('pageerror', (e) => errors.push(`${name} pageerror: ${e.message}`));
    await page.goto(`http://127.0.0.1:${H}/`);
    await page.waitForSelector('#shell:not([hidden])');
    return page;
  }
  async function openCloud(page) {
    // RD2: Sync and backup is a part of Settings > Data and backups.
    await page.click('#open-settings');
    await page.click('#settings-nav .sn-item[data-group="data"]');
  }
  // Nothing is chosen for the user: three equal targets, none checked; then pick "A Teknik Cloud server".
  async function pickCloud(page) {
    await page.waitForSelector('[data-choices="target"]');
    assert.equal(await page.$$eval('#settings-panels input[type=radio]:checked', (r) => r.length), 0, 'no target is preselected');
    assert.deepEqual(await page.$$eval('[data-choices="target"] input', (r) => r.map((x) => x.value)), ['cloud', 'webdav', 'file']);
    await page.check('#target-cloud');
    await page.waitForSelector('#cl-submit');
    assert.equal(await page.$$eval('[data-choices="cl-server"] input:checked', (r) => r.length), 0, 'no server is preselected');
  }
  async function fillForm(page, { create, passphrase }) {
    if (!create) await page.click('.cl-tabs button:has-text("I have an account")');
    await page.check('#cl-server-other');
    await page.fill('#cl-url', cloud.url);
    await page.fill('#cl-user', 'browseruser');
    await page.fill('#cl-pass', 'a long password 1');
    await page.fill('#cl-phrase', passphrase);
    if (create) await page.fill('#cl-phrase2', passphrase);
    await page.click('#cl-submit');
  }

  const A = await device('A');
  await t.test('device A: create an account from Settings and sync a chat', async () => {
    await A.evaluate(async (title) => {
      const { store } = await import('/js/local/store.js');
      const now = new Date().toISOString();
      await store.putConversation({ id: '11111111-2222-4333-8444-555555555555', title, model: 'pA::m', source: 'local', mode: 'chat', tools: [], project_id: null, created_at: now, updated_at: now });
      await store.addMessage({ conversation_id: '11111111-2222-4333-8444-555555555555', role: 'user', content: 'hello from A', created_at: now });
      await store.addMemory('Prefers dark mode');
    }, MARK);
    await openCloud(A);
    await pickCloud(A);
    // Without a server chosen, nothing is sent.
    await A.click('#cl-submit');
    await A.waitForSelector('.cl-err:not([hidden])');
    assert.match(await A.textContent('.cl-err'), /Choose a Teknik Cloud server/);
    const tabText = await A.textContent('[data-section="cloud"]');
    assert.match(tabText, /cannot be recovered/);
    assert.match(tabText, /100 MB/);
    await fillForm(A, { create: true, passphrase: 'shared phrase 123' });
    await A.waitForSelector('#cl-sync-now', { timeout: 20000 });
    await A.waitForFunction(() => /Signed in as browseruser/.test(document.querySelector('[data-section="cloud"] .panel .lead').textContent));
    await A.click('#cl-sync-now');
    await A.waitForFunction(() => /Synced just now/.test(document.querySelector('#cl-status').textContent), null, { timeout: 15000 });
    if (SHOTS) await A.screenshot({ path: path.join(SHOTS, 'cloud-settings.png') });
    assert.ok(!/\bnull\b|undefined/.test(await A.textContent('[data-section="cloud"]')), 'no stray null/undefined text');
    const rows = JSON.stringify((await cloud.pool.query('SELECT * FROM items')).rows);
    assert.ok(rows.length > 100, 'items were uploaded');
    assert.ok(!rows.includes(MARK) && !rows.includes('hello from A') && !rows.includes('dark mode') && !rows.includes('key-A'), 'server holds only ciphertext');
  });

  await t.test('device C: the wrong passphrase is refused', async () => {
    const Cp = await device('C');
    await openCloud(Cp);
    await pickCloud(Cp);
    await fillForm(Cp, { create: false, passphrase: 'not the phrase' });
    await Cp.waitForSelector('.cl-err:not([hidden])', { timeout: 20000 });
    assert.match(await Cp.textContent('.cl-err'), /does not match/);
    assert.equal(await Cp.evaluate(() => localStorage.getItem('teknik.cloud.v1')), null);
  });

  await t.test('device B: sign in with the same passphrase and get the chat and memory', async () => {
    const B = await device('B');
    await openCloud(B);
    await pickCloud(B);
    await fillForm(B, { create: false, passphrase: 'shared phrase 123' });
    await B.waitForSelector('#cl-sync-now', { timeout: 20000 });
    await B.waitForFunction(async () => {
      const { store } = await import('/js/local/store.js');
      return (await store.listConversations()).length === 1;
    }, null, { timeout: 15000 });
    const got = await B.evaluate(async () => {
      const { store } = await import('/js/local/store.js');
      const c = (await store.listConversations())[0];
      const cfg = JSON.parse(localStorage.getItem('teknik.local.v1'));
      return { title: c.title, msgs: (await store.messages(c.id)).map((m) => m.content), mems: (await store.memories()).map((m) => m.text), keys: cfg.providers.map((p) => [p.id, p.apiKey]), active: cfg.activeProvider };
    });
    assert.equal(got.title, MARK);
    assert.deepEqual(got.msgs, ['hello from A']);
    assert.deepEqual(got.mems, ['Prefers dark mode']);
    // Provider keys are not synced by default: A's provider arrives without A's key, and B keeps its own
    // provider (with its key) and stays on it.
    assert.deepEqual(got.keys, [['pA', ''], ['pB', 'key-B']]);
    assert.equal(got.active, 'pB');
    await B.click('#settings-nav .sn-back').catch(() => {});
    await B.waitForSelector(`text=${MARK}`, { timeout: 5000 });
    // Devices list shows both browsers.
    await openCloud(B);
    await B.waitForSelector('.cl-card .cl-row b');
    const devs = await B.$$eval('.cl-card h4 + div .cl-row', (rows) => rows.length);
    assert.equal(devs, 2);
  });

  await t.test('Teknik Core: Settings > Backups connects, backs up and lists the backup', async () => {
    const db = require('../core/db');
    const auth = require('../core/auth');
    const { createServer } = require('../core/server');
    await db.migrate();
    await auth.ensureUser('owner');
    await auth.setPassword('owner', 'core password 1');
    await db.query("INSERT INTO conversations (user_id, title) SELECT id, 'core chat' FROM users WHERE name = 'owner'");
    const core = createServer();
    await new Promise((r) => core.listen(0, '127.0.0.1', r));
    t.after(async () => { core.closeAllConnections?.(); core.close(); await db.pool.end(); fs.rmSync(process.env.TEKNIK_FILES_DIR, { recursive: true, force: true }); });
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 }, colorScheme: 'dark' });
    const page = await ctx.newPage();
    page.on('pageerror', (e) => errors.push(`core pageerror: ${e.message}`));
    await page.goto(`http://127.0.0.1:${core.address().port}/`);
    await page.waitForSelector('#login:not([hidden])');
    await page.fill('#login-password', 'core password 1');
    await page.press('#login-password', 'Enter');
    await page.waitForSelector('#shell:not([hidden])');
    await page.click('#open-settings');
    await page.click('#settings-nav .sn-item[data-group="data"]');
    await page.waitForSelector('[data-section="backups"]');
    assert.equal(await page.locator('[data-section="cloud"]').count(), 0, 'sync is for own-AI mode');
    await pickCloud(page);
    // The same Cloud account as the browsers above (one account can hold browser sync and Core backups).
    await fillForm(page, { create: false, passphrase: 'shared phrase 123' });
    await page.waitForSelector('#bk-now', { timeout: 20000 });
    await page.click('#bk-now');
    await page.waitForFunction(() => /Backed up just now/.test(document.querySelector('#bk-status').textContent), null, { timeout: 15000 });
    await page.waitForSelector('.cl-card .cl-row button:has-text("Restore")');
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'cloud-backups.png') });
    // Restore (merge) from the list: the deleted chat comes back.
    await db.query("DELETE FROM conversations WHERE title = 'core chat'");
    await page.click('.cl-card .cl-row button:has-text("Restore")');
    await page.click('button:has-text("Add what is missing")');
    await page.waitForFunction(() => /Restored 1 chats/.test(document.body.textContent), null, { timeout: 15000 });
    assert.equal((await db.query("SELECT COUNT(*)::int AS n FROM conversations WHERE title = 'core chat'")).rows[0].n, 1);
    assert.ok(!/\bnull\b|undefined/.test(await page.textContent('.panel')));
    const blobs = (await cloud.pool.query("SELECT COUNT(*)::int AS n FROM backups WHERE kind = 'core'")).rows[0].n;
    assert.equal(blobs, 1);
  });

  await t.test('device D: back up this browser to a WebDAV folder, then restore', async () => {
    const dav = await startWebDav();
    try {
      const D = await device('D');
      await D.evaluate(async () => {
        const { store } = await import('/js/local/store.js');
        const now = new Date().toISOString();
        await store.putConversation({ id: '21111111-2222-4333-8444-555555555555', title: 'WebDAV chat', model: 'pD::m', source: 'local', mode: 'chat', tools: [], project_id: null, created_at: now, updated_at: now });
      });
      await openCloud(D);
      await D.waitForSelector('[data-choices="target"]');
      await D.check('#target-webdav');
      assert.match(await D.textContent('#dav-form'), /CORS/);
      await D.fill('#dav-url', dav.folder); await D.fill('#dav-user', dav.user); await D.fill('#dav-pass', dav.pass); await D.fill('#dav-phrase', 'folder phrase 1');
      await D.click('#dav-submit');
      await D.waitForSelector('#dav-now', { timeout: 20000 });
      await D.click('#dav-now');
      await D.waitForFunction(() => /Backed up just now/.test(document.querySelector('#dav-status').textContent), null, { timeout: 15000 });
      await D.waitForSelector('#dav-list .cl-row button:has-text("Restore")');
      const stored = [...dav.files.entries()].filter(([k]) => k.endsWith('.tkc'));
      assert.equal(stored.length, 1); assert.ok(!stored[0][1].includes('WebDAV chat'), 'only ciphertext in the folder');
      assert.equal(await D.evaluate(() => JSON.parse(localStorage.getItem('teknik.webdav.v1')).passphrase), undefined, 'the passphrase is not stored');
      await D.evaluate(async () => { const { store } = await import('/js/local/store.js'); await store.deleteConversation('21111111-2222-4333-8444-555555555555'); });
      await D.click('#dav-list .cl-row button:has-text("Restore")');
      await D.waitForSelector('.toast:has-text("Restored 1 chats")');
      assert.equal(await D.evaluate(async () => { const { store } = await import('/js/local/store.js'); return (await store.listConversations()).length; }), 1);
    } finally { await dav.stop(); }
  });

  assert.deepEqual(errors, []);
});
