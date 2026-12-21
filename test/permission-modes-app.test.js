'use strict';
// The permission-mode picker in the app's composer (docs/plans/permission-modes.md, app/js/permission-picker.js):
// the menu (name and a one-line description per mode), choosing, Shift+Tab cycling, the Bypass warning and badge, the
// Plan bar (approve the plan, then work in Auto), and the mode remembered per project and per chat. Real Core on
// in-memory PGlite, one fake computer over the node WebSocket, the mock model, the real app in Chromium.
// Screenshots go to $PERM_SHOTS when it is set. Skips if playwright-core or Chromium is missing.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
process.env.TEKNIK_DB = 'pglite'; process.env.TEKNIK_PGLITE_DIR = 'memory://'; process.env.NODE_ENV = 'test';
process.env.TEKNIK_FILES_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-files-perm-app-'));
process.env.TEKNIK_SECRET_KEY = crypto.randomBytes(32).toString('base64');
process.env.TEKNIK_ENV_FILE = path.join(os.tmpdir(), `teknik-perm-app-no-env-${process.pid}`);
delete process.env.TEKNIK_OWNER; delete process.env.TEKNIK_PUBLIC_URL;

const PW = process.env.PLAYWRIGHT_CORE || '/home/ubuntu/.cache/teknik-testvendor/node_modules/playwright-core';
const CHROME = process.env.CHROMIUM || '/usr/bin/chromium';
const have = fs.existsSync(PW) && fs.existsSync(CHROME);

test('the permission picker in the app composer: menu, Shift+Tab, Bypass, Plan, per project', { skip: !have && 'playwright-core or chromium missing', timeout: 240000 }, async () => {
  const WebSocket = require('ws');
  const db = require('../core/db');
  const auth = require('../core/auth');
  const nodes = require('../core/nodes');
  const mockModel = require('./cli-mock-model');
  const { createServer } = require('../core/server');
  const { chromium } = require(PW);

  await db.migrate();
  await auth.setPassword('owner', 'perm app pass 123');
  const key = await auth.createApiKey('owner', 'perm app test');
  const mock = await mockModel.start(0);
  const core = createServer();
  await new Promise((r) => core.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${core.address().port}`;
  const api = async (method, p, body) => {
    const r = await fetch(base + p, { method, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, json: await r.json().catch(() => null) };
  };
  const until = async (fn, what) => { for (let i = 0; i < 100; i++) { if (await fn()) return; await new Promise((r) => setTimeout(r, 50)); } assert.fail(`timed out: ${what}`); };
  assert.equal((await api('POST', '/api/providers', { name: 'Mock', kind: 'openai', base_url: `${mock.base}/v1`, default_model: 'mock-coder', models: ['mock-coder'] })).status, 201);
  const frames = [];
  const ws = new WebSocket(`${base.replace('http', 'ws')}/node/connect`, { headers: { authorization: `Bearer ${await auth.createNodeToken('laptop')}` } });
  await new Promise((resolve) => {
    ws.on('open', () => { ws.send(JSON.stringify({ t: 'hello', name: 'laptop', version: '9.9.9', models: [], capabilities: { tools: ['pc_shell', 'pc_read_file', 'pc_write_file', 'pc_list_dir'], workspace: '/home/me/work', sandbox: 'bwrap' } })); setTimeout(resolve, 150); });
    ws.on('message', (raw) => { const m = JSON.parse(raw); if (m.t !== 'tool') return; frames.push(m); ws.send(JSON.stringify({ t: 'tool_result', id: m.id, ok: true, result: 'ran on laptop' })); });
    ws.on('error', () => {});
  });

  const browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
  const errors = [];
  const shots = process.env.PERM_SHOTS;
  const shot = async (page, name) => { if (shots) await page.screenshot({ path: path.join(shots, `perm-${name}.png`) }); };
  try {
    const page = await (await browser.newContext({ viewport: { width: 1280, height: 820 } })).newPage();
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(base + '/');
    await page.fill('#login-password', 'perm app pass 123');
    await page.click('#login-form button[type=submit]');
    await page.waitForSelector('#shell:not([hidden])');
    const chip = page.locator('[data-testid="permission-chip"]');
    await chip.waitFor();
    await page.waitForFunction(() => document.querySelector('[data-testid="permission-chip"]').dataset.mode === 'auto');
    assert.equal((await chip.innerText()).trim(), 'Auto', 'new chats start in Auto');
    assert.match(await page.locator('#composer-hint').innerText(), /^Auto: /);

    // The menu: five modes, each with a name and a one-line description; the current one is checked.
    await chip.click();
    const items = page.locator('.pm-menu .pm-item');
    assert.equal(await items.count(), 5);
    assert.deepEqual(await page.locator('.pm-menu .pm-item b').allInnerTexts(), ['Ask', 'Accept edits', 'Auto', 'Plan', 'Bypass']);
    for (const d of await page.locator('.pm-menu .pm-item .d').allInnerTexts()) { assert.ok(d.length > 10); assert.doesNotMatch(d, /\u2014/); }
    assert.equal(await page.locator('.pm-menu .pm-item[aria-checked="true"]').getAttribute('data-mode'), 'auto');
    await shot(page, 'app-menu');
    await page.click('.pm-menu .pm-item[data-mode="edits"]');
    assert.equal((await chip.innerText()).trim(), 'Accept edits');

    // Hands-on, a new chat in Accept edits: an edit runs, a command asks.
    await page.click('#place-chip'); await page.click('#place-menu [data-mode="cowork"]');
    await page.fill('#input', 'please write notes.txt');
    await page.click('#send-btn');
    await page.waitForSelector('.tool[data-state="ok"]');
    assert.equal(await page.locator('.tool-approve').count(), 0, 'an edit in the project runs without asking in Accept edits');
    const conv = (await api('GET', '/api/conversations')).json.data[0];
    assert.equal(conv.meta.permission_mode, 'edits', 'the new chat keeps the mode picked before it existed');
    await page.waitForFunction(() => !document.querySelector('.send-btn.stop'));
    await page.fill('#input', 'please run hostname');
    await page.click('#send-btn');
    await page.waitForSelector('.tool-approve');
    await page.locator('.tool-approve .btn-primary').click();
    await page.waitForFunction(() => !document.querySelector('.send-btn.stop'));

    // Shift+Tab cycles: Accept edits -> Auto -> Plan -> Ask (Bypass is left out until its warning was accepted).
    await page.focus('#input');
    const modeOf = async () => (await api('GET', `/api/conversations/${conv.id}`)).json.permission.mode;
    for (const want of ['auto', 'plan', 'ask', 'edits']) {
      await page.keyboard.press('Shift+Tab');
      await page.waitForFunction((m) => document.querySelector('[data-testid="permission-chip"]').dataset.mode === m, want);
      await until(async () => (await modeOf()) === want, `mode ${want} saved`);
    }
    assert.equal(await page.evaluate(() => document.activeElement.id), 'input', 'Shift+Tab stays in the message box');

    // Bypass: a warning first. Cancel keeps the mode; Turn on Bypass shows the badge and the warning hint.
    await chip.click(); await page.click('.pm-menu .pm-item[data-mode="bypass"]');
    const warn = page.locator('[data-testid="bypass-warning"]');
    await warn.waitFor();
    assert.match(await warn.innerText(), /Turn on Bypass\?[\s\S]*still asks before it types a password or card number or pays/);
    await shot(page, 'app-bypass-warning');
    await page.click('.pm-warn-cancel');
    assert.equal(await warn.count(), 0);
    assert.equal(await modeOf(), 'edits', 'Cancel kept the mode');
    await chip.click(); await page.click('.pm-menu .pm-item[data-mode="bypass"]');
    await page.click('.pm-warn-on');
    await page.waitForFunction(() => document.querySelector('[data-testid="permission-chip"]').classList.contains('bypass'));
    assert.equal((await chip.innerText()).trim(), 'Bypass on');
    assert.match(await page.locator('#composer-hint').innerText(), /^Bypass is on/);
    assert.ok(await page.locator('#composer-hint').evaluate((n) => n.classList.contains('bypass')));
    await until(async () => (await modeOf()) === 'bypass', 'bypass saved');
    assert.equal((await api('GET', '/api/settings')).json.permissions.bypass_ok, true, 'the warning was accepted once');
    await shot(page, 'app-bypass-badge');
    // Now Shift+Tab goes from Plan into Bypass without a second warning.
    await chip.click(); await page.click('.pm-menu .pm-item[data-mode="plan"]');
    await page.focus('#input'); await page.keyboard.press('Shift+Tab');
    await page.waitForFunction(() => document.querySelector('[data-testid="permission-chip"]').dataset.mode === 'bypass');
    assert.equal(await warn.count(), 0);

    // Plan: a change is refused, then the Plan bar approves the plan and the chat works in Auto.
    await chip.click(); await page.click('.pm-menu .pm-item[data-mode="plan"]');
    await page.fill('#input', 'please write plan.txt');
    await page.click('#send-btn');
    await page.waitForFunction(() => !document.querySelector('.send-btn.stop'));
    await page.waitForSelector('[data-testid="approve-plan"]');
    assert.ok(await page.locator('.pm-plan').isVisible());
    const before = frames.length;
    assert.ok(!frames.some((f) => f.args && f.args.path === 'plan.txt'), 'nothing was written in Plan');
    await shot(page, 'app-plan-bar');
    await page.click('[data-testid="approve-plan"]');
    await page.waitForFunction(() => document.querySelector('[data-testid="permission-chip"]').dataset.mode === 'auto');
    await until(async () => (await modeOf()) === 'auto', 'auto after the plan');
    await page.waitForFunction(() => [...document.querySelectorAll('.msg-user')].some((m) => /Go ahead with the plan/.test(m.textContent)));
    await page.waitForFunction(() => !document.querySelector('.send-btn.stop'));
    assert.ok(frames.length >= before);
    assert.ok(!(await page.locator('.pm-plan').isVisible()), 'the Plan bar is gone');

    // Per project: two chats in one project share its mode; a chat outside keeps its own. Remembered after a reload.
    const proj = (await api('POST', '/api/projects', { name: 'Garden app' })).json;
    const a = (await api('POST', '/api/conversations', { project_id: proj.id, title: 'A', mode: 'cowork' })).json;
    const b = (await api('POST', '/api/conversations', { project_id: proj.id, title: 'B', mode: 'cowork' })).json;
    await page.goto(`${base}/c/${a.id}`); await page.waitForSelector('#shell:not([hidden])');
    await page.waitForFunction(() => document.querySelector('[data-testid="permission-chip"]').dataset.mode === 'auto');
    await chip.click(); await page.click('.pm-menu .pm-item[data-mode="plan"]');
    await until(async () => (await api('GET', `/api/projects/${proj.id}`)).json.permission_mode === 'plan', 'project mode saved');
    await page.goto(`${base}/c/${b.id}`); await page.waitForSelector('#shell:not([hidden])');
    await page.waitForFunction(() => document.querySelector('[data-testid="permission-chip"]').dataset.mode === 'plan');
    await shot(page, 'app-project-plan');
    await page.goto(`${base}/c/${conv.id}`); await page.waitForSelector('#shell:not([hidden])');
    await page.waitForFunction(() => document.querySelector('[data-testid="permission-chip"]').dataset.mode === 'auto');

    // Settings > Permissions: the default for new chats.
    assert.equal((await api('PATCH', '/api/settings', { permissions: { default_mode: 'ask' } })).status, 200);
    await page.goto(base + '/'); await page.waitForSelector('#shell:not([hidden])');
    await page.waitForFunction(() => document.querySelector('[data-testid="permission-chip"]').dataset.mode === 'ask');
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    ws.close(); mock.server.close(); nodes.closeAll(); core.closeAllConnections?.(); core.close();
    await auth.stopRevokeListener().catch(() => {}); await db.pool.end();
  }
});
