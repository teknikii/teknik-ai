'use strict';
// Live sessions in the app at a phone size (390x844), in Chromium against a real Core (PGlite in memory). A stand-in
// terminal shares a session with an API key (POST /api/live, /host stream, events); the owner opens it from the
// sidebar's Live list, sees the transcript, approves a permission request inline, sends a message, interrupts and
// stops sharing. A view-only session has no composer. (docs/contracts.md section 35, WP-R5a)
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
process.env.TEKNIK_DB = 'pglite'; process.env.TEKNIK_PGLITE_DIR = 'memory://'; process.env.NODE_ENV = 'test';
process.env.TEKNIK_FILES_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-files-liveapp-'));
process.env.TEKNIK_SECRET_KEY = crypto.randomBytes(32).toString('base64');
process.env.TEKNIK_ENV_FILE = path.join(os.tmpdir(), `teknik-liveapp-no-env-${process.pid}`); // never read this machine's .env
delete process.env.TEKNIK_PUBLIC_URL;

const PW_CORE = process.env.PLAYWRIGHT_CORE || '/tmp/claude-1001/-srv/3a895e85-f957-5a6e-a91d-0afd13916c91/scratchpad/appvendor/node_modules/playwright-core';
const CHROMIUM = process.env.CHROMIUM || '/usr/bin/chromium';
const skip = !fs.existsSync(PW_CORE) || !fs.existsSync(CHROMIUM) ? 'playwright-core or chromium missing' : false;
const SHOTS = process.env.SHOTS || '';
const PASSWORD = 'live app test password';

// The terminal's side: reads commands from /host.
function hostStream(base, id, key) {
  const ac = new AbortController(); const cmds = [];
  fetch(`${base}/api/live/${id}/host`, { signal: ac.signal, headers: { authorization: `Bearer ${key}` } }).then(async (r) => {
    const reader = r.body.getReader(); const dec = new TextDecoder(); let buf = '';
    for (;;) {
      const { value, done } = await reader.read(); if (done) return;
      buf += dec.decode(value, { stream: true });
      let i; while ((i = buf.indexOf('\n\n')) >= 0) {
        const blk = buf.slice(0, i); buf = buf.slice(i + 2);
        const d = blk.split('\n').find((l) => l.startsWith('data: '));
        if (d && /event: command/.test(blk)) cmds.push(JSON.parse(d.slice(6)));
      }
    }
  }).catch(() => {});
  return {
    cmds, close: () => ac.abort(),
    async next(type, ms = 8000) {
      const t0 = Date.now();
      for (;;) {
        const i = cmds.findIndex((c) => c.type === type);
        if (i >= 0) return cmds.splice(i, 1)[0];
        if (Date.now() - t0 > ms) throw new Error(`no ${type} command; have ${JSON.stringify(cmds)}`);
        await new Promise((r) => setTimeout(r, 30));
      }
    },
  };
}

test('watch and steer a shared terminal session from the phone', { skip, timeout: 120000 }, async () => {
  const db = require('../core/db');
  const auth = require('../core/auth');
  const live = require('../core/live');
  const { createServer } = require('../core/server');
  await db.migrate();
  await auth.setPassword('owner', PASSWORD);
  const key = await auth.createApiKey('owner', 'laptop terminal', ['conversations']);
  const core = createServer();
  await new Promise((r) => core.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${core.address().port}`;
  const call = async (method, p, body) => {
    const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, json: await r.json().catch(() => null) };
  };
  const events = (id, list) => call('POST', `/api/live/${id}/events`, { events: list });

  const { chromium } = require(PW_CORE);
  const browser = await chromium.launch({ executablePath: CHROMIUM, args: ['--no-sandbox'] });
  const errors = [];
  const shot = async (p, name) => { if (SHOTS) { fs.mkdirSync(SHOTS, { recursive: true }); await p.screenshot({ path: path.join(SHOTS, `${name}.png`) }); } };
  try {
    const c = await call('POST', '/api/live', { kind: 'code', mode: 'full', title: 'Fix the flaky test', folder: '/home/me/src/shop', host: 'laptop', agent: { name: 'opencode', version: '2.6.4' } });
    assert.equal(c.status, 201, JSON.stringify(c.json));
    const id = c.json.id;
    const host = hostStream(base, id, key);
    assert.equal((await events(id, [
      { type: 'hello', agent: 'opencode', version: '2.6.4', folder: '/home/me/src/shop', host: 'laptop', model: 'teknik/coder' },
      { type: 'user_message', text: 'run the tests and fix what fails', from: 'terminal' },
      { type: 'status', state: 'busy' },
      { type: 'text', part_id: 'a:0', delta: 'Running the test suite first.' }, { type: 'text_end', part_id: 'a:0' },
      { type: 'tool', call_id: 'c1', name: 'bash', input_preview: '{"command":"npm test"}', status: 'running' },
      { type: 'tool', call_id: 'c1', name: 'bash', input_preview: '', status: 'error', output_preview: '1 failing: cart total rounds wrong' },
      { type: 'permission', request_id: 'per_1', action: 'edit', resources: ['src/cart.js'], metadata_preview: '{"diff":"- Math.floor\\n+ Math.round"}' },
    ])).status, 200);

    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: SHOTS ? 3 : 1 });
    const page = await ctx.newPage();
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => { if (m.type() === 'error' && !/status of 40[134]/.test(m.text())) errors.push(m.text()); });
    page.on('dialog', (d) => d.accept());
    await page.goto(base + '/');
    await page.waitForSelector('#login:not([hidden])');
    await page.fill('#login-password', PASSWORD);
    await page.click('#login-form button[type=submit]');
    await page.waitForSelector('#shell:not([hidden])');

    // The sidebar lists the shared session, with the waiting approval counted.
    await page.click('#open-drawer');
    await page.waitForSelector('#live-nav:not([hidden]) .live-nav-link');
    const navText = await page.locator('#live-nav').innerText();
    assert.match(navText, /Live/i); assert.match(navText, /Fix the flaky test/); assert.match(navText, /shop on laptop/);
    assert.equal((await page.locator('.live-badge').innerText()).trim(), '1');
    await shot(page, 'live-sidebar');
    await page.click('.live-nav-link');
    await page.waitForSelector('.live-page .live-perm');
    assert.equal(new URL(page.url()).pathname, `/live/${id}`);

    // The page: header, transcript, tool card, the permission request; the chat composer is hidden.
    const headText = await page.locator('.live-head').innerText();
    assert.match(headText, /Working/); assert.match(headText, /\/home\/me\/src\/shop/); assert.match(headText, /laptop/);
    assert.match(await page.locator('.live-log .msg-user').innerText(), /run the tests and fix what fails/);
    assert.match(await page.locator('.live-log .md').first().innerText(), /Running the test suite first/);
    assert.equal(await page.locator('.live-log .tool').getAttribute('data-state'), 'error');
    assert.match(await page.locator('.live-perm').innerText(), /OpenCode asks to edit: src\/cart\.js/);
    assert.equal(await page.locator('#composer').isVisible(), false, 'no chat composer on the live page');
    assert.equal(await page.locator('.live-composer').isVisible(), true);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.ok(overflow <= 0, `no sideways scrolling at phone width (${overflow}px)`);
    for (const name of ['Allow once', 'Always allow', 'Refuse']) {
      const box = await page.getByRole('button', { name }).boundingBox();
      assert.ok(box.height >= 40, `${name} is big enough to tap (${box.height}px)`);
    }
    await shot(page, 'live-page');

    // Approve inline: the terminal gets permission_reply once; then it reports the answer.
    await page.getByRole('button', { name: 'Allow once' }).click();
    assert.deepEqual(await host.next('permission_reply'), { seq: 1, type: 'permission_reply', request_id: 'per_1', reply: 'once' });
    await page.waitForSelector('.live-perm[data-state="done"]');
    await events(id, [{ type: 'permission_resolved', request_id: 'per_1', reply: 'once', by: 'app' }]);
    await page.waitForFunction(() => /Allowed from the app/.test(document.querySelector('.live-perm').innerText));

    // A message from the phone reaches the terminal, which echoes it as a user message from the app.
    await page.fill('.live-input', 'also add a test for 0.5 rounding');
    await page.click('.live-send');
    assert.equal((await host.next('message')).text, 'also add a test for 0.5 rounding');
    await events(id, [
      { type: 'user_message', text: 'also add a test for 0.5 rounding', from: 'app' },
      { type: 'text', part_id: 'b:0', delta: 'Added the test; all green.' },
      { type: 'status', state: 'idle' },
    ]);
    await page.waitForSelector('.live-from-app');
    await page.waitForFunction(() => /Added the test; all green/.test(document.querySelector('.live-log').innerText));
    await page.waitForFunction(() => /Waiting for you/.test(document.querySelector('.live-head').innerText));
    assert.equal(await page.inputValue('.live-input'), '', 'the composer clears after sending');

    await page.getByRole('button', { name: 'Interrupt' }).click();
    assert.deepEqual(await host.next('interrupt'), { seq: 3, type: 'interrupt' });
    await shot(page, 'live-steered');

    // Stop sharing: the terminal is told, the page says so, the composer goes away, the sidebar list empties.
    await page.getByRole('button', { name: 'Stop sharing' }).click();
    assert.equal((await host.next('stop')).reason, 'stopped');
    await page.waitForSelector('.live-ended:not([hidden])');
    assert.match(await page.locator('.live-ended').innerText(), /Sharing was stopped\. The session keeps running in the terminal/);
    assert.equal(await page.locator('.live-composer').isVisible(), false);
    assert.equal(await page.getByRole('button', { name: 'Stop sharing' }).count(), 0);
    await page.waitForSelector('#live-nav', { state: 'hidden' });
    await shot(page, 'live-ended');
    host.close();

    // View-only: no composer, no Interrupt; leaving for a new chat brings the chat composer back.
    const v = await call('POST', '/api/live', { kind: 'code', mode: 'view', title: 'Watch only', folder: '/srv/app', host: 'vps' });
    const vh = hostStream(base, v.json.id, key);
    await events(v.json.id, [{ type: 'user_message', text: 'deploy', from: 'terminal' }, { type: 'status', state: 'busy' }]);
    await page.goto(`${base}/live/${v.json.id}`);
    await page.waitForSelector('.live-log .msg-user');
    assert.match(await page.locator('.live-head').innerText(), /View only/);
    assert.equal(await page.locator('.live-composer').isVisible(), false);
    assert.equal(await page.getByRole('button', { name: 'Interrupt' }).count(), 0);
    await page.click('#open-drawer');
    await page.click('#new-chat');
    await page.waitForSelector('#composer', { state: 'visible' });
    assert.equal(await page.evaluate(() => document.body.classList.contains('live-view')), false);
    vh.close();

    // A gone session says so.
    await page.goto(`${base}/live/${'x'.repeat(22)}`);
    await page.waitForSelector('.live-page .notice');
    assert.match(await page.locator('.live-page .notice').innerText(), /gone/);
    assert.deepEqual(errors, []);
    await ctx.close();
  } finally {
    await browser.close();
    live._reset();
    core.closeAllConnections?.(); core.close();
    await auth.stopRevokeListener().catch(() => {});
    await db.pool.end();
  }
});
