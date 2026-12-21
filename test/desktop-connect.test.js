'use strict';
// The desktop app's first-run sheet (RD2: app/js/setup-sheet.js in the bundled app, replacing desktop/connect),
// "On another computer that runs Teknik Core": validates the address, checks /health, remembers the Core and opens
// it; refuses things that are not a Teknik Core. The choices themselves are covered by test/desktop-first-run.test.js.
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
const { serveBundle, shim } = require('./desktop-bundle-helper');

const listen = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));
const bundle = () => serveBundle([]); // stand-in for the bundled app (tauri://localhost)
// A fake core on another origin, with the real core's open CORS on /health.
function fakeCore(service) {
  return http.createServer((req, res) => {
    if (req.url === '/health') { res.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*' }); return res.end(JSON.stringify({ ok: true, service })); }
    res.writeHead(200, { 'content-type': 'text/html' }); res.end('<!doctype html><title>Teknik Core app</title><h1 id="core">core app</h1>');
  });
}

test('first-run sheet connects to a Teknik Core, remembers it, and refuses others', { skip: !canRun && 'no chromium/puppeteer-core' }, async () => {
  const b = bundle(); const bPort = await listen(b);
  const core = fakeCore('teknik-core'); const cPort = await listen(core);
  const other = fakeCore('something-else'); const oPort = await listen(other);
  const browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage();
    await page.evaluateOnNewDocument(shim({ features: { code: false, coreHere: false, coreHereOn: false } }));
    const errors = []; page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`http://127.0.0.1:${bPort}/connect.html`);
    await page.waitForSelector('#setup-sheet #choice-core');
    assert.equal(await page.$('#setup-url'), null, 'the address field waits for the choice');
    await page.click('#choice-core');
    assert.equal(await page.$eval('#setup-url', (el) => el.value), '', 'no address is filled in for the user');
    assert.match(await page.$eval('#setup-url', (el) => el.placeholder), /^https:\/\/core\.example\.com/);
    assert.equal(await page.$eval('#setup-next', (el) => el.textContent), 'Connect');
    assert.equal(await page.evaluate(() => window.teknikNative && window.teknikNative.app), 'teknik', 'shim marks the page');
    const type = async (v) => { await page.$eval('#setup-url', (el, x) => { el.value = x; el.dispatchEvent(new Event('input', { bubbles: true })); }, v); };

    // Public http is refused, local network http is allowed.
    await type('http://example.com');
    await page.click('#setup-next');
    await page.waitForFunction(() => document.getElementById('setup-msg').classList.contains('bad'));
    assert.match(await page.$eval('#setup-msg', (el) => el.textContent), /https/);

    // Something that answers but is not a Teknik Core.
    await type(`http://127.0.0.1:${oPort}`);
    await page.click('#setup-next');
    await page.waitForFunction(() => /not a Teknik Core/.test(document.getElementById('setup-msg').textContent));

    // A real (fake) core: opens it.
    await type(`http://127.0.0.1:${cPort}`);
    await Promise.all([page.waitForNavigation(), page.click('#setup-next')]);
    assert.equal(new URL(page.url()).port, String(cPort));
    assert.equal(await page.$eval('#core', (el) => el.textContent), 'core app');

    // Next launch (a new start of the app): goes straight to the saved core.
    const next = await browser.newPage();
    await next.evaluateOnNewDocument(shim({ features: { code: false, coreHere: false, coreHereOn: false } }));
    await next.goto(`http://127.0.0.1:${bPort}/connect.html`).catch(() => {});
    if (new URL(next.url()).port !== String(cPort)) await next.waitForNavigation();
    assert.equal(new URL(next.url()).port, String(cPort));

    // ?change=1 (Teknik menu > Change server) shows the choices with the saved address instead of auto-opening.
    await next.goto(`http://127.0.0.1:${bPort}/connect.html?change=1`);
    await next.waitForSelector('#setup-sheet #choice-core .now');
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(new URL(next.url()).port, String(bPort));
    await next.click('#choice-core');
    assert.equal(await next.$eval('#setup-url', (el) => el.value), `http://127.0.0.1:${cPort}`);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close(); b.close(); core.close(); other.close();
  }
});
