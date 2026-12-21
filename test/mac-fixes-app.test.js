'use strict';
// The Mac fixes (0.10.4) in the app: Chromium with the macOS desktop app's user agent and shim (data-os="macos",
// frame overlay) against app/dev/mock-core.js with MOCK_MAC=1 (one model file, loaded; the model server lists 8 ids,
// Teknik Core 3 role aliases). The three model counts agree ("1 model, loaded"), Settings > General shows no "null",
// the Settings sidebar is inset like the chat sidebar, the Keys page has one heading per section, and the Hands-on
// strip is one tidy line. Screenshots go to $MACFIX_SHOTS when it is set.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const PW = process.env.PLAYWRIGHT_CORE || '';
const CHROME = process.env.CHROMIUM || '/usr/bin/chromium';
const have = !!PW && fs.existsSync(PW) && fs.existsSync(CHROME);
const SHOTS = process.env.MACFIX_SHOTS || '';
const SHIM = fs.readFileSync(path.join(ROOT, 'desktop', 'shim', 'teknik-native.js'), 'utf8');
const MAC_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)';
const INIT = { version: '0.10.3', features: { code: true, coreHere: true, coreHereOn: true }, recentFolders: [], frame: 'overlay', autoUpdates: true, os: { notifications: true, badge: true, quickAsk: null, openWith: false, can: {} } };

let core; let port; let browser; let page;
const go = async (p) => { await page.evaluate((p) => { history.pushState({}, '', p); dispatchEvent(new PopStateEvent('popstate')); }, p); await page.waitForTimeout(500); };
const shot = async (name) => { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `macfix-${name}.png`) }); };

test.before(async () => {
  if (!have) return;
  const { chromium } = require(PW);
  port = 20000 + Math.floor(Math.random() * 20000);
  core = spawn(process.execPath, [path.join(ROOT, 'app/dev/mock-core.js'), String(port)], { stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, MOCK_MAC: '1' } });
  await new Promise((r) => core.stdout.on('data', (d) => { if (String(d).includes('http://')) r(); }));
  browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
  const ctx = await browser.newContext({ viewport: { width: 1200, height: 800 }, userAgent: MAC_UA });
  await ctx.addInitScript(SHIM.replace('/*TEKNIK_NATIVE_INIT*/null', JSON.stringify(INIT)));
  await ctx.route('http://tauri.localhost/**', (r) => r.fulfill({ status: 204, body: '' }));
  await ctx.route('tauri://localhost/**', (r) => r.fulfill({ status: 204, body: '' }));
  page = await ctx.newPage();
  page.on('pageerror', (e) => { throw e; });
  await page.goto(`http://127.0.0.1:${port}/`);
  await page.fill('#login-password', 'teknik'); await page.click('#login-form button[type=submit]');
  await page.waitForSelector('.conv-item');
});
test.after(async () => { if (browser) await browser.close(); if (core) core.kill(); });

test('the page is the macOS desktop app', { skip: !have && 'PLAYWRIGHT_CORE not set' }, async () => {
  assert.equal(await page.getAttribute('html', 'data-os'), 'macos');
});

test('one model on the Mac reads "1 model, loaded" in the sidebar, Settings and Computers, never 4 or 8', { skip: !have && 'PLAYWRIGHT_CORE not set' }, async () => {
  await page.waitForFunction(() => /model/.test(document.querySelector('#status-sub').textContent));
  const sidebar = await page.textContent('#status-sub');
  assert.match(sidebar, /^1 model, loaded/);
  await go('/settings/providers');
  const settings = await page.locator('.sp-page').innerText();
  assert.match(settings, /1 model, loaded on your computers/);
  await shot('models-settings');
  await go('/models');
  const row = page.locator('.cm-row', { hasText: 'Mac-mini.local' }).first();
  await row.waitFor();
  const text = await row.innerText();
  assert.match(text, /1 model, loaded/);
  assert.match(text, /this computer/, 'a label beside the name');
  await shot('models-computers');
  for (const t of [sidebar, settings, text]) assert.doesNotMatch(t, /\b[48] models\b|\b0 models\b/);
});

test('Settings > General: no "null", and a way to set Startup', { skip: !have && 'PLAYWRIGHT_CORE not set' }, async () => {
  await go('/settings/general');
  const text = await page.locator('.sp-page').innerText();
  assert.doesNotMatch(text, /\bnull\b/);
  assert.match(text, /Startup/);
  assert.match(text, /Set in This computer, under Settings\.|Open Teknik when you sign in/);
  await shot('general');
});

test('the Settings sidebar is inset from the window edge like the chat sidebar', { skip: !have && 'PLAYWRIGHT_CORE not set' }, async () => {
  await go('/');
  const chat = await page.evaluate(() => { const s = document.querySelector('#sidebar').getBoundingClientRect(); const c = document.querySelector('.conv-item').getBoundingClientRect(); return c.left - s.left; });
  await go('/settings/general');
  const set = await page.evaluate(() => {
    const s = document.querySelector('#sidebar').getBoundingClientRect();
    const q = document.querySelector('.sn-search').getBoundingClientRect();
    const row = document.querySelector('.settings-nav a, .settings-nav button:not(.sn-search)').getBoundingClientRect();
    return { search: q.left - s.left, row: row.left - s.left };
  });
  assert.ok(set.search >= 8, `search inset ${set.search}px`);
  assert.ok(set.row >= 8, `row inset ${set.row}px`);
  assert.ok(Math.abs(set.search - chat) <= 4, `search inset ${set.search}px matches the chat list ${chat}px`);
  await shot('settings-sidebar');
});

test('Keys: "Link a device" and "API keys" each head their own section, never two headings in a row', { skip: !have && 'PLAYWRIGHT_CORE not set' }, async () => {
  await go('/settings/keys');
  await page.waitForSelector('.sp-page h3');
  const heads = await page.locator('.sp-page h3').allInnerTexts();
  assert.ok(heads.indexOf('Link a device') >= 0 && heads.indexOf('API keys') > heads.indexOf('Link a device'), heads.join(' | '));
  const adjacent = await page.evaluate(() => [...document.querySelectorAll('.sp-page h2, .sp-page h3, .sp-page h4')]
    .filter((h) => { const n = h.nextElementSibling; return n && /^H[2-4]$/.test(n.tagName); }).map((h) => `${h.textContent} + ${h.nextElementSibling.textContent}`));
  assert.deepEqual(adjacent, []);
  const gap = await page.evaluate(() => { const hs = [...document.querySelectorAll('.sp-page h3')]; const a = hs.find((h) => h.textContent === 'API keys'); const prev = a.previousElementSibling; return a.getBoundingClientRect().top - prev.getBoundingClientRect().bottom; });
  assert.ok(gap >= 16, `room above "API keys" (${gap}px)`);
  await shot('keys');
});

test('the Hands-on strip is one line: the path is cut with an ellipsis, "No sandbox" is a short chip', { skip: !have && 'PLAYWRIGHT_CORE not set' }, async () => {
  await go('/');
  await page.evaluate(() => document.querySelector('#place-menu [data-mode="cowork"]').click());
  await page.waitForSelector('#cowork-banner:not([hidden])');
  await page.waitForTimeout(300);
  const strip = await page.evaluate(() => {
    const b = document.querySelector('#cowork-banner'); const t = document.querySelector('#cowork-text');
    const cs = getComputedStyle(t);
    return { h: b.getBoundingClientRect().height, lines: Math.round(t.getBoundingClientRect().height / parseFloat(cs.lineHeight || 20)), ws: cs.whiteSpace, ov: cs.textOverflow, flag: (document.querySelector('#cowork-banner .sandbox-flag') || {}).textContent || '', text: b.innerText };
  });
  assert.ok(strip.h <= 48, `one line (${strip.h}px)`);
  assert.equal(strip.ws, 'nowrap'); assert.equal(strip.ov, 'ellipsis');
  assert.equal(strip.flag, 'No sandbox');
  assert.ok(strip.lines <= 1, 'the sentence does not wrap');
  await page.setViewportSize({ width: 820, height: 800 });
  await page.waitForTimeout(200);
  const narrow = await page.evaluate(() => document.querySelector('#cowork-banner').getBoundingClientRect().height);
  assert.ok(narrow <= 48, `still one line in a narrow window (${narrow}px)`);
  await page.setViewportSize({ width: 1200, height: 800 });
  await shot('hands-on-strip');
});
