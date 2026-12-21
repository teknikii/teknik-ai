'use strict';
// WP-U5, in Chromium against the bundled app and a real runtime with a fake engine. The computer is the owner's
// 16 GB Mac mini (unified memory):
//  - the role labels of the models step never collapse (900 and 1200 wide);
//  - the hardware summary and the memory budget bar, with the gap kept free for macOS first;
//  - a small Main model shared by Coder and Quick is preselected; a second large model turns the bar over budget
//    and says so, and Share the Main model puts it back;
//  - Cancel, Back and Esc on the sheet;
//  - This computer: the budget, Remove per model, Stop Teknik Core here and Start over, which reopens the sheet.
// Screenshots (light and dark, 900 and 1200, macOS frame) go to U5_SHOTS when it is set.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { ROOT, BIN, dataDir, workspace } = require('./core-app-helpers');
const { serveBundle, shim: bundleShim } = require('./desktop-bundle-helper');

const PW = process.env.PLAYWRIGHT_CORE || '/nonexistent';
const CHROME = process.env.CHROMIUM || '/usr/bin/chromium';
const SHOTS = process.env.U5_SHOTS || '';
const skip = !fs.existsSync(PW) || !fs.existsSync(CHROME) ? 'playwright-core or chromium not found' : false;
const { App } = require(path.join(ROOT, 'packages/core-runtime/main.js'));
const { createControl } = require(path.join(ROOT, 'packages/core-runtime/control.js'));

const GiB = 1024 ** 3;
const MAC16 = { platform: 'darwin', arch: 'arm64', backend: 'metal', gpu: { vendor: 'apple', name: 'Apple M2', vramTotal: 0.7 * 17.18e9 }, ramTotal: 17.18e9, cpuCores: 8, note: '' };
const noReleases = { llamaCpp: () => { throw new Error('preinstalled'); }, llamaSwap: () => { throw new Error('preinstalled'); }, hfFile: () => { throw new Error('no downloads in this test'); } };

let browser; let bundle; const calls = [];
test.before(async () => {
  if (skip) return;
  bundle = serveBundle([]);
  await new Promise((r) => bundle.listen(0, '127.0.0.1', r));
  const { chromium } = require(PW);
  browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
});
test.after(async () => { if (skip) return; await browser.close(); bundle.close(); bundle.closeAllConnections(); });

async function runtime(opts = {}) {
  const a = new App({ data: await dataDir(opts), resources: ROOT, hw: MAC16, binDir: BIN, releases: noReleases, workspace: workspace() });
  const c = createControl(a);
  const url = `http://127.0.0.1:${await c.listen(0)}`;
  await a.init();
  return { app: a, ctl: c, url };
}

async function page(rt, { path: p, width = 1200, scheme = 'dark', invoke = null, here = false } = {}) {
  const ctx = await browser.newContext({ viewport: { width, height: 860 }, deviceScaleFactor: SHOTS ? 2 : 1, colorScheme: scheme });
  const normal = (cmd) => (cmd === 'core_here_info' ? { control: rt.url, token: rt.ctl.token } : cmd === 'core_here_status' ? { supported: true, on: true, phase: 'running' } : cmd === 'core_here_get_autostart' ? false : null);
  await ctx.exposeFunction('__tauriInvoke', (cmd, args) => { calls.push([cmd, args]); return (invoke || normal)(cmd, args, normal); });
  await ctx.addInitScript(() => { window.__tauriWrap = (r) => (r && r.__error ? Promise.reject(r.__error) : r); });
  await ctx.addInitScript(() => { window.__TAURI__ = { core: { invoke: (cmd, args) => window.__tauriInvoke(cmd, args || null).then(window.__tauriWrap) } }; });
  await ctx.addInitScript(bundleShim({ platform: 'macos' }));
  if (here) await ctx.addInitScript(() => { if (!sessionStorage.getItem('u5.once')) { sessionStorage.setItem('u5.once', '1'); localStorage.setItem('teknik.coreUrl', 'here'); } });
  const pg = await ctx.newPage();
  const errors = []; pg.on('pageerror', (e) => errors.push(e.message)); pg.on('response', async (r) => { if (r.status() >= 500) errors.push('URL ' + r.request().method() + ' ' + r.url() + ' ' + (await r.text().catch(() => '?'))); }); pg.on('console', (m) => { if (m.type() === 'error' && !/status of 404/.test(m.text())) errors.push(m.text()); });
  await pg.goto(`http://127.0.0.1:${bundle.address().port}${p}`);
  return { p: pg, errors, ctx };
}
const shot = async (p, name) => { if (SHOTS) { fs.mkdirSync(SHOTS, { recursive: true }); await p.screenshot({ path: path.join(SHOTS, `${name}.png`) }); } };

test('models step on a 16 GB Mac: labels never collapse, the budget keeps a gap for macOS, a second big model is over budget', { skip }, async () => {
  const rt = await runtime();
  rt.app.setupLocal = async () => { rt.app.settings.patch({ mode: 'local' }); rt.app.emit('changed'); return rt.app.snapshot(); };
  try {
    for (const width of [900, 1200]) {
      for (const scheme of ['light', 'dark']) {
        const { p, errors, ctx } = await page(rt, { path: '/index.html#/setup/here', width, scheme });
        await p.getByText('Choose your models').waitFor({ timeout: 60000 });
        // 1. The role labels keep their width (WebKit collapsed them to one letter).
        const boxes = await p.locator('#setup-sheet .setup-role').evaluateAll((rows) => rows.map((r) => {
          const t = r.querySelector('.srow-t').getBoundingClientRect(); const s = r.querySelector('select'); const sh = s ? s.getBoundingClientRect().height : 0;
          return { role: r.dataset.role, w: t.width, sh };
        }));
        assert.ok(boxes.length >= 3, 'Main, Coder and Quick');
        for (const b of boxes) {
          assert.ok(b.w >= 120, `${b.role} label is ${b.w}px wide at ${width}`);
          assert.ok(b.w > b.sh, `${b.role} label is wider than the select is tall`);
        }
        // 2. What this computer has, and the budget with the gap kept free first.
        const hw = await p.locator('#setup-sheet .mhw').innerText();
        assert.match(hw, /Apple M2/); assert.match(hw, /GB/);
        const bar = p.locator('#setup-sheet .mbudget').first();
        assert.equal(await bar.getAttribute('data-budget-state'), 'ok');
        assert.equal(await bar.locator('.mbar [data-seg]').first().getAttribute('data-seg'), 'reserve');
        assert.match(await bar.innerText(), /4\.3 GB kept free for macOS and your apps/);
        assert.match(await bar.innerText(), /one at a time/);
        // 3. A small Main, shared by Coder and Quick; big ones are labelled and not preselected.
        const main = p.getByLabel('Main model'); const coder = p.getByLabel('Coder model');
        assert.match(await main.locator('option:checked').innerText(), /Qwen3 VL 8B.*Fits easily/);
        assert.equal(await coder.inputValue(), 'shared');
        assert.match(await bar.innerText(), /shared with Main/);
        assert.match(await p.locator('#setup-sheet [data-total]').innerText(), /Download: 6\.\d GB/, 'the shared Main model is downloaded once, and counted');
        const big = (await coder.locator('option').allInnerTexts()).find((o) => /Qwen3 Coder 30B/.test(o));
        assert.match(big, /Too big for this computer/);
        await shot(p, `models-${width}-${scheme}`);
        if (width === 1200 && scheme === 'dark') {
          // A second large model: the bar goes over budget and says what to do.
          await coder.selectOption({ label: big });
          await p.locator('#setup-sheet .mbudget[data-budget-state="over"]').waitFor();
          const over = p.locator('#setup-sheet [data-budget="over"]');
          assert.match(await over.innerText(), /too big with your other picks/i);
          assert.ok(await p.locator('#setup-next').isDisabled(), 'Continue waits for a choice');
          await shot(p, 'models-over-budget');
          await over.getByRole('button', { name: 'Share the Main model' }).click();
          await p.locator('#setup-sheet .mbudget[data-budget-state="ok"]').waitFor();
          assert.equal(await coder.inputValue(), 'shared');
          // Cancel and Back are on every step; Esc closes when nothing is downloading.
          assert.equal(await p.locator('#setup-cancel').count(), 1);
          assert.equal(await p.locator('#setup-back').count(), 1);
          await p.keyboard.press('Escape');
          await p.locator('#setup-sheet').waitFor({ state: 'hidden' });
        }
        assert.deepEqual(errors, []);
        await ctx.close();
      }
    }
  } finally { rt.ctl.server.close(); rt.ctl.server.closeAllConnections(); await rt.app.shutdown(); }
});

test('This computer: the budget, Remove per model, and Start over reopens the sheet', { skip }, async () => {
  const rt = await runtime({ models: ['qwen3-4b', 'qwen3-8b'], settings: { mode: 'attach-never' } });
  rt.app.settings.patch({ mode: null });
  try {
    for (const [width, scheme] of [[1200, 'light'], [900, 'dark']]) {
      const { p, errors, ctx } = await page(rt, { path: '/models/this/models', width, scheme, here: true });
      await p.locator('.hc-budget .mbudget').waitFor({ timeout: 60000 });
      assert.match(await p.locator('.hc-budget').innerText(), /kept free for macOS/);
      assert.equal(await p.locator('[data-gpu]').count(), 0, 'no separate GPU memory figure on unified memory');
      assert.ok(await p.getByRole('button', { name: 'Remove Qwen3 8B' }).count() === 1, 'Remove with the model name');
      await shot(p, `this-computer-models-${width}-${scheme}`);
      await p.evaluate(() => { location.hash = '/models/this/settings'; });
      await p.locator('[data-section="memory-reserve"]').waitFor();
      await p.getByRole('button', { name: 'Stop Teknik Core here' }).waitFor();
      await shot(p, `this-computer-settings-${width}-${scheme}`);
      assert.deepEqual(errors, []);
      if (scheme === 'dark') {
        // Remove one model: confirm, then it is gone.
        p.once('dialog', (d) => { assert.match(d.message(), /Remove Qwen3 8B \(.*GB\)\? This frees/); d.accept(); });
        await p.evaluate(() => { location.hash = '/models/this/models'; });
        await p.getByRole('button', { name: 'Remove Qwen3 8B' }).click();
        await p.getByRole('button', { name: 'Remove Qwen3 8B' }).waitFor({ state: 'detached' });
        assert.equal(rt.app.engine.isInstalled('qwen3-8b'), false);
        // Start over: lists what goes, conversations unticked, then the first-run sheet.
        await p.evaluate(() => { location.hash = '/models/this/settings'; });
        await p.getByRole('button', { name: 'Start over' }).click();
        const sheet = p.locator('[data-reset="sheet"]');
        await sheet.waitFor();
        assert.match(await sheet.locator('[data-reset="models"]').innerText(), /Qwen3 4B, .*GB/);
        assert.equal(await sheet.locator('[data-reset="conversations"]').isChecked(), false);
        await shot(p, 'start-over');
        await sheet.getByRole('button', { name: 'Start over' }).click();
        await p.locator('#setup-sheet').waitFor({ timeout: 30000 });
        assert.equal(rt.app.engine.installed().length, 0);
        assert.deepEqual(errors, []);
      }
      await ctx.close();
    }
  } finally { rt.ctl.server.close(); rt.ctl.server.closeAllConnections(); await rt.app.shutdown(); }
});
