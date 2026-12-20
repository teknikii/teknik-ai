'use strict';
// The native app's bundled start page (desktop/connect), "Connect to a Teknik Core" choice: validates the address,
// checks /health, remembers the core and opens it; refuses things that are not a Teknik Core.
// The three choices themselves are covered by test/desktop-first-run.test.js.
// Skips itself when Chromium or puppeteer-core is not available.
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const path = require('path');

const CHROME = process.env.CHROME || '/usr/lib/chromium/chromium';
const PUPPETEER = process.env.PUPPETEER_CORE || '/srv/apps/luna/node_modules/puppeteer-core';
let puppeteer = null;
try { puppeteer = require(PUPPETEER); } catch { /* skip */ }
const canRun = puppeteer && fs.existsSync(CHROME);
const CONNECT = path.join(__dirname, '..', 'desktop', 'connect');
const FORM = path.join(__dirname, '..', 'packages', 'connect', 'index.js'); // copied as connect-form.js by copy-app.mjs
const SHIM = fs.readFileSync(path.join(__dirname, '..', 'desktop', 'shim', 'teknik-native.js'), 'utf8');

const listen = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));

// Stand-in for the bundled files (served from its own origin, like tauri://localhost).
function bundle() {
  return http.createServer((req, res) => {
    const name = new URL(req.url, 'http://x').pathname.replace(/^\//, '') || 'connect.html';
    const file = name === 'connect-form.js' ? FORM : path.join(CONNECT, path.basename(name));
    if (!fs.existsSync(file)) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-type': name.endsWith('.js') ? 'text/javascript' : 'text/html' });
    fs.createReadStream(file).pipe(res);
  });
}
// A fake core on another origin, with the real core's open CORS on /health.
function fakeCore(service) {
  return http.createServer((req, res) => {
    if (req.url === '/health') { res.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*' }); return res.end(JSON.stringify({ ok: true, service })); }
    res.writeHead(200, { 'content-type': 'text/html' }); res.end('<!doctype html><title>Teknik Core app</title><h1 id="core">core app</h1>');
  });
}

test('start page connects to a Teknik Core, remembers it, and refuses others', { skip: !canRun && 'no chromium/puppeteer-core' }, async () => {
  const b = bundle(); const bPort = await listen(b);
  const core = fakeCore('teknik-core'); const cPort = await listen(core);
  const other = fakeCore('something-else'); const oPort = await listen(other);
  const browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage();
    await page.evaluateOnNewDocument(SHIM);
    const errors = []; page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`http://127.0.0.1:${bPort}/connect.html`);
    assert.equal(await page.$eval('#url', (el) => el.value), '', 'no address is filled in for the user');
    assert.equal(await page.$eval('#panel-core', (el) => el.hidden), true, 'the address form waits for the choice');
    await page.click('#choice-core');
    assert.equal(await page.$eval('#panel-core', (el) => el.hidden), false);
    assert.equal(await page.$eval('#url', (el) => el.placeholder), 'https://core.example.com');
    assert.equal(await page.evaluate(() => window.teknikNative && window.teknikNative.app), 'teknik', 'shim marks the page');
    // v2 shim as the start page sees it in a plain browser (no app data filled in): marker only, every feature off.
    assert.deepEqual(await page.evaluate(() => ({ v: window.teknikNative.apiVersion, f: { ...window.teknikNative.features }, r: window.teknikNative.recentFolders.length })),
      { v: 2, f: { code: false, coreHere: false, coreHereOn: false }, r: 0 });

    // Public http is refused, local network http is allowed.
    await page.$eval('#url', (el) => { el.value = 'http://example.com'; });
    await page.click('#go');
    await page.waitForFunction(() => document.getElementById('msg').classList.contains('bad'));
    assert.match(await page.$eval('#msg', (el) => el.textContent), /https/);

    // Something that answers but is not a Teknik Core.
    await page.$eval('#url', (el, v) => { el.value = v; }, `http://127.0.0.1:${oPort}`);
    await page.click('#go');
    await page.waitForFunction(() => /not a Teknik Core/.test(document.getElementById('msg').textContent));

    // A real (fake) core: opens it.
    await page.$eval('#url', (el, v) => { el.value = v; }, `http://127.0.0.1:${cPort}`);
    await Promise.all([page.waitForNavigation(), page.click('#go')]);
    assert.equal(new URL(page.url()).port, String(cPort));
    assert.equal(await page.$eval('#core', (el) => el.textContent), 'core app');

    // Next launch: goes straight to the saved core.
    await Promise.all([page.waitForNavigation(), page.goto(`http://127.0.0.1:${bPort}/connect.html`)]);
    if (new URL(page.url()).port !== String(cPort)) await page.waitForNavigation();
    assert.equal(new URL(page.url()).port, String(cPort));

    // ?change=1 shows the picker with the saved address instead of auto-opening.
    await page.goto(`http://127.0.0.1:${bPort}/connect.html?change=1`);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(new URL(page.url()).port, String(bPort));
    assert.equal(await page.$eval('#url', (el) => el.value), `http://127.0.0.1:${cPort}`);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close(); b.close(); core.close(); other.close();
  }
});
