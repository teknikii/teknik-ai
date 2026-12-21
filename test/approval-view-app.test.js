'use strict';
// RD3: Waiting for you is a real view in the app (/waiting). It lists every step that waits for the owner's yes or no
// (contract section 26: Hands-on calls held by a conversation, Crew tasks, shared terminal sessions), grouped, each
// as the one approval card (js/approval-card.js) answered through POST /api/approvals/:id/decide: Allow once,
// Always allow here (only when the Core offers it), Refuse. A step answered elsewhere says so. Enter and Esc answer
// the newest card in a conversation (Hands-on), not the cards of this list.
// Runs the app in Chromium against app/dev/mock-core.js, with the inbox routes answered by the test.
// Skips without playwright-core or Chromium.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const PW = process.env.PLAYWRIGHT_CORE || '/tmp/claude-1001/-srv/3a895e85-f957-5a6e-a91d-0afd13916c91/scratchpad/appvendor/node_modules/playwright-core';
const CHROME = process.env.CHROMIUM || '/usr/bin/chromium';
const have = fs.existsSync(PW) && fs.existsSync(CHROME);
const SHOTS = process.env.SHOTS || '';

const now = () => new Date().toISOString();
const ITEMS = [
  { id: 'conv:c1:call_1', kind: 'conversation', tool: 'pc_shell', arguments: { command: 'df -h /' }, title: 'Disk space on the server', conversation_id: 'c1', call_id: 'call_1', computer: 'vps', created_at: now(), decisions: ['refuse', 'once', 'always'] },
  { id: 'task:12', kind: 'crew_task', tool: 'web_fetch', arguments: { url: 'https://example.com' }, title: 'Weekly report', task_id: 12, member: { id: 3, name: 'Ava', face: 'fox' }, created_at: now(), decisions: ['refuse', 'once'] },
  { id: 'live:l1:r1', kind: 'live', tool: 'edit', arguments: { resources: ['src/app.js'] }, title: 'Shared session', created_at: now(), decisions: ['refuse', 'once'] },
];

test('Waiting for you lists every waiting step as the one approval card and answers through the inbox', { skip: !have && 'playwright-core or chromium missing', timeout: 90000 }, async (t) => {
  const { chromium } = require(PW);
  const port = 20000 + Math.floor(Math.random() * 20000);
  const core = spawn(process.execPath, [path.join(ROOT, 'app', 'dev', 'mock-core.js'), String(port)], { stdio: ['ignore', 'pipe', 'pipe'] });
  await new Promise((resolve, reject) => { core.stdout.on('data', (d) => { if (String(d).includes('http://')) resolve(); }); core.on('exit', (c) => reject(new Error(`mock-core exited ${c}`))); });
  const browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
  t.after(async () => { await browser.close(); core.kill(); });
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 820 }, deviceScaleFactor: SHOTS ? 2 : 1 });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));

  let waiting = ITEMS.slice();
  const decided = [];
  await page.route(/\/api\/approvals(\/[^?]*)?(\?.*)?$/, async (route) => {
    const req = route.request();
    const u = new URL(req.url());
    if (req.method() === 'GET' && u.pathname === '/api/approvals') return route.fulfill({ json: { data: waiting, count: waiting.length } });
    const m = /^\/api\/approvals\/(.+)\/decide$/.exec(u.pathname);
    if (m && req.method() === 'POST') {
      const id = decodeURIComponent(m[1]);
      const body = req.postDataJSON();
      decided.push([id, body.decision]);
      if (id === 'live:l1:r1') return route.fulfill({ status: 404, json: { error: { type: 'not_found', message: 'Not found' } } });
      waiting = waiting.filter((a) => a.id !== id);
      return route.fulfill({ json: { id, decision: body.decision, status: body.decision === 'refuse' ? 'refused' : 'allowed' } });
    }
    return route.continue();
  });

  await page.goto(`http://127.0.0.1:${port}/`);
  await page.waitForSelector('#login:not([hidden])');
  await page.fill('#login-password', 'teknik');
  await page.click('#login-form button[type=submit]');
  await page.waitForSelector('.conv-item');

  // The sidebar counts them; the view groups them by where they wait.
  await page.waitForFunction(() => document.querySelector('#waiting-count')?.textContent === '3');
  await page.click('#waiting-nav');
  await page.waitForSelector('.waiting-page .ap-card');
  assert.strictEqual(new URL(page.url()).pathname, '/waiting');
  assert.deepStrictEqual(await page.locator('.waiting-page .waiting-group h2').allTextContents(), ['Conversations', 'Crew', 'Terminal sessions']);
  assert.deepStrictEqual(await page.locator('.waiting-page .ap-q').allTextContents(), ['Teknik wants to use pc_shell on vps', 'Ava wants to use web_fetch', 'OpenCode asks to edit']);
  assert.deepStrictEqual(await page.locator('.waiting-page .ap-code').allTextContents(), ['df -h /', 'src/app.js']);
  const first = page.locator('.waiting-page .waiting-item').nth(0);
  // Always allow here only where the Core offers it.
  assert.deepStrictEqual(await first.locator('.ap-btn').allTextContents(), ['Allow once', 'Always allow here', 'Refuse']);
  assert.deepStrictEqual(await page.locator('.waiting-page .waiting-item').nth(1).locator('.ap-btn').allTextContents(), ['Allow once', 'Refuse']);
  assert.strictEqual(await page.locator('.waiting-page .ap-card kbd').count(), 0, 'no Enter or Esc hints in a list');
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'waiting-app.png') });

  // Answer: Always allow here, then Refuse; a step gone meanwhile says so.
  await first.locator('.ap-always').click();
  await page.waitForFunction(() => document.querySelectorAll('.waiting-page .waiting-item').length === 2 || document.querySelector('.waiting-page .ap-card[data-state="done"]'));
  await page.locator('.waiting-page .waiting-item', { hasText: 'Weekly report' }).locator('.ap-refuse').click();
  const live = page.locator('.waiting-page .waiting-item', { hasText: 'Shared session' });
  await live.locator('.ap-once').click();
  await page.waitForFunction(() => /Already answered or no longer waiting/.test(document.querySelector('.waiting-page')?.textContent || ''));
  assert.deepStrictEqual(decided, [['conv:c1:call_1', 'always'], ['task:12', 'refuse'], ['live:l1:r1', 'once']]);
  await page.waitForFunction(() => !document.querySelector('#waiting-count') || document.querySelector('#waiting-count').hidden || document.querySelector('#waiting-count').textContent === '1');

  // Open goes to where the step waits; the composer comes back with the conversation.
  assert.ok(await page.evaluate(() => document.body.classList.contains('waiting-view')));
  await page.click('.conv-item a');
  await page.waitForFunction(() => !document.body.classList.contains('waiting-view'));
  assert.deepStrictEqual(errors, []);
});
