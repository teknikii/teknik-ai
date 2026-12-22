'use strict';
// Teknik Core on Android, AC3 (docs/plans/android-core.md, contracts section 47), in Chromium with the Android app's
// user agent and shim, a fake app bridge (window.teknikAndroidCore and the teknikCore channel, as CoreBridge.kt offers
// them) and a real runtime with a phone's hardware:
//  - first run on a phone (390 wide, and a foldable's inner screen): "On this phone" can be picked, is not greyed
//    out, and starts Teknik Core through the channel; the models step shows the phone line and the phone rule
//    (max(4 GB, 40 percent) kept free) and preselects a small model that fits easily; Cancel is there;
//  - a 4 GB phone: nothing is preselected and it says nothing fits;
//  - the iPhone app: "On this phone" is shown as unavailable, with the reason and a link to linking a computer;
//  - This phone (Computers and models): the pages say "this phone", never "this computer".
// Screenshots go to $AC3_SHOTS when it is set.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { ROOT, BIN, dataDir, workspace } = require('./core-app-helpers');
const { serveBundle, shim: bundleShim } = require('./desktop-bundle-helper');

const PW = process.env.PLAYWRIGHT_CORE || '/nonexistent';
const CHROME = process.env.CHROMIUM || '/usr/bin/chromium';
const SHOTS = process.env.AC3_SHOTS || '';
const skip = !fs.existsSync(PW) || !fs.existsSync(CHROME) ? 'playwright-core or chromium not found' : false;
const { App } = require(path.join(ROOT, 'packages/core-runtime/main.js'));
const { createControl } = require(path.join(ROOT, 'packages/core-runtime/control.js'));

const GiB = 1024 ** 3;
const phoneHw = (gb) => ({ platform: 'android', arch: 'arm64', backend: 'cpu', gpu: null, ramTotal: gb * GiB, cpuCores: 8, phone: true, note: '' });
const noReleases = { llamaCpp: () => { throw new Error('preinstalled'); }, llamaSwap: () => { throw new Error('preinstalled'); }, hfFile: () => { throw new Error('no downloads in this test'); } };
const ANDROID_UA = 'Mozilla/5.0 (Linux; Android 15; Pixel 9 Pro Fold) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Mobile Safari/537.36';
const IOS_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148';

let browser; let bundle;
test.before(async () => {
  if (skip) return;
  bundle = serveBundle([]);
  await new Promise((r) => bundle.listen(0, '127.0.0.1', r));
  const { chromium } = require(PW);
  browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
});
test.after(async () => { if (skip) return; await browser.close(); bundle.close(); bundle.closeAllConnections(); });

const open = new Set();
async function runtime(gb) {
  const a = new App({ data: await dataDir({}), resources: ROOT, hw: phoneHw(gb), binDir: BIN, releases: noReleases, workspace: workspace() });
  const c = createControl(a);
  const url = `http://127.0.0.1:${await c.listen(0)}`;
  await a.init();
  a.setupLocal = async () => { a.settings.patch({ mode: 'local' }); a.emit('changed'); return a.snapshot(); };
  return { app: a, ctl: c, url };
}

// The Android app's page: its shim (the platform comes from the user agent) and, when `core`, CoreBridge's caps and
// channel answering like CoreService (off until "start", then ready with the runtime's control address and token).
// readyAfter: ms from Start until it says ready (the first start unpacks and sets up; "starting" meanwhile).
// The smoke build says "smoke" to every hello until the page says smoke-done (CoreBridge.kt). notes: the page's steps.
// before(ctx): runs before the page loads (saved choices in localStorage).
async function page(rt, { path: p, width = 390, height = 844, scheme = 'light', ua = ANDROID_UA, core = true, started = false, smoke = false, readyAfter = 0, engine = true, before = null } = {}) {
  const ctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: SHOTS ? 2 : 1, colorScheme: scheme, userAgent: ua, isMobile: true, hasTouch: true });
  const asked = []; const notes = [];
  let on = started; let since = started ? 0 : null; let smokeOn = smoke;
  await ctx.exposeFunction('__coreAsk', (raw) => {
    const m = JSON.parse(raw); asked.push(m.do);
    if (m.do === 'note') { notes.push(m.text); return null; }
    if (m.do === 'smoke-done') { smokeOn = false; return null; }
    if (m.do === 'start' && !on) { on = true; since = Date.now(); }
    if (m.do === 'stop') on = false;
    const st = !on ? { state: 'off' } : Date.now() - since < readyAfter ? { state: 'starting' } : { state: 'ready', control: rt.url, token: rt.ctl.token };
    const reply = m.do === 'hello' ? { hello: true, ...(smokeOn ? { smoke: 'core' } : {}) } : m.do === 'log' ? { log: ['a line'] } : { ...st, supported: true, engine };
    return JSON.stringify({ ...reply, id: m.id });
  });
  if (before) await before(ctx);
  await ctx.addInitScript(bundleShim({ features: { code: false, coreHere: false, coreHereOn: false }, codeCore: null }));
  if (core) {
    await ctx.addInitScript(() => {
      window.teknikAndroidCore = Object.freeze({ supported: true, engine: true, abi: 'arm64-v8a' });
      const ch = new EventTarget();
      ch.postMessage = (s) => { window.__coreAsk(s).then((r) => { if (r) ch.dispatchEvent(new MessageEvent('message', { data: r })); }); };
      window.teknikCore = ch;
    });
  }
  open.add(ctx);
  const pg = await ctx.newPage();
  const errors = []; pg.on('pageerror', (e) => errors.push(e.message));
  if (process.env.AC3_DEBUG) pg.on('console', (m) => console.log('page:', m.type(), m.text().slice(0, 300)));
  await pg.goto(`http://127.0.0.1:${bundle.address().port}${p}`);
  return { p: pg, errors, ctx, asked, notes };
}
async function done(rt) { for (const c of open) await c.close().catch(() => {}); open.clear(); rt.ctl.server.close(); rt.ctl.server.closeAllConnections(); await rt.app.shutdown().catch(() => {}); }
const shot = async (p, name) => { if (SHOTS) { fs.mkdirSync(SHOTS, { recursive: true }); await p.screenshot({ path: path.join(SHOTS, `${name}.png`), fullPage: false }); } };

test('first run on an 8 GB phone: On this phone can be picked, starts Teknik Core and picks a model that fits easily', { skip }, async () => {
  const rt = await runtime(8);
  try {
    for (const [width, height, scheme, name] of [[390, 844, 'light', 'phone'], [673, 841, 'dark', 'fold-inner']]) {
      const { p, errors, ctx, asked } = await page(rt, { path: '/index.html', width, height, scheme });
      const here = p.locator('#choice-here');
      await here.waitFor({ timeout: 30000 });
      assert.match(await here.innerText(), /On this phone/);
      assert.equal(await here.getAttribute('aria-disabled'), null, 'not greyed out');
      assert.equal(await p.locator('[data-choice="here"].off').count(), 0);
      assert.equal(await p.locator('#here-no').count(), 0, 'no "cannot run here" reason');
      await shot(p, `ac3-${name}-where`);
      await here.click();
      assert.match(await p.locator('[data-choice="here"]').innerText(), /notification with Stop/);
      assert.equal(await p.locator('#here-lend, [data-sub="attach"]').count(), 0, 'a phone never lends its GPU');
      await shot(p, `ac3-${name}-where-picked`);
      await p.locator('#setup-next').click();
      await p.getByText('Choose your models').waitFor({ timeout: 60000 });
      assert.ok(asked.includes('start'), 'Teknik Core was started through the channel');
      const hw = await p.locator('#setup-sheet .mhw').getAttribute('data-hw');
      assert.equal(hw, 'phone');
      const line = await p.locator('#setup-sheet .mhw-line').innerText();
      assert.match(line, /^This phone: 8\.6 GB memory, shared by everything it runs/, 'an 8 GiB phone');
      assert.match(line, /4\.0 GB kept free for Android and your apps\. Models run on the CPU/, 'max(4 GB, 40 percent of 8 GiB) = 4 GB');
      const lead = await p.locator('#setup-sheet .setup-lead').first().innerText();
      assert.doesNotMatch(lead, /this computer/);
      const main = await p.locator('#setup-sheet [data-role="main"] select option:checked').innerText();
      assert.match(main, /Qwen3 1\.7B/i, `preselected ${main}`);
      assert.match(main, /fits/i);
      assert.equal(await p.locator('#setup-cancel').count(), 1, 'Cancel');
      await shot(p, `ac3-${name}-models`);
      // The phone's own steps: a name only (no models folder), then no Start with my computer and no keys.
      await p.locator('#setup-next').click();
      await p.getByText('Name and storage').waitFor();
      assert.equal(await p.locator('input[aria-label="Models folder"]').count(), 0);
      await shot(p, `ac3-${name}-name`);
      await p.locator('#setup-next').click();
      await p.getByText('Ready to set up').waitFor();
      assert.equal(await p.locator('[data-autostart]').count(), 0);
      assert.equal(await p.locator('kbd.skbd').count(), 0);
      assert.match(await p.locator('#setup-next').innerText(), /Download and set up/);
      const review = await p.locator('[data-step="review"]').innerText();
      assert.match(review, /Coder\s+Qwen3 1\.7B \(same as Main\)/, 'a shared role is not a second download');
      assert.match(await p.locator('.setup-steps li.on').innerText(), /Review/);
      assert.doesNotMatch(await p.locator('.setup-steps').innerText(), /Shortcuts|Your folders/);
      await shot(p, `ac3-${name}-review`);
      assert.deepEqual(errors, []);
      await ctx.close();
    }
  } finally { await done(rt); }
});

test('a 4 GB phone: nothing is preselected, and it says so', { skip }, async () => {
  const rt = await runtime(4);
  try {
    const { p, errors, ctx } = await page(rt, { path: '/index.html' });
    await p.locator('#choice-here').click();
    await p.locator('#setup-next').click();
    await p.getByText('Choose your models').waitFor({ timeout: 60000 });
    assert.match(await p.locator('[data-none-fits]').innerText(), /No recommended model fits this phone/);
    const main = await p.locator('#setup-sheet [data-role="main"] select option:checked').innerText().catch(() => '');
    assert.doesNotMatch(main, /Qwen|Gemma|Llama/i, `nothing preselected (${main})`);
    assert.equal(await p.locator('#setup-sheet [data-role="main"] .mbadge').count(), 0, 'no fit badge: nothing picked');
    await shot(p, 'ac3-phone4-models');
    // Cancel goes back to the app with nothing set up.
    await p.locator('#setup-cancel').click();
    assert.deepEqual(errors, []);
    await ctx.close();
  } finally { await done(rt); }
});

test('the iPhone app: On this phone is shown, unavailable, with the reason and a way to link a computer', { skip }, async () => {
  const rt = await runtime(8);
  try {
    const { p, errors, ctx } = await page(rt, { path: '/index.html', ua: IOS_UA, core: false });
    const here = p.locator('#choice-here');
    await here.waitFor({ timeout: 30000 });
    assert.match(await here.innerText(), /On this phone/);
    assert.equal(await here.getAttribute('aria-disabled'), 'true');
    assert.match(await p.locator('#here-no').innerText(), /An iPhone does not let an app run Teknik Core in the background/);
    await shot(p, 'ac3-iphone-where');
    await p.locator('#here-link').click();
    assert.equal(await p.locator('#choice-link').getAttribute('aria-checked'), 'true');
    assert.deepEqual(errors, []);
    await ctx.close();
  } finally { await done(rt); }
});

test('This phone in Computers and models: phone words, the phone line, Stop and Start over', { skip }, async () => {
  const rt = await runtime(12);
  try {
    await rt.app.setupLocal();
    // Off: the page offers to turn it on, in a phone's words, and the text wraps on a phone.
    const off = await page(rt, { path: '/index.html#/models/this' });
    await off.p.locator('[data-core-here="off"]').waitFor({ timeout: 60000 });
    assert.match(await off.p.locator('[data-core-here="off"]').innerText(), /already in the app/);
    const wide = await off.p.evaluate(() => [...document.querySelectorAll('[data-core-here="off"] *')].some((n) => n.getBoundingClientRect().right > window.innerWidth + 1));
    assert.equal(wide, false, 'nothing runs off the right edge');
    await shot(off.p, 'ac3-this-phone-off');
    await off.ctx.close(); open.delete(off.ctx);
    // On: the phone line, the models, Stop and Start over.
    const { p, errors, ctx, asked } = await page(rt, { path: '/index.html#/models/this/settings', started: true });
    await p.locator('[data-action="core.start-over"]').waitFor({ timeout: 60000 });
    await p.waitForTimeout(500);
    const text = await p.locator('body').innerText();
    assert.doesNotMatch(text, /[Tt]his computer/, 'no "this computer" on a phone');
    assert.match(text, /This phone/);
    assert.match(text, /Stop it to free this phone/);
    await shot(p, 'ac3-this-phone-settings');
    await p.locator('[data-action="core.stop"]').click();
    await p.waitForFunction(() => true);
    await p.waitForTimeout(300);
    assert.ok(asked.includes('stop'), 'Stop goes to the app (CoreService)');
    assert.deepEqual(errors, []);
    await ctx.close();
  } finally { await done(rt); }
});

test('the smoke build: hello answers smoke, and the page starts Teknik Core, sets it up and opens its chats signed in', { skip }, async () => {
  const rt = await runtime(8);
  let setup = 0;
  const base = `http://127.0.0.1:${bundle.address().port}`;
  rt.app.setupLocal = async () => { setup++; rt.app.settings.patch({ mode: 'local' }); rt.app.emit('changed'); return rt.app.snapshot(); };
  rt.app.openUrl = async () => `${base}/smoke-landed`; // stands in for <core>/api/auth/desktop?t=...
  try {
    const { p, errors, asked } = await page(rt, { path: '/index.html', smoke: true });
    await p.waitForURL(/\/smoke-landed$/, { timeout: 60000 });
    assert.ok(asked.includes('hello') && asked.includes('start'), asked.join());
    assert.equal(setup, 1, 'set up for this phone once');
    assert.deepEqual(errors, []);
    // Without the smoke answer nothing starts by itself.
    const plain = await page(rt, { path: '/index.html' });
    await plain.p.locator('#choice-here').waitFor({ timeout: 30000 });
    await plain.p.waitForTimeout(1500);
    assert.ok(!plain.asked.includes('start'), 'no start without the smoke build');
  } finally { await done(rt); }
});

test('the smoke build opens Teknik Core with the model server stopped and not in the build, after a slow set-up and a reload', { skip }, async () => {
  const rt = await runtime(8);
  const base = `http://127.0.0.1:${bundle.address().port}`;
  let setup = 0; let chats = false;
  // As the runtime does: the mode is saved at once, its chats start a while later (the database on a slow phone).
  rt.app.setupLocal = async () => { setup++; rt.app.settings.patch({ mode: 'local' }); await new Promise((r) => setTimeout(r, 2500)); chats = true; rt.app.emit('changed'); return rt.app.snapshot(); };
  rt.app.openUrl = async () => (chats ? `${base}/smoke-landed?t=secret-sign-in` : null);
  try {
    assert.equal(rt.app.engine.state.status, 'stopped', '"AI is stopped", as in the x86_64 build');
    const { p, errors, asked, notes } = await page(rt, { path: '/index.html', smoke: true, engine: false, readyAfter: 1500 });
    // The page loads again while Teknik Core is still starting: the smoke build still says smoke, so it goes on.
    await p.waitForFunction(() => (window.__teknikCoreSteps || []).some((l) => /setting it up/.test(l)), null, { timeout: 30000 });
    await p.reload();
    await p.waitForURL(/\/smoke-landed/, { timeout: 60000 });
    assert.equal(setup, 1, 'set up once: the reloaded page found it set up and waited for its chats');
    assert.ok(asked.includes('smoke-done'), 'the page told the app it is on its way');
    assert.ok(notes.includes('smoke: start') && notes.some((n) => n === 'waiting for its chats') && notes.includes('opening its chats'), notes.join(' | '));
    assert.ok(!notes.join(' ').includes('secret-sign-in') && !notes.join(' ').includes(rt.ctl.token), 'no sign-in link or token in the log');
    assert.deepEqual(errors, []);
  } finally { await done(rt); }
});

test('the smoke build: a set-up that fails says where, in the app\'s log and on the page', { skip }, async () => {
  const rt = await runtime(8);
  rt.app.setupLocal = async () => { throw new Error('the database did not start'); };
  try {
    const { p, notes } = await page(rt, { path: '/index.html', smoke: true });
    await p.waitForFunction(() => (window.__teknikCoreSteps || []).some((l) => /failed while/.test(l)), null, { timeout: 30000 });
    const failed = notes.find((n) => n.startsWith('failed while'));
    assert.match(failed || '', /^failed while setting it up for this phone: POST \/setup\/local: the database did not start$/);
    assert.match(p.url(), /\/index\.html/, 'the page stays');
  } finally { await done(rt); }
});

test('On this phone saved: the app opens Teknik Core once it is ready, however long it takes to start', { skip }, async () => {
  const rt = await runtime(8);
  const base = `http://127.0.0.1:${bundle.address().port}`;
  rt.app.settings.patch({ mode: 'local' });
  rt.app.openUrl = async () => `${base}/here-landed`;
  try {
    const before = (ctx) => ctx.addInitScript(() => { try { localStorage.setItem('teknik.coreUrl', 'here'); } catch { /* landed page */ } });
    const { p, errors, asked } = await page(rt, { path: '/index.html', readyAfter: 5000, engine: false, before });
    await p.waitForURL(/\/here-landed$/, { timeout: 60000 });
    assert.ok(asked.includes('start'), 'started when it was off');
    assert.ok(asked.filter((a) => a === 'status').length >= 4, 'it waited while Teknik Core said starting');
    assert.deepEqual(errors, []);
  } finally { await done(rt); }
});

test('This phone, Connections: "Let other devices use this phone\'s AI" is off until the phone turns it on', { skip }, async () => {
  const rt = await runtime(12);
  try {
    await rt.app.setupLocal();
    let serving = false; const puts = [];
    rt.app.phoneLink = async () => ({ uid: 1, mod: { status: async () => ({ serving, devices: [], asks: [], network: { on: serving } }) } });
    const real = rt.app.setLinkOthers.bind(rt.app);
    rt.app.setLinkOthers = async (on) => { puts.push(on); const r = await real(on); serving = on; return r; };
    const { p, errors, ctx } = await page(rt, { path: '/index.html#/models/this/connections', started: true });
    const box = p.locator('input[data-action="phone.serve"]');
    await box.waitFor({ timeout: 60000 });
    await p.waitForFunction(() => { const b = document.querySelector('input[data-action="phone.serve"]'); return b && !b.disabled; }, null, { timeout: 30000 });
    assert.equal(await box.isChecked(), false, 'off by default');
    assert.match(await p.locator('[data-serve-note]').innerText(), /battery drains faster and the phone can get warm/);
    assert.equal(await p.locator('#here-phone-link').count(), 0, 'no code to show while off');
    assert.equal(await p.getByText('A browser on your network').count(), 0);
    assert.doesNotMatch(await p.locator('.cm-here').innerText(), /[Tt]his computer/);
    await shot(p, 'ac3-serve-off');
    await box.click();
    await p.locator('#here-phone-link').waitFor({ timeout: 10000 });
    assert.deepEqual(puts, [true]);
    assert.equal(rt.app.settings.get().linkOthers, true);
    assert.equal(await p.locator('input[data-action="phone.serve"]').isChecked(), true);
    await shot(p, 'ac3-serve-on');
    await p.locator('input[data-action="phone.serve"]').click();
    await p.waitForFunction(() => !document.querySelector('#here-phone-link'), null, { timeout: 10000 });
    assert.deepEqual(puts, [true, false]);
    assert.deepEqual(errors, []);
    await ctx.close();
  } finally { await done(rt); }
});

test('the phone apps send plain http only inside your own network; desktop and browsers are left alone', { skip }, async () => {
  const rt = await runtime(8);
  try {
    const probe = async (pg) => pg.evaluate(async () => {
      const one = async (u) => { try { await fetch(u, { signal: AbortSignal.timeout(400) }); return 'ok'; } catch (e) { return e && e.code === 'not_private' ? 'refused' : 'tried'; } };
      const ctor = (C, u) => { try { const x = new C(u); x.close(); return 'tried'; } catch (e) { return e && e.code === 'not_private' ? 'refused' : 'tried'; } };
      return {
        publicHttp: await one('http://203.0.113.7:9/x'), publicHttps: await one('https://203.0.113.7:9/x'), lan: await one('http://192.168.255.254:9/x'),
        own: await one('/index.html'), es: ctor(EventSource, 'http://203.0.113.7:9/e'), ws: ctor(WebSocket, 'ws://203.0.113.7:9/w'), wsLan: ctor(WebSocket, 'ws://10.255.255.254:9/w'),
      };
    });
    const phone = await page(rt, { path: '/index.html' });
    await phone.p.locator('#choice-here').waitFor({ timeout: 30000 });
    assert.deepEqual(await probe(phone.p), { publicHttp: 'refused', publicHttps: 'tried', lan: 'tried', own: 'ok', es: 'refused', ws: 'refused', wsLan: 'tried' });
    await phone.ctx.close(); open.delete(phone.ctx);
    // The desktop app (Linux shim, desktop user agent): no guard.
    const ctx = await browser.newContext({ viewport: { width: 1200, height: 800 } }); open.add(ctx);
    await ctx.addInitScript(bundleShim({}));
    const pg = await ctx.newPage();
    await pg.goto(`http://127.0.0.1:${bundle.address().port}/index.html`);
    await pg.waitForFunction(() => document.readyState === 'complete');
    const d = await probe(pg);
    assert.equal(d.publicHttp, 'tried'); assert.equal(d.es, 'tried');
  } finally { await done(rt); }
});
