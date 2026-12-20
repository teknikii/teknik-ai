'use strict';
// Starting a coding session from the app at a phone size, 390x844 (docs/contracts.md section 36, WP-R6): a real Core on
// in-memory PGlite, a real engine with sessions on (and one with sessions off) running a fake `teknik`
// (test/fixtures/fake-teknik.js) that shares itself like the plugin, the real app in Chromium. On the computer's files
// page, "Start a coding session here" asks first (with an optional first message), then opens the live page, where
// the first message shows. A computer with sessions off says how to turn them on. Skips without Chromium.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
process.env.TEKNIK_DB = 'pglite'; process.env.TEKNIK_PGLITE_DIR = 'memory://'; process.env.NODE_ENV = 'test';
process.env.TEKNIK_FILES_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-files-cs-app-'));
process.env.TEKNIK_SECRET_KEY = crypto.randomBytes(32).toString('base64');
process.env.TEKNIK_ENV_FILE = path.join(os.tmpdir(), `teknik-cs-app-no-env-${process.pid}`);
process.env.TEKNIK_SESSION_WATCH_MS = '200';
delete process.env.TEKNIK_OWNER; delete process.env.TEKNIK_PUBLIC_URL;

const PW = process.env.PLAYWRIGHT_CORE || '/tmp/claude-1001/-srv/3a895e85-f957-5a6e-a91d-0afd13916c91/scratchpad/appvendor/node_modules/playwright-core';
const CHROME = process.env.CHROMIUM || '/usr/bin/chromium';
const have = fs.existsSync(PW) && fs.existsSync(CHROME);
const FAKE = path.join(__dirname, 'fixtures', 'fake-teknik.js');

test('start a coding session from a computer\'s files page at 390x844, then watch it on its live page', { skip: !have && 'playwright-core or chromium missing', timeout: 180000 }, async () => {
  fs.chmodSync(FAKE, 0o755);
  const db = require('../core/db');
  const auth = require('../core/auth');
  const nodes = require('../core/nodes');
  const { createServer } = require('../core/server');
  const { startNode } = require('../node/teknik-engine');
  const { chromium } = require(PW);

  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-cs-app-pc-')));
  const ws = path.join(tmp, 'TeknikWork');
  fs.mkdirSync(path.join(ws, 'site'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'site', 'index.html'), '<h1>Hello</h1>\n');
  const LOG = path.join(tmp, 'fake.log'); const CTL = path.join(tmp, 'fake.ctl');
  fs.writeFileSync(CTL, 'share');

  await db.migrate();
  await auth.setPassword('owner', 'sessions app pass 123');
  const ownerKey = await auth.createApiKey('owner', 'checks');
  const core = createServer();
  await new Promise((r) => core.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${core.address().port}`;
  const env = { ...process.env, FAKE_TEKNIK_LOG: LOG, FAKE_TEKNIK_CTL: CTL };
  const engine = startNode({ core: base, token: await auth.createNodeToken('vps'), backend: 'http://127.0.0.1:9', name: 'vps', workspace: ws, tools: true, sandbox: 'none', mcp: false, admin: false, sessions: true },
    { sessions: { teknikBin: FAKE, env } });
  const quiet = startNode({ core: base, token: await auth.createNodeToken('quiet'), backend: 'http://127.0.0.1:9', name: 'quiet', workspace: path.join(tmp, 'QuietWork'), tools: true, sandbox: 'none', mcp: false, admin: false },
    { sessions: { teknikBin: FAKE, env } });
  for (let i = 0; i < 400 && !(nodes.list().some((n) => n.capabilities.sessions) && nodes.list().length === 2); i++) await new Promise((r) => setTimeout(r, 25));
  const api = async (method, p) => (await fetch(base + p, { method, headers: { authorization: `Bearer ${ownerKey}` } })).json();

  const browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
  const errors = [];
  const shots = process.env.SHOTS;
  const shot = async (page, name) => { if (shots) await page.screenshot({ path: path.join(shots, `${name}.png`) }); };
  try {
    const page = await (await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })).newPage();
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(base + '/');
    await page.fill('#login-password', 'sessions app pass 123');
    await page.click('#login-form button[type=submit]');
    await page.waitForSelector('#shell:not([hidden])');

    // A computer with sessions off: no button, a line saying how to turn them on (there).
    await page.goto(base + '/computers/quiet');
    await page.waitForSelector('#shell:not([hidden])');
    await page.waitForSelector('.pc-session-off');
    assert.match(await page.innerText('.pc-session-off'), /teknik-core settings set sessions on/);
    assert.equal(await page.locator('.pc-session-start').count(), 0);

    // vps: the button sits under the folder's files.
    await page.goto(base + '/computers/vps?root=workspace&path=site');
    await page.waitForSelector('#shell:not([hidden])');
    await page.waitForSelector('.pc-row[data-name="index.html"]');
    await page.waitForSelector('.pc-session-start');
    const btn = await page.locator('.pc-session-start').boundingBox();
    assert.ok(btn.height >= 44 && btn.width <= 390, `a thumb-sized button (${btn.width}x${btn.height})`);
    await shot(page, 'session-button');
    // Asks first; Cancel starts nothing.
    await page.click('.pc-session-start');
    await page.waitForSelector('.pc-session .pc-confirm:not([hidden])');
    assert.match(await page.innerText('.pc-session .pc-confirm'), /Workspace\/site.*on vps/s);
    await page.click('.pc-session .pc-confirm .pc-actions .btn:not(.btn-primary)');
    assert.ok(await page.locator('.pc-session .pc-confirm').isHidden());
    assert.equal(fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8').trim() : '', '', 'nothing started');
    // Start, with a first message.
    await page.click('.pc-session-start');
    await page.fill('.pc-session .pc-confirm textarea', 'make the header blue');
    await shot(page, 'session-confirm');
    await page.click('.pc-session .pc-confirm .pc-actions .btn-primary');
    await page.waitForURL(/\/live\/[A-Za-z0-9_-]{22}$/, { timeout: 30000 });
    const liveId = new URL(page.url()).pathname.split('/').pop();
    await page.waitForFunction(() => document.body.innerText.includes('make the header blue'), null, { timeout: 15000 });
    await shot(page, 'session-live');
    const wide = await page.evaluate(() => document.documentElement.scrollWidth);
    assert.ok(wide <= 390, `nothing overflows sideways (${wide})`);
    const list = await api('GET', '/api/computers/vps/sessions');
    assert.deepEqual(list.data.map((s) => [s.live_id, s.folder]), [[liveId, 'Workspace/site']]);
    // Stop sharing on the live page ends the session and its key.
    await api('DELETE', `/api/live/${liveId}`);
    for (let i = 0; i < 100 && (await api('GET', '/api/computers/vps/sessions')).data.length; i++) await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual((await api('GET', '/api/computers/vps/sessions')).data, []);
    assert.ok(!(await api('GET', '/api/keys')).data.some((k) => /^Session on /.test(k.name)));
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    engine.stop(); quiet.stop(); nodes.closeAll(); core.closeAllConnections?.(); core.close();
    await auth.stopRevokeListener().catch(() => {}); await db.pool.end();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
