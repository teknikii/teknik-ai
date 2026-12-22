'use strict';
// "Approve in the Teknik app" and "It drives this browser", end to end in headless Chromium with the real unpacked
// extension against a real Teknik Core (PGlite in memory) that runs as the desktop app's own Core (loopback,
// TEKNIK_DESKTOP_SECRET set):
//   1. The settings page finds the Core on this computer by itself (no address typed), Connect starts a device link,
//      and the extension says to allow it in the Teknik app (no /link page to open).
//   2. The Teknik app's waiting list shows "Chrome wants to connect" with the same code; Allow there signs the
//      extension in AND pairs this browser (no pairing code).
//   3. A chat started in the side panel is tied to this browser (meta.browser_endpoint) and has the browser tools.
//   4. Not paired: the side panel says so in one line, with the way to set it up.
// Skips itself when Chromium or puppeteer-core is not available.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

process.env.TEKNIK_DB = 'pglite'; process.env.TEKNIK_PGLITE_DIR = 'memory://'; process.env.NODE_ENV = 'test';
process.env.TEKNIK_FILES_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-files-ext-here-'));
process.env.TEKNIK_SECRET_KEY = crypto.randomBytes(32).toString('base64');
process.env.TEKNIK_ENV_FILE = path.join(os.tmpdir(), `teknik-ext-here-no-env-${process.pid}`);
process.env.TEKNIK_DESKTOP_SECRET = crypto.randomBytes(16).toString('hex'); // this Core is the Teknik app's own
delete process.env.TEKNIK_PUBLIC_URL;

const CHROME = process.env.CHROME || '/usr/lib/chromium/chromium';
const PUPPETEER = process.env.PUPPETEER_CORE || '/srv/apps/luna/node_modules/puppeteer-core';
const SHOTS = process.env.EXT_SHOTS || '';
let puppeteer = null;
try { puppeteer = require(PUPPETEER); } catch { /* skip */ }
const canRun = puppeteer && fs.existsSync(CHROME);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const EXT_SRC = path.join(__dirname, '..', 'extension');

function stageExtension() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-ext-here-'));
  fs.cpSync(EXT_SRC, dir, { recursive: true, filter: (src) => !src.includes(`${path.sep}dev`) });
  return dir;
}

test('the extension finds Teknik on this computer, is allowed in the app, and its side panel drives this browser', { skip: !canRun && 'no Chromium/puppeteer-core', timeout: 120000 }, async () => {
  const db = require('../core/db');
  const auth = require('../core/auth');
  const be = require('../core/browser-endpoint');
  const { createServer } = require('../core/server');
  await db.migrate();
  await auth.createApiKey('owner', 'setup');
  const uid = (await db.query("SELECT id FROM users WHERE name = 'owner'")).rows[0].id;
  const cookie = (await auth.createSession(uid, 'teknik-app')).secret;
  const core = createServer();
  await new Promise((r) => core.listen(0, '127.0.0.1', r));
  const port = core.address().port;
  const base = `http://127.0.0.1:${port}`;
  const asOwner = async (method, p, body) => {
    const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json', cookie: `tk_session=${cookie}`, 'x-teknik-app': '1' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, json: await r.json().catch(() => null) };
  };
  const extDir = stageExtension();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-prof-here-'));
  const browser = await puppeteer.launch({
    executablePath: CHROME, headless: true, userDataDir: profile, pipe: true, enableExtensions: [extDir],
    args: ['--no-sandbox', `--disable-extensions-except=${extDir}`, `--load-extension=${extDir}`],
  });
  const swUrl = (t) => t.type() === 'service_worker' && t.url().endsWith('/background.js');
  const extId = new URL((await browser.waitForTarget(swUrl, { timeout: 15000 })).url()).host;
  const sw = async (fn, ...args) => {
    for (let i = 0; ; i++) {
      try { return await (await (await browser.waitForTarget(swUrl, { timeout: 10000 })).worker()).evaluate(fn, ...args); } catch (e) {
        if (i >= 4 || !/target|detached|closed|context/i.test(e.message)) throw e;
        await sleep(300);
      }
    }
  };
  const errors = [];
  try {
    // The test Core listens on a free port: tell the extension to look there instead of 47320 and 3420.
    await sw((p) => chrome.storage.local.set({ devLocalCorePorts: [p] }), port);
    const opts = await browser.newPage();
    opts.on('pageerror', (e) => errors.push(e.message));
    await opts.setViewport({ width: 900, height: 900 });
    await opts.goto(`chrome-extension://${extId}/options.html`);
    await opts.waitForSelector('#choice-core');
    await opts.click('#choice-core');
    const shot = async (name) => { if (SHOTS) { fs.mkdirSync(SHOTS, { recursive: true }); await opts.screenshot({ path: path.join(SHOTS, `${name}.png`) }); } };

    // 1. Found by itself.
    await opts.waitForFunction((u) => document.querySelector('#setup-url').value === u, { timeout: 10000 }, base);
    assert.match(await opts.$eval('#setup-msg', (n) => n.textContent), /Found Teknik on this computer/);
    assert.match(await opts.$eval('#setup-intro', (n) => n.textContent), /allow this browser in the Teknik app/);
    await shot('here-1-found');
    await opts.click('#setup-connect');
    await opts.waitForFunction(() => document.querySelector('#link-code').textContent.length === 9 && !document.querySelector('#link-box').classList.contains('hidden'), { timeout: 10000 });
    const code = await opts.$eval('#link-code', (n) => n.textContent);
    assert.match(await opts.$eval('#link-text', (n) => n.textContent), /^Allow this in the Teknik app on this computer/);
    assert.equal(await opts.$eval('#link-open', (n) => getComputedStyle(n).display), 'none', 'no /link page to open');
    await shot('here-2-waiting');

    // 2. The Teknik app asks, with the same code; Allow signs in and pairs this browser.
    const list = (await asOwner('GET', '/api/approvals')).json.data.filter((x) => x.kind === 'device');
    assert.equal(list.length, 1);
    assert.equal(list[0].title, 'Chrome wants to connect');
    assert.equal(list[0].code, code, 'the same code on both screens');
    assert.equal((await asOwner('POST', `/api/approvals/${list[0].id}/decide`, { decision: 'once' })).status, 200);
    await opts.waitForFunction(() => /Connected as owner\. Teknik can use this browser too\./.test(document.querySelector('#setup-msg').textContent), { timeout: 15000 });
    await shot('here-3-connected');
    const st = await sw(() => chrome.storage.local.get(['coreUrl', 'apiKey', 'browserToken', 'browserCore', 'browserId', 'browserName', 'browserOn']));
    assert.equal(st.coreUrl, base);
    assert.match(st.browserToken, /^tb_/);
    assert.equal(st.browserCore, base);
    assert.equal(st.browserOn, true);
    assert.equal(st.browserName, `Chrome on ${require('../core/computer-name').safeComputerName(os.hostname(), 'this computer')}`, 'named after this computer');
    await (async () => { for (let i = 0; i < 100 && !be.available(String(uid), st.browserId); i++) await sleep(100); })();
    assert.equal(be.available(String(uid), st.browserId), true, 'the background script connected this browser');

    // 3. A side panel chat is tied to this browser and has the browser tools.
    const panel = await browser.newPage();
    panel.on('pageerror', (e) => errors.push(e.message));
    await panel.setViewport({ width: 420, height: 760 });
    await panel.goto(`chrome-extension://${extId}/sidepanel.html`);
    await panel.waitForSelector('#composer:not(.hidden)', { timeout: 10000 });
    const convId = await panel.evaluate(() => ensureConversation());
    const conv = (await asOwner('GET', `/api/conversations/${convId}`)).json;
    assert.equal(conv.meta.browser, 'your-browser');
    assert.equal(conv.meta.browser_endpoint, st.browserId);
    assert.ok(conv.tools.includes('browser_open'), 'the side panel chat can open pages');
    assert.deepEqual(await panel.evaluate(() => siteOrigins('browser_open', { url: 'https://www.google.com/' })), ['*://www.google.com/*', '*://google.com/*'], 'Allow asks for that site only');
    assert.deepEqual(await panel.evaluate(() => siteOrigins('read_file', { url: 'https://x.test/' })), []);
    assert.equal(await panel.$eval('#btn-browser-setup', () => true).catch(() => false), false, 'no "not paired" line while paired');

    // 4. Not paired: one line that says so, and where to set it up.
    await sw(() => chrome.storage.local.remove(['browserToken', 'browserOn']));
    await panel.waitForFunction(() => /Teknik cannot use this browser yet\./.test(document.querySelector('#browser-strip').textContent), { timeout: 5000 });
    assert.equal(await panel.$eval('#btn-browser-setup', (n) => n.textContent), 'Set up in settings');
    if (SHOTS) await panel.screenshot({ path: path.join(SHOTS, 'here-4-panel-unpaired.png') });
    await panel.click('#btn-browser-setup');
    await panel.waitForSelector('#br-quick', { timeout: 5000 });
    await panel.click('#br-quick');
    await panel.waitForFunction(() => /Paired as Chrome on/.test(document.querySelector('#browser-setup').textContent), { timeout: 10000 });
    assert.deepEqual(errors, [], 'no page errors');
  } finally {
    await browser.close();
    fs.rmSync(extDir, { recursive: true, force: true }); fs.rmSync(profile, { recursive: true, force: true });
    be.closeAll();
    core.closeAllConnections?.(); core.close();
    await auth.stopRevokeListener().catch(() => {});
    await db.pool.end();
  }
});
