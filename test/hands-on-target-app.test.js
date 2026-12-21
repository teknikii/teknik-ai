'use strict';
// Which computer Hands-on uses, in the app (docs/contracts.md section 31, WP-R1): the "Hands-on on [computer]" picker
// in the banner, the "on <name>" chip on tool cards and "Run on <name>?" on approvals, the default computer row in
// Settings, and the offline state with no fallback. Real Core on in-memory PGlite, two fake computers over the node
// WebSocket, the mock model, the real app in Chromium at a phone size. Skips if playwright-core or Chromium is missing.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
process.env.TEKNIK_DB = 'pglite'; process.env.TEKNIK_PGLITE_DIR = 'memory://'; process.env.NODE_ENV = 'test';
process.env.TEKNIK_FILES_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-files-target-app-'));
process.env.TEKNIK_SECRET_KEY = crypto.randomBytes(32).toString('base64');
process.env.TEKNIK_ENV_FILE = path.join(os.tmpdir(), `teknik-target-app-no-env-${process.pid}`);
delete process.env.TEKNIK_OWNER; delete process.env.TEKNIK_PUBLIC_URL;

const PW = process.env.PLAYWRIGHT_CORE || '/tmp/claude-1001/-srv/3a895e85-f957-5a6e-a91d-0afd13916c91/scratchpad/appvendor/node_modules/playwright-core';
const CHROME = process.env.CHROMIUM || '/usr/bin/chromium';
const have = fs.existsSync(PW) && fs.existsSync(CHROME);

test('Hands-on picks the computer in the app: picker, chips, approvals, default, offline', { skip: !have && 'playwright-core or chromium missing', timeout: 180000 }, async () => {
  const WebSocket = require('ws');
  const db = require('../core/db');
  const auth = require('../core/auth');
  const nodes = require('../core/nodes');
  const mockModel = require('./cli-mock-model');
  const { createServer } = require('../core/server');
  const { chromium } = require(PW);

  await db.migrate();
  await auth.setPassword('owner', 'target app pass 123');
  const key = await auth.createApiKey('owner', 'target app test');
  // Permission modes: new chats default to Auto; these checks are about approvals as Ask mode (today's behaviour) makes them.
  await require('../core/settings').patch((await db.query("SELECT id FROM users WHERE name = 'owner'")).rows[0].id, { permissions: { default_mode: 'ask' } });
  const mock = await mockModel.start(0);
  const core = createServer();
  await new Promise((r) => core.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${core.address().port}`;
  const api = async (method, p, body) => {
    const r = await fetch(base + p, { method, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, json: await r.json().catch(() => null) };
  };
  assert.equal((await api('POST', '/api/providers', { name: 'Mock', kind: 'openai', base_url: `${mock.base}/v1`, default_model: 'mock-coder', models: ['mock-coder'] })).status, 201);
  const pcs = {};
  const startPc = (name) => new Promise(async (resolve) => {
    const ws = new WebSocket(`${base.replace('http', 'ws')}/node/connect`, { headers: { authorization: `Bearer ${await auth.createNodeToken(name)}` } });
    const pc = { ws, frames: [] }; pcs[name] = pc;
    ws.on('open', () => { ws.send(JSON.stringify({ t: 'hello', name, version: '9.9.9', models: [], capabilities: { tools: ['pc_shell', 'pc_read_file', 'pc_write_file', 'pc_list_dir'], workspace: `/home/me/${name}-work`, sandbox: 'bwrap' } })); setTimeout(() => resolve(pc), 150); });
    ws.on('message', (raw) => { const m = JSON.parse(raw); if (m.t !== 'tool') return; pc.frames.push(m); ws.send(JSON.stringify({ t: 'tool_result', id: m.id, ok: true, result: `ran on ${name}` })); });
    ws.on('error', () => {});
  });
  await startPc('laptop'); await startPc('vps');

  const browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
  const errors = [];
  const shots = process.env.SHOTS;
  try {
    const page = await (await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })).newPage();
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(base + '/');
    await page.fill('#login-password', 'target app pass 123');
    await page.click('#login-form button[type=submit]');
    await page.waitForSelector('#shell:not([hidden])');
    await page.click('#place-chip'); await page.click('#place-menu [data-mode="cowork"]'); // RD1: Hands-on mode is in the composer's place chip
    await page.waitForSelector('#cowork-banner:not([hidden])');

    // Two computers online, nothing chosen: the banner asks to pick one.
    await page.waitForFunction(() => document.querySelector('#cowork-banner').dataset.target === 'ambiguous');
    const banner = page.locator('#cowork-banner');
    assert.match(await banner.innerText(), /Hands-on on[\s\S]*Pick which computer Hands-on uses in this chat/);
    const options = await page.locator('#cowork-computer option').allInnerTexts();
    assert.deepEqual(options, ['Pick a computer', 'laptop', 'vps']);
    if (shots) { await page.waitForTimeout(2800); await page.screenshot({ path: path.join(shots, 'hands-on-pick.png') }); }

    // Pick vps for this new chat, send, approve: the card says "on vps" and the approval "Run on vps?".
    await page.selectOption('#cowork-computer', 'vps');
    await page.waitForFunction(() => /works in/.test(document.querySelector('#cowork-text').textContent));
    assert.match(await banner.innerText(), /works in\s*\/home\/me\/vps-work/);
    await page.fill('#input', 'please run hostname');
    await page.click('#send-btn');
    await page.waitForSelector('.tool-approve');
    assert.match(await page.locator('.tool-approve p').innerText(), /Run on vps\?$/);
    assert.equal(await page.locator('.tool .tool-computer').first().innerText(), 'on vps');
    if (shots) await page.screenshot({ path: path.join(shots, 'hands-on-approve-vps.png') });
    await page.locator('.tool-approve .btn-primary').click();
    await page.waitForSelector('.tool[data-state="ok"]');
    assert.equal(pcs.vps.frames.length, 1); assert.equal(pcs.laptop.frames.length, 0);
    const convs = (await api('GET', '/api/conversations')).json.data;
    assert.equal(convs[0].meta.computer, 'vps', 'the first send created the chat on vps');

    // The stored chat shows the chip after a reload.
    await page.reload(); await page.waitForSelector('#shell:not([hidden])');
    await page.waitForSelector('.tool .tool-computer');
    assert.equal(await page.locator('.tool .tool-computer').first().innerText(), 'on vps');
    assert.equal(await page.locator('#cowork-computer').inputValue(), 'vps');

    // Move this chat to the laptop from the banner: PATCH meta.computer.
    await page.selectOption('#cowork-computer', 'laptop');
    for (let i = 0; i < 50 && (await api('GET', `/api/conversations/${convs[0].id}`)).json.meta.computer !== 'laptop'; i++) await new Promise((r) => setTimeout(r, 50));
    assert.equal((await api('GET', `/api/conversations/${convs[0].id}`)).json.meta.computer, 'laptop');

    // Settings > Computers (RD2; was Permissions): the default computer row.
    await page.evaluate(() => document.querySelector('[data-open-settings], #settings-btn, .settings-btn, button[aria-label="Settings"]').click());
    if (await page.locator('.sp-pick').isVisible()) await page.selectOption('.sp-pick', 'computers'); else await page.locator('#settings-nav .sn-item[data-group="computers"]').click();
    await page.waitForSelector('#set-default-computer');
    assert.deepEqual(await page.locator('#set-default-computer option').allInnerTexts(), ['None: ask in each chat', 'laptop', 'vps']);
    await page.selectOption('#set-default-computer', 'laptop');
    for (let i = 0; i < 50 && (await api('GET', '/api/settings')).json.default_computer !== 'laptop'; i++) await new Promise((r) => setTimeout(r, 50));
    assert.equal((await api('GET', '/api/settings')).json.default_computer, 'laptop');
    if (shots) await page.screenshot({ path: path.join(shots, 'hands-on-default-setting.png') });
    await page.keyboard.press('Escape');

    // A new Hands-on chat uses the default; when the default goes offline the banner says so and nothing else is used.
    await pcs.laptop.ws.close();
    for (let i = 0; i < 50 && nodes.list().some((n) => n.name === 'laptop'); i++) await new Promise((r) => setTimeout(r, 20));
    await page.goto(base + '/'); await page.waitForSelector('#shell:not([hidden])');
    await page.click('#place-chip'); await page.click('#place-menu [data-mode="cowork"]'); // RD1: Hands-on mode is in the composer's place chip
    await page.waitForFunction(() => document.querySelector('#cowork-banner').dataset.target === 'offline');
    assert.match(await banner.innerText(), /laptop is offline right now\. Hands-on does not use another computer instead\./);
    assert.deepEqual(await page.locator('#cowork-computer option').allInnerTexts(), ['Default (laptop)', 'laptop (offline)', 'vps']);
    assert.ok(await banner.evaluate((b) => b.classList.contains('offline')));
    if (shots) { await page.waitForTimeout(2800); await page.screenshot({ path: path.join(shots, 'hands-on-default-offline.png') }); }
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    mock.server.close(); nodes.closeAll(); core.closeAllConnections?.(); core.close();
    await auth.stopRevokeListener().catch(() => {}); await db.pool.end();
  }
});
