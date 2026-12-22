'use strict';
// The Hands-on strip above the composer reads naturally and fits ("Works on [computer]  Browser [Its own]"), at the
// owner's window width (about 1460) and on narrow phones; no option or label is cut. The browser options are short,
// their full meaning is the tooltip, and "Yours" says in one line when it cannot work yet. Also the chat's error card
// for a model that stopped while loading: plain words, the raw text as a detail line, and "Logs" (This computer >
// Logs) when that computer is the one the app runs on, else a line that says where the logs are.
// Against app/dev/mock-core.js in Chromium; skips without playwright-core or Chromium.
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

async function startMock() {
  const port = 20000 + Math.floor(Math.random() * 20000);
  const core = spawn(process.execPath, [path.join(ROOT, 'app', 'dev', 'mock-core.js'), String(port)], { stdio: ['ignore', 'pipe', 'pipe'] });
  await new Promise((resolve, reject) => { core.stdout.on('data', (d) => { if (String(d).includes('http://')) resolve(); }); core.on('exit', (c) => reject(new Error(`mock-core exited ${c}`))); });
  return { core, base: `http://127.0.0.1:${port}` };
}
async function signIn(page, base) {
  await page.goto(`${base}/`);
  await page.waitForSelector('#login:not([hidden])');
  await page.fill('#login-password', 'teknik');
  await page.click('#login-form button[type=submit]');
  await page.waitForSelector('.conv-item');
}
// Every part of the strip shows its whole text: labels are not ellipsized, each select is wide enough for the option
// it shows, and nothing runs past the strip.
function measure() {
  const b = document.querySelector('#cowork-banner');
  const ctx = document.createElement('canvas').getContext('2d');
  const out = { overflow: b.scrollWidth - b.clientWidth, cut: [], text: b.innerText };
  for (const s of b.querySelectorAll('.cowork-pick > span')) if (s.offsetParent && s.scrollWidth > s.clientWidth + 1) out.cut.push(`label ${s.textContent}`);
  for (const sel of b.querySelectorAll('.cowork-pick select')) {
    if (!sel.offsetParent) continue;
    const cs = getComputedStyle(sel);
    ctx.font = `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
    const txt = sel.options[sel.selectedIndex] ? sel.options[sel.selectedIndex].textContent : '';
    const need = ctx.measureText(txt).width + parseFloat(cs.paddingLeft) + parseFloat(cs.paddingRight) + 18; // the arrow
    if (need > sel.clientWidth + 1) out.cut.push(`${sel.id}: "${txt}" needs ${Math.round(need)} has ${sel.clientWidth}`);
  }
  return out;
}

test('the Hands-on strip reads naturally and fits at 1460 px and on phones; short browser options with tooltips', { skip: !have && 'playwright-core or chromium missing', timeout: 120000 }, async (t) => {
  const { chromium } = require(PW);
  const { core, base } = await startMock();
  const browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
  t.after(async () => { await browser.close(); core.kill(); });
  for (const [w, h, name] of [[1460, 900, 'wide'], [1024, 760, 'medium'], [390, 844, 'phone'], [360, 740, 'small-phone']]) {
    const page = await (await browser.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: SHOTS ? 2 : 1 })).newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    // No browser paired yet: "Yours" says so in one line.
    await page.route('**/api/browser/endpoints**', (route) => route.fulfill({ json: { data: [] } }));
    await signIn(page, base);
    if (w < 600) { await page.evaluate(() => document.body.classList.remove('drawer-open')); }
    await page.click('#place-chip'); await page.click('#place-menu [data-mode="cowork"]');
    await page.waitForSelector('#cowork-banner:not([hidden])');
    await page.waitForSelector('#cowork-browser-pick:not([hidden])');
    await page.waitForFunction(() => !!document.querySelector('#cowork-browser option[value="your-browser"]').title);
    const text = await page.locator('#cowork-banner').innerText();
    assert.doesNotMatch(text, /Hands-on on/, 'the label reads naturally');
    assert.match(text, /Works on/);
    assert.deepEqual(await page.locator('#cowork-browser option').allTextContents(), ['Its own', 'Yours']);
    assert.match(await page.locator('#cowork-browser option[value="computer"]').getAttribute('title'), /^The AI opens its own browser on my-computer$/);
    assert.match(await page.locator('#cowork-browser option[value="your-browser"]').getAttribute('title'), /Teknik extension \(pair it first\)/);
    let m = await page.evaluate(measure);
    assert.deepEqual(m.cut, [], `${name}: nothing cut`);
    assert.ok(m.overflow <= 0, `${name}: the strip does not run over (${m.overflow})`);
    if (SHOTS) await page.locator('.composer').screenshot({ path: path.join(SHOTS, `strip-${name}-own.png`) });
    // Pick "Yours" with nothing paired: the hint says what to do, still nothing cut.
    await page.selectOption('#cowork-browser', 'your-browser');
    await page.waitForSelector('#cowork-browser-hint:not([hidden])');
    assert.equal(await page.locator('#cowork-browser-hint').textContent(), 'Pair the Teknik extension first');
    m = await page.evaluate(measure);
    assert.deepEqual(m.cut, [], `${name}: nothing cut with the hint`);
    assert.ok(m.overflow <= 0, `${name}: no overflow with the hint (${m.overflow})`);
    if (SHOTS) await page.locator('.composer').screenshot({ path: path.join(SHOTS, `strip-${name}-yours.png`) });
    assert.deepEqual(errors, []);
    await page.context().close();
  }
});

test('a model that stopped while loading: plain words, the raw text as a detail, Logs opens This computer > Logs here', { skip: !have && 'playwright-core or chromium missing', timeout: 120000 }, async (t) => {
  const { chromium } = require(PW);
  const { core, base } = await startMock();
  const browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
  t.after(async () => { await browser.close(); core.kill(); });
  const RAW = 'unspecific error: upstream command exited prematurely';
  const run = async ({ local, native }) => {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: SHOTS ? 2 : 1 });
    // The desktop app's page: This computer is shown by the app (window.teknikNative.openComputer).
    if (native) await ctx.addInitScript(() => { window.__opened = []; window.teknikNative = { apiVersion: 2, features: { coreHere: true }, openComputer: (s) => window.__opened.push(s) }; });
    const page = await ctx.newPage();
    const errors = []; page.on('pageerror', (e) => errors.push(e.message));
    await page.route('**/api/conversations/*/messages', (route) => route.fulfill({ status: 200, headers: { 'content-type': 'text/event-stream' },
      body: `event: start\ndata: {"model":"main"}\n\nevent: error\ndata: ${JSON.stringify({ message: 'The model on cachyos stopped while loading. It may be too big for this computer, or its file may be damaged. Try again, pick a smaller model, or look at the logs.', detail: RAW, computer: 'cachyos', local, reason: 'stopped' })}\n\n` }));
    await signIn(page, base);
    await page.fill('#input', 'hello');
    await page.click('#send-btn');
    const card = page.locator('.notice[role="alert"]').last();
    await card.waitFor();
    const txt = await card.innerText();
    assert.match(txt, /^The model on cachyos stopped while loading\./);
    assert.match(txt, /Details: unspecific error: upstream command exited prematurely/);
    assert.doesNotMatch(txt, /model backend error/);
    return { page, card, errors, ctx };
  };
  // This computer (the desktop app's own Core on 127.0.0.1): a Logs button.
  let r = await run({ local: true, native: true });
  assert.equal(await r.card.locator('[data-action="error-logs"]').count(), 1);
  if (SHOTS) await r.card.screenshot({ path: path.join(SHOTS, 'model-error-here.png') });
  await r.card.locator('[data-action="error-logs"]').click();
  assert.deepEqual(await r.page.evaluate(() => window.__opened), ['logs']);
  assert.deepEqual(r.errors, []);
  await r.ctx.close();
  // Another computer: no Logs button, a line that says where the logs are.
  r = await run({ local: false, native: true });
  assert.equal(await r.card.locator('[data-action="error-logs"]').count(), 0);
  assert.match(await r.card.innerText(), /The logs are on cachyos: open Teknik there and go to This computer > Logs/);
  if (SHOTS) await r.card.screenshot({ path: path.join(SHOTS, 'model-error-elsewhere.png') });
  assert.deepEqual(r.errors, []);
  await r.ctx.close();
});
