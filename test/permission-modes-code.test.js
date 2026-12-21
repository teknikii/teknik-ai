'use strict';
// The permission-mode picker in the Code view's AI dock (docs/plans/permission-modes.md): the same chip and menu as
// the app's composer, Shift+Tab cycling, the Bypass warning and badge, OpenCode's questions answered by the mode
// (Bypass allows the command without a card), Plan on OpenCode's plan agent with the Plan bar, and the mode
// remembered per project folder. Fake `opencode serve` (test/fixtures/fake-opencode-agent.js) replaying real
// OpenCode 2.6.4 events. Screenshots go to $PERM_SHOTS when it is set.
// Needs desktop/node_modules (esbuild); skips if it, playwright-core or Chromium is missing.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const fs = require('fs');
const os = require('os');
const http = require('http');
const { spawn, execFileSync } = require('child_process');

const PW = process.env.PLAYWRIGHT_CORE || '/home/ubuntu/.cache/teknik-testvendor/node_modules/playwright-core';
const CHROME = process.env.CHROMIUM || '/usr/bin/chromium';
const SHOTS = process.env.PERM_SHOTS || '';
const ED = path.join(__dirname, '..', 'desktop');
const skip = !fs.existsSync(PW) || !fs.existsSync(CHROME) || !fs.existsSync(path.join(ED, 'node_modules', 'esbuild'));

let browser, page, web, fake, out;
const errors = [];
const listen = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));
const shot = async (name) => { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `perm-${name}.png`) }); };
const panel = '#ai .agent-panel';
const chipSel = `${panel} [data-testid="permission-chip"]`;
const modeIs = (m) => page.waitForFunction(([sel, m]) => document.querySelector(sel).dataset.mode === m, [chipSel, m]);
// A reload can race a navigation the app starts itself; retry once.
const reload = async () => { try { await page.reload(); } catch { await page.waitForTimeout(300); await page.reload(); } };
const pick = async (m) => { await page.click(chipSel); await page.click(`${panel} .pm-menu .pm-item[data-mode="${m}"]`); };
const stored = () => page.evaluate(() => localStorage.getItem('teknik.code.agent.perm:/demo'));

test.before(async () => {
  if (skip) return;
  out = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-perm-code-'));
  execFileSync(process.execPath, [path.join(ED, 'scripts', 'build-code.mjs'), out], { cwd: ED });
  fake = await require('./fixtures/fake-opencode-agent').start();
  const probe = http.createServer(); const port = await listen(probe); await new Promise((r) => probe.close(r));
  web = spawn(process.execPath, [path.join(ED, 'scripts', 'serve-code.mjs'), String(port), out], { stdio: 'pipe' });
  await new Promise((r) => web.stdout.once('data', r));
  const { chromium } = require(PW);
  browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: 'dark' });
  page = await ctx.newPage();
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(e.message));
  await page.addInitScript((url) => {
    if (!localStorage.getItem('teknik.code.settings')) localStorage.setItem('teknik.code.settings', JSON.stringify({ ai: { mode: 'own', preset: 'openai', kind: 'openai', baseUrl: 'https://api.example.com/v1', apiKey: 'sk-own-test', model: 'gpt-test' } }));
    if (!localStorage.getItem('teknik.code.agentMock')) localStorage.setItem('teknik.code.agentMock', JSON.stringify({ url, installed: true }));
  }, fake.url);
  await page.goto(`http://127.0.0.1:${port}`);
  await page.click('#welcome-open');
  await page.waitForSelector('.tree-row[data-path="/demo/src"]');
}, { timeout: 90000 });
test.after(async () => {
  if (browser) await browser.close();
  if (web) web.kill();
  if (fake) { for (const c of fake.clients) c.destroy(); fake.server.closeAllConnections(); fake.server.close(); }
  if (out) fs.rmSync(out, { recursive: true, force: true });
});

test('the AI dock has the picker: Auto by default, five modes with a line each, Shift+Tab cycles', { skip, timeout: 60000 }, async () => {
  await page.waitForSelector(chipSel);
  await modeIs('auto');
  assert.strictEqual((await page.locator(chipSel).innerText()).trim(), 'Auto');
  await page.click(chipSel);
  assert.deepStrictEqual(await page.locator(`${panel} .pm-menu .pm-item b`).allInnerTexts(), ['Ask', 'Accept edits', 'Auto', 'Plan', 'Bypass']);
  assert.strictEqual(await page.locator(`${panel} .pm-menu .pm-item .d`).count(), 5);
  await shot('code-menu');
  await page.keyboard.press('Escape');
  await page.focus(`${panel} .ai-input`);
  for (const want of ['plan', 'ask', 'edits', 'auto']) {
    await page.keyboard.press('Shift+Tab');
    await modeIs(want);
    assert.strictEqual(await stored(), want, 'saved for this project folder');
  }
  assert.ok(await page.evaluate((sel) => document.activeElement === document.querySelector(sel), `${panel} .ai-input`), 'Shift+Tab stays in the message box');
});

test('Bypass: warning first, then a badge; OpenCode\'s command question is answered without a card', { skip, timeout: 60000 }, async () => {
  await pick('bypass');
  await page.waitForSelector('[data-testid="bypass-warning"]');
  await shot('code-bypass-warning');
  await page.click('.pm-warn-cancel');
  await modeIs('auto');
  await pick('bypass');
  await page.click('.pm-warn-on');
  await modeIs('bypass');
  assert.ok(await page.locator(chipSel).evaluate((n) => n.classList.contains('bypass')));
  assert.strictEqual((await page.locator(chipSel).innerText()).trim(), 'Bypass on');
  assert.strictEqual(await stored(), 'bypass');
  await page.fill(`${panel} .ai-input`, 'create hello.js with console.log(1) and run node hello.js');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => [...document.querySelectorAll('#ai .ai-msg.assistant')].some((n) => /Created hello\.js and ran node hello\.js\./.test(n.textContent)));
  assert.deepStrictEqual(fake.seen.replies.map((r) => r.decision), ['once'], 'Bypass answered OpenCode itself');
  assert.strictEqual(await page.locator(`${panel} .ap-card[data-state="waiting"]`).count(), 0, 'no approval card waited');
  const note = page.locator(`${panel} .agent-card.permission.auto`);
  assert.match(await note.innerText(), /Allowed by Bypass/);
  await shot('code-bypass-badge');
  // The recorded follow-up (an edit), still in Bypass, so the Plan turn below is one of the fake's plain turns.
  await page.waitForSelector(`${panel} button[aria-label="Send"]`);
  await page.fill(`${panel} .ai-input`, 'change 1 to 2 in hello.js');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => [...document.querySelectorAll('#ai .ai-msg.assistant')].some((n) => /Changed 1 to 2 in hello\.js\./.test(n.textContent)));
  await page.waitForSelector(`${panel} button[aria-label="Send"]`);
});

test('Plan: OpenCode\'s plan agent, then the Plan bar approves and the agent builds in Auto', { skip, timeout: 60000 }, async () => {
  await pick('plan');
  await page.waitForSelector(`${panel} .ai-row`);
  await page.fill(`${panel} .ai-input`, 'how would you change hello.js');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => [...document.querySelectorAll('#ai .ai-msg.assistant')].some((n) => /It prints a number/.test(n.textContent)));
  assert.deepStrictEqual(fake.seen.agents, ['build', 'plan']);
  const bar = page.locator(`${panel} [data-testid="approve-plan"]`);
  await bar.waitFor({ state: 'visible' });
  await shot('code-plan-bar');
  await bar.click();
  await modeIs('auto');
  await page.waitForFunction(() => [...document.querySelectorAll('#ai .ai-msg.user')].some((n) => /Go ahead with the plan\./.test(n.textContent)));
  assert.deepStrictEqual(fake.seen.agents, ['build', 'plan', 'build']);
  assert.strictEqual(fake.seen.prompts[fake.seen.prompts.length - 1], 'Go ahead with the plan.');
  assert.strictEqual(await stored(), 'auto');
  await page.waitForSelector(`${panel} button[aria-label="Send"]`);
});

test('each project folder remembers its mode; folders that never chose one use the default', { skip, timeout: 60000 }, async () => {
  await pick('edits');
  await page.evaluate(() => localStorage.setItem('teknik.code.agent.perm.default', 'ask'));
  await reload();
  await page.click('#welcome-open').catch(() => {});
  await page.waitForSelector(chipSel);
  await page.evaluate(() => document.querySelector('#ai .ai-input').focus());
  await modeIs('edits');
  await page.evaluate(() => localStorage.removeItem('teknik.code.agent.perm:/demo'));
  await reload();
  await page.click('#welcome-open').catch(() => {});
  await page.waitForSelector(chipSel);
  await page.evaluate(() => document.querySelector('#ai .ai-input').focus());
  await modeIs('ask');
  assert.deepStrictEqual(errors.filter((e) => !/favicon|ERR_CONNECTION|Failed to load resource/.test(e)), []);
});
