'use strict';
// Teknik App "use your own AI" mode, end to end in Chromium against mock providers:
// static host (no core) -> setup -> OpenAI-compatible chat (stream, reasoning, image, remember tool)
// -> reload keeps history -> Anthropic provider (thinking, tool_use) -> export/import.
// Then a core-mode regression against app/dev/mock-core.js.
// Skips if playwright-core or Chromium is missing.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');

const PW = process.env.PLAYWRIGHT_CORE || '/tmp/claude-1001/-srv/3a895e85-f957-5a6e-a91d-0afd13916c91/scratchpad/appvendor/node_modules/playwright-core';
const CHROME = process.env.CHROMIUM || '/usr/bin/chromium';
const SHOTS = process.env.SHOTS || '';
const have = fs.existsSync(PW) && fs.existsSync(CHROME);
const DEV = path.join(__dirname, '..', 'app', 'dev');
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFklEQVR4nGNgYGD4z8DAwMDAxMAAAAAqAAIp/l3+AAAAAElFTkSuQmCC', 'base64');

const procs = [];
function start(file, port) {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [path.join(DEV, file), String(port)], { stdio: ['ignore', 'pipe', 'pipe'] });
    procs.push(p);
    p.stdout.on('data', (d) => { if (String(d).includes('http://')) resolve(); });
    p.on('exit', (c) => reject(new Error(`${file} exited ${c}`)));
  });
}
const port = () => 20000 + Math.floor(Math.random() * 20000);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let browser; let P; let H; let C;
const errors = [];
const shot = async (page, name) => { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${name}.png`) }); };
const requests = async () => (await fetch(`http://127.0.0.1:${P}/_requests`)).json();

async function newPage(opts = {}) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: SHOTS ? 2 : 1, colorScheme: 'dark', acceptDownloads: true, ...opts });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('console', (m) => { if (m.type() === 'error' && !/status of (401|400)/.test(m.text())) errors.push(`console: ${m.text()}`); });
  return { ctx, page };
}

async function sendText(page, text) {
  await page.fill('#input', text);
  await page.click('#send-btn');
}
async function waitIdle(page) {
  // Wait for the reply to start (stop button) and then to finish.
  await page.waitForFunction(() => document.querySelector('#send-btn').classList.contains('stop'), null, { timeout: 3000 }).catch(() => {});
  await page.waitForFunction(() => !document.querySelector('#send-btn').classList.contains('stop'), null, { timeout: 15000 });
  await sleep(150);
}
const lastTurn = (page) => page.locator('#thread > *').last();

test('local mode end to end', { skip: !have && 'playwright-core or chromium missing' }, async (t) => {
  const { chromium } = require(PW);
  P = port(); H = port(); C = port();
  await start('mock-providers.js', P); await start('static-host.js', H); await start('mock-core.js', C);
  browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
  t.after(async () => { await browser.close(); procs.forEach((p) => p.kill()); });

  const { ctx, page } = await newPage();
  await page.goto(`http://127.0.0.1:${H}/`);

  await t.test('static host with no core opens the setup sheet', async () => {
    await page.waitForSelector('#setup-sheet .setup-sheet');
    assert.equal(await page.locator('#choice-signin').count(), 0, 'no core here, so no sign-in choice');
    assert.equal(await page.isVisible('#login'), false);
    // In a browser Teknik Core cannot run: that choice is last, says so, links the download and cannot be picked
    // (WP-U5); the provider choice is preselected instead.
    assert.equal(await page.getAttribute('#choice-here', 'aria-disabled'), 'true');
    assert.match(await page.textContent('#setup-sheet [aria-describedby="blurb-here"], #blurb-here'), /desktop app/);
    assert.match(await page.getAttribute('#here-download', 'href'), /^https:\/\/github\.com\/teknikii\/teknik-ai\/releases/);
    assert.equal(await page.getAttribute('#choice-provider', 'aria-checked'), 'true');
    const order = await page.locator('#setup-sheet [role="radio"]').evaluateAll((r) => r.map((x) => x.id));
    assert.equal(order[order.length - 1], 'choice-here', 'On this computer comes last in a browser');
    await shot(page, 'setup-desktop');
  });

  await t.test('add an OpenAI-compatible provider', async () => {
    await page.click('#choice-provider');
    await page.click('#setup-next');
    await page.selectOption('#setup-form select', 'custom');
    await page.fill('#setup-form input[placeholder^="https://example"]', `http://127.0.0.1:${P}/v1`);
    await page.fill('#setup-form input[placeholder="Name shown in the app"]', 'My llama');
    await page.click('#setup-form button:has-text("Load models")');
    await page.waitForSelector('.form-msg.ok');
    assert.match(await page.textContent('.form-msg'), /2 models found/);
    assert.equal(await page.inputValue('#setup-form input[list]'), 'mock-llama');
    await page.click('#setup-form button:has-text("Continue")');
    await page.click('#setup-next'); // Your folders
    await page.click('#setup-next'); // Shortcuts: Finish
    await page.waitForSelector('#setup-sheet', { state: 'detached' });
    await page.waitForSelector('#shell:not([hidden])');
    assert.ok(await page.evaluate(() => document.body.classList.contains('local-mode')));
    assert.equal(await page.isVisible('#place'), false, 'no Hands-on mode in local mode (RD1: the composer place chip)');
    await page.waitForFunction(() => document.querySelector('#status-pill').dataset.state === 'online');
    assert.match(await page.textContent('#status-pill'), /My llama/);
  });

  await t.test('stream a reply with reasoning and markdown', async () => {
    await sendText(page, 'Hello local');
    await waitIdle(page);
    const turn = lastTurn(page);
    assert.match(await turn.innerText(), /Local reply from mock-llama\. You said: Hello local/);
    assert.ok(await turn.locator('pre code').count() >= 1, 'code block rendered');
    const reqs = await requests();
    const chat = reqs.filter((r) => r.path === '/v1/chat/completions').at(-1);
    assert.equal(chat.body.model, 'mock-llama');
    assert.equal(chat.body.stream, true);
    assert.equal(chat.body.messages[0].role, 'system');
    assert.ok(chat.body.tools.some((x) => x.function.name === 'remember'));
    assert.match(await page.textContent('#topbar-title'), /Hello local/);
  });

  await t.test('attach an image', async () => {
    await page.setInputFiles('#file-input', { name: 'dot.png', mimeType: 'image/png', buffer: PNG });
    await page.waitForFunction(() => !document.querySelector('#send-btn').disabled);
    await sendText(page, 'what is this');
    await waitIdle(page);
    assert.match(await lastTurn(page).innerText(), /I see 1 image/);
    const chat = (await requests()).filter((r) => r.path === '/v1/chat/completions').at(-1);
    const last = chat.body.messages.at(-1);
    assert.ok(last.content.some((p) => p.type === 'image_url' && p.image_url.url.startsWith('data:image/png;base64,')));
    await shot(page, 'local-chat-desktop');
  });

  await t.test('remember tool runs in the browser and the model answers', async () => {
    await sendText(page, 'remember that I like teal');
    await waitIdle(page);
    const txt = await lastTurn(page).innerText();
    assert.match(txt, /Save to memory/);
    assert.match(txt, /Done\. Saved to memory: The user likes teal\./);
    const chat = (await requests()).filter((r) => r.path === '/v1/chat/completions').at(-1);
    assert.equal(chat.body.messages.at(-1).role, 'tool');
    assert.equal(chat.body.messages.at(-2).tool_calls[0].function.name, 'remember');
    // RD2: Settings is one page; Memory is a part of AI and models.
    await page.click('#open-settings');
    await page.click('#settings-nav .sn-item[data-group="ai"]');
    await page.waitForSelector('[data-section="memory"] .panel .row');
    assert.match(await page.textContent('#settings-panels'), /The user likes teal\./);
    assert.match(new URL(page.url()).pathname, /^\/settings\/ai$/);
    // the next chat gets it in the system prompt
    await page.click('#settings-nav .sn-back');
  });

  await t.test('reload keeps the history', async () => {
    const url = page.url();
    await page.reload();
    await page.waitForSelector('#shell:not([hidden])');
    await page.waitForSelector('.conv-item');
    assert.match(url, /\/c\/[0-9a-f-]{36}$/);
    const txt = await page.locator('#thread').innerText();
    assert.match(txt, /Hello local/); assert.match(txt, /I see 1 image/); assert.match(txt, /Save to memory/);
    assert.equal(await page.locator('#thread img').count() >= 1, true, 'image kept');
  });

  await t.test('a model without tool support still answers (tools dropped once)', async () => {
    await page.click('#new-chat');
    await page.selectOption('#model-select', { label: 'no-tools-model' });
    await sendText(page, 'hi without tools');
    await waitIdle(page);
    assert.match(await lastTurn(page).innerText(), /Local reply from no-tools-model/);
    const chats = (await requests()).filter((r) => r.path === '/v1/chat/completions').slice(-2);
    assert.ok(chats[0].body.tools); assert.equal(chats[1].body.tools, undefined);
  });

  await t.test('Anthropic provider: thinking, tool_use round trip, browser header', async () => {
    // RD2: Settings > AI and models lists the providers; adding one opens Computers and models.
    await page.click('#open-settings');
    await page.click('#settings-nav .sn-item[data-group="ai"]');
    await page.waitForSelector('[data-section="providers"]');
    assert.equal(await page.locator('[data-section="schedules"]').count(), 0, 'core-only parts hidden');
    await page.click('[data-section="providers"] [data-action="add-provider"]');
    await page.waitForSelector('.cm-page .provider-form');
    assert.equal(new URL(page.url()).pathname, '/models/provider/new');
    const pane = page.locator('.cm-detail');
    await pane.locator('.provider-form select').selectOption('anthropic');
    await pane.locator('input[placeholder^="https://example"]').fill(`http://127.0.0.1:${P}/anthropic/v1`);
    await pane.locator('input[type=password]').fill('sk-ant-test');
    await pane.locator('button:has-text("Load models")').click();
    await pane.locator('.form-msg.ok').waitFor();
    await shot(page, 'provider-settings-desktop');
    await pane.locator('button:has-text("Add provider")').click();
    await page.waitForSelector('.cm-row[data-kind="provider"] >> nth=1');
    await pane.locator('button:has-text("Use for new conversations")').click();
    await pane.locator('.badge:has-text("Default")').waitFor();
    await page.click('#new-chat');
    await page.waitForFunction(() => [...document.querySelectorAll('#model-select option')].some((o) => o.selected && o.textContent.startsWith('claude-mock')));
    await sendText(page, 'please remember my dog');
    await waitIdle(page);
    const txt = await lastTurn(page).innerText();
    assert.match(txt, /Save to memory/); assert.match(txt, /Saved it\. I will remember\./);
    const msgs = (await requests()).filter((r) => r.path === '/anthropic/v1/messages');
    const last = msgs.at(-1);
    assert.equal(last.headers['anthropic-dangerous-direct-browser-access'], 'true');
    assert.equal(last.headers['anthropic-version'], '2023-06-01');
    assert.match(last.body.system, /The user likes teal/);
    const roles = last.body.messages.map((m) => m.role);
    assert.deepEqual(roles, ['user', 'assistant', 'user']);
    assert.equal(last.body.messages[1].content.find((b) => b.type === 'tool_use').name, 'remember');
    assert.equal(last.body.messages[2].content[0].type, 'tool_result');
    assert.equal(last.body.tools[0].input_schema.type, 'object');
    // thinking shows as reasoning; image goes as a base64 block
    await page.setInputFiles('#file-input', { name: 'dot.png', mimeType: 'image/png', buffer: PNG });
    await page.waitForFunction(() => !document.querySelector('#send-btn').disabled);
    await sendText(page, 'look');
    await waitIdle(page);
    assert.match(await lastTurn(page).innerText(), /Claude mock here\. I see 1 image\./);
    assert.ok(await lastTurn(page).locator('text=Thought process').count() >= 1);
    const img = (await requests()).filter((r) => r.path === '/anthropic/v1/messages').at(-1).body.messages.at(-1).content.find((b) => b.type === 'image');
    assert.equal(img.source.type, 'base64'); assert.equal(img.source.media_type, 'image/png');
  });

  await t.test('search, rename, delete', async () => {
    // RD1: search moved from the sidebar field to Search everything (Ctrl+K); words inside a conversation still count.
    await page.keyboard.press('Control+k');
    await page.waitForSelector('#palette:not([hidden]) #palette-input');
    await page.fill('#palette-input', 'teal');
    await page.waitForSelector('#palette .po[data-kind="conv"]:has-text("Hello local")');
    assert.equal(await page.locator('#palette .po[data-kind="conv"]').count(), 1);
    await page.keyboard.press('Escape');
    await page.waitForSelector('#palette', { state: 'hidden' });
    await page.waitForFunction(() => document.querySelectorAll('.conv-item').length === 3);
    // rename the no-tools chat, then delete it
    const item = page.locator('.conv-item', { hasText: 'hi without tools' });
    await item.locator('.conv-menu-btn').click();
    await page.click('.menu button:has-text("Rename")');
    await page.fill('.conv-item input.rename', 'Renamed chat');
    await page.press('.conv-item input.rename', 'Enter');
    await page.waitForSelector('.conv-item:has-text("Renamed chat")');
    await page.reload(); await page.waitForSelector('.conv-item:has-text("Renamed chat")');
    page.once('dialog', (d) => d.accept());
    await page.locator('.conv-item', { hasText: 'Renamed chat' }).locator('.conv-menu-btn').click();
    await page.click('.menu button:has-text("Delete")');
    await page.waitForFunction(() => document.querySelectorAll('.conv-item').length === 2);
  });

  await t.test('Sync and backup: nothing preselected; file backup (plain and encrypted), wipe, restore', async () => {
    await page.click('#open-settings');
    await page.click('#settings-nav .sn-item[data-group="data"]');
    await page.waitForSelector('[data-choices="target"]');
    assert.equal(await page.$$eval('[data-choices="target"] input[type=radio]', (r) => r.length), 3, 'three equal choices');
    assert.equal(await page.$$eval('#settings-panels input[type=radio]:checked', (r) => r.length), 0, 'no target is preselected');
    await page.check('#target-file');
    await page.uncheck('#file-encrypt');
    const [dl] = await Promise.all([page.waitForEvent('download'), page.click('#file-download')]);
    const file = await dl.path();
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(data.format, 'teknik-local-export');
    const n = data.conversations.length;
    assert.equal(n, 2);
    assert.ok(data.memories.length >= 2);
    assert.ok(!JSON.stringify(data).includes('sk-ant-test'), 'keys are never exported');
    await page.check('#file-encrypt');
    await page.fill('#file-phrase', 'file passphrase 1'); await page.fill('#file-phrase2', 'file passphrase 1');
    const [dl2] = await Promise.all([page.waitForEvent('download'), page.click('#file-download')]);
    const encFile = await dl2.path();
    const encBytes = fs.readFileSync(encFile);
    assert.equal(encBytes.subarray(0, 4).toString(), 'TKP1');
    assert.ok(!encBytes.includes(data.conversations[0].title), 'the encrypted file holds no plain text');
    await page.click('#settings-nav .sn-back');
    await page.evaluate(async () => { const { store } = await import('/js/local/store.js'); await store.clearAll(); });
    await page.reload(); await page.waitForSelector('#shell:not([hidden])');
    await page.waitForSelector('.conv-empty');
    await page.click('#open-settings'); await page.click('#settings-nav .sn-item[data-group="data"]');
    await page.check('#target-file');
    // An encrypted file without its passphrase is refused; with it, it restores.
    await page.setInputFiles('#bk-file-input', encFile);
    await page.waitForSelector('#file-card .cl-err:not([hidden])');
    assert.match(await page.textContent('#file-card .cl-err'), /encrypted/);
    await page.fill('#file-restore-phrase', 'file passphrase 1');
    await page.setInputFiles('#bk-file-input', encFile);
    await page.waitForSelector('.toast:has-text("Restored")');
    await page.click('#settings-nav .sn-back');
    await page.waitForFunction((k) => document.querySelectorAll('.conv-item').length === k, n);
  });

  await t.test('phone layout', async () => {
    const { ctx: pctx, page: phone } = await newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    await phone.goto(`http://127.0.0.1:${H}/`);
    await phone.waitForSelector('#setup-sheet .setup-sheet');
    await shot(phone, 'setup-phone');
    assert.equal(await phone.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'no horizontal scroll');
    await phone.tap('#choice-provider'); await phone.tap('#setup-next');
    await phone.selectOption('#setup-form select', 'custom');
    await phone.fill('#setup-form input[placeholder^="https://example"]', `http://127.0.0.1:${P}/v1`);
    await phone.tap('#setup-form button:has-text("Continue")');
    await phone.tap('#setup-next'); await phone.tap('#setup-next');
    await phone.waitForSelector('#shell:not([hidden])');
    await phone.fill('#input', 'Hello from my phone');
    await phone.tap('#send-btn');
    await waitIdle(phone);
    assert.match(await lastTurn(phone).innerText(), /Hello from my phone/);
    assert.equal(await phone.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await shot(phone, 'local-chat-phone');
    await pctx.close();
  });

  await t.test('core mode is unchanged on a core host, and can switch to own AI', async () => {
    const { ctx: cctx, page: cp } = await newPage();
    await cp.goto(`http://127.0.0.1:${C}/`);
    await cp.waitForSelector('#login:not([hidden])');
    await shot(cp, 'core-login-desktop');
    await cp.fill('#login-password', 'teknik'); await cp.click('#login button[type=submit]');
    await cp.waitForSelector('#shell:not([hidden])');
    assert.equal(await cp.evaluate(() => document.body.classList.contains('local-mode')), false);
    assert.ok(await cp.isVisible('#place'), 'Hands-on mode is in the composer place chip (RD1)');
    await cp.fill('#input', 'Write some code please'); await cp.press('#input', 'Enter');
    await waitIdle(cp);
    assert.ok((await lastTurn(cp).innerText()).length > 20);
    await cp.click('#open-settings');
    // Core-only groups show (Tools and connections: tools, connections, schedules); AI and models has Providers too (v0.3).
    await cp.waitForSelector('#settings-nav .sn-item[data-group="tools"]');
    assert.ok(await cp.isVisible('#settings-nav .sn-item[data-group="ai"]'));
    await cp.click('#settings-nav .sn-item[data-group="account"]');
    await cp.click('#settings-panels button:has-text("Sign out")');
    await cp.waitForSelector('#login:not([hidden])');
    await cp.click('#use-local');
    await cp.waitForSelector('#setup-sheet .setup-sheet');
    assert.ok(await cp.isVisible('#choice-signin'), 'core host offers sign-in from the setup sheet');
    await shot(cp, 'mode-chooser-desktop');
    await cp.reload();
    await cp.waitForSelector('#setup-sheet .setup-sheet');
    await cp.click('#choice-signin'); await cp.click('#setup-next');
    await cp.waitForSelector('#login:not([hidden])');
    await cctx.close();
  });

  await ctx.close();
  assert.deepEqual(errors, []);
});
