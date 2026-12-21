'use strict';
// A linked computer's folders in the app at a phone size, 390x844 (docs/contracts.md section 34, WP-R4): a real Core
// on in-memory PGlite, a real Teknik Core engine with a workspace and an added folder, the real app in Chromium.
// The Hands-on banner's Browse and Settings > Computers "Open files" lead to /computers/<name>; there the root picker,
// breadcrumbs, the file list, the editor with save and the conflict message, the git changes with a diff, and Run
// with its confirm. Nothing overflows sideways and the controls are big enough for a thumb. Skips without Chromium.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
process.env.TEKNIK_DB = 'pglite'; process.env.TEKNIK_PGLITE_DIR = 'memory://'; process.env.NODE_ENV = 'test';
process.env.TEKNIK_FILES_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-files-cf-app-'));
process.env.TEKNIK_SECRET_KEY = crypto.randomBytes(32).toString('base64');
process.env.TEKNIK_ENV_FILE = path.join(os.tmpdir(), `teknik-cf-app-no-env-${process.pid}`);
delete process.env.TEKNIK_OWNER; delete process.env.TEKNIK_PUBLIC_URL;

const PW = process.env.PLAYWRIGHT_CORE || '/tmp/claude-1001/-srv/3a895e85-f957-5a6e-a91d-0afd13916c91/scratchpad/appvendor/node_modules/playwright-core';
const CHROME = process.env.CHROMIUM || '/usr/bin/chromium';
const have = fs.existsSync(PW) && fs.existsSync(CHROME) && spawnSync('git', ['--version']).status === 0;

test('a computer\'s folders in the app at 390x844: browse, edit with conflict, changes, run', { skip: !have && 'playwright-core, chromium or git missing', timeout: 180000 }, async () => {
  const db = require('../core/db');
  const auth = require('../core/auth');
  const nodes = require('../core/nodes');
  const { createServer } = require('../core/server');
  const { startNode } = require('../node/teknik-engine');
  const { chromium } = require(PW);

  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-cf-app-pc-')));
  const ws = path.join(tmp, 'TeknikWork'); const app = path.join(tmp, 'src', 'app');
  fs.mkdirSync(path.join(ws, 'site'), { recursive: true }); fs.mkdirSync(path.join(app, 'lib'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'site', 'index.html'), '<h1>Hello</h1>\n');
  fs.writeFileSync(path.join(app, 'lib', 'math.js'), 'export const add = (a, b) => a + b;\n');
  fs.writeFileSync(path.join(app, 'README.md'), '# app\n');
  const g = (...a) => { const r = spawnSync('git', ['-c', 'user.email=t@e.st', '-c', 'user.name=T', ...a], { cwd: app, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); };
  g('init', '-q', '-b', 'main'); g('add', '.'); g('commit', '-qm', 'start');

  await db.migrate();
  await auth.setPassword('owner', 'files app pass 123');
  const core = createServer();
  await new Promise((r) => core.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${core.address().port}`;
  const engine = startNode({ core: base, token: await auth.createNodeToken('vps'), backend: 'http://127.0.0.1:9', name: 'vps', workspace: ws, tools: true, sandbox: 'none', mcp: false, admin: false,
    folders: [{ path: app, label: 'app' }] });
  for (let i = 0; i < 200 && !nodes.list().some((n) => n.capabilities.files); i++) await new Promise((r) => setTimeout(r, 25));

  const browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
  const errors = [];
  const shots = process.env.SHOTS;
  const shot = async (page, name) => { if (shots) await page.screenshot({ path: path.join(shots, `${name}.png`) }); };
  try {
    const page = await (await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })).newPage();
    page.on('pageerror', (e) => errors.push(e.message));
    const dialogs = [];
    page.on('dialog', (d) => { dialogs.push(d.message()); d.accept(); });
    await page.goto(base + '/');
    await page.fill('#login-password', 'files app pass 123');
    await page.click('#login-form button[type=submit]');
    await page.waitForSelector('#shell:not([hidden])');

    // Hands-on banner: "Browse" opens the computer's folders.
    await page.click('#place-chip'); await page.click('#place-menu [data-mode="cowork"]'); // RD1: Hands-on mode is in the composer's place chip
    await page.waitForSelector('#cowork-banner .cowork-browse');
    assert.equal(await page.getAttribute('#cowork-banner .cowork-browse', 'href'), '/computers/vps');
    await page.click('#cowork-banner .cowork-browse');
    await page.waitForSelector('.pc-page .pc-row');
    assert.equal(new URL(page.url()).pathname, '/computers/vps');
    assert.ok(await page.evaluate(() => document.body.classList.contains('computer-view')));
    assert.ok(await page.locator('.composer-wrap').isHidden(), 'the chat composer is hidden on this page');

    // Root picker: the workspace and the added folder. The workspace lists site/.
    assert.deepEqual(await page.locator('.pc-root option').allInnerTexts(), ['Workspace', 'app']);
    assert.deepEqual(await page.locator('.pc-list .pc-row-name').allInnerTexts(), ['site']);
    await shot(page, 'files-list');

    // Switch to app, go into lib, open math.js.
    await page.selectOption('.pc-root', 'f1');
    await page.waitForSelector('.pc-row[data-name="lib"]');
    assert.deepEqual(await page.locator('.pc-list .pc-row-name').allInnerTexts(), ['.git', 'lib', 'README.md']);
    await page.click('.pc-row[data-name="lib"]');
    await page.waitForSelector('.pc-row[data-name="math.js"]');
    assert.deepEqual(await page.locator('.pc-crumbs .pc-crumb').allInnerTexts(), ['app', 'lib']);
    assert.match(page.url(), /\?root=f1&path=lib$/);
    await page.click('.pc-row[data-name="math.js"]');
    await page.waitForSelector('textarea.pc-editor');
    assert.equal(await page.inputValue('textarea.pc-editor'), 'export const add = (a, b) => a + b;\n');
    // WP-M1: on a phone the file opens for reading first; Edit makes it editable.
    assert.equal(await page.evaluate(() => document.querySelector('textarea.pc-editor').readOnly), true, 'read first on a phone');
    await page.click('.pc-file-bar button:has-text("Edit")');
    assert.ok(await page.locator('.pc-file-bar .btn-primary').isDisabled(), 'Save waits for a change');

    // Edit and save: the file changes on the computer.
    await page.fill('textarea.pc-editor', 'export const add = (a, b) => a + b + 0;\n');
    await page.click('.pc-file-bar .btn-primary');
    await page.waitForFunction(() => /Saved/.test(document.querySelector('.pc-note').textContent));
    assert.equal(fs.readFileSync(path.join(app, 'lib', 'math.js'), 'utf8'), 'export const add = (a, b) => a + b + 0;\n');
    await shot(page, 'files-editor');

    // Someone changes it on the computer: saving shows the conflict and writes nothing; "Save mine anyway" overwrites.
    fs.writeFileSync(path.join(app, 'lib', 'math.js'), 'changed on the computer\n');
    await page.fill('textarea.pc-editor', 'mine\n');
    await page.click('.pc-file-bar .btn-primary');
    await page.waitForSelector('.pc-conflict');
    assert.match(await page.innerText('.pc-conflict'), /changed on vps since you opened it, so it was not saved/);
    assert.equal(fs.readFileSync(path.join(app, 'lib', 'math.js'), 'utf8'), 'changed on the computer\n');
    await shot(page, 'files-conflict');
    await page.click('.pc-conflict .btn-danger');
    await page.waitForFunction(() => /Saved/.test(document.querySelector('.pc-note').textContent));
    assert.equal(fs.readFileSync(path.join(app, 'lib', 'math.js'), 'utf8'), 'mine\n');
    assert.ok(dialogs.some((d) => /Overwrite lib\/math\.js on vps/.test(d)));
    await page.click('.pc-file-bar .btn:not(.btn-primary)'); // Close

    // Changes: the branch and the changed file; tapping it shows the diff.
    await page.click('.pc-tab[data-tab="git"]');
    await page.waitForSelector('.pc-change');
    assert.match(await page.innerText('.pc-branch'), /main/);
    assert.deepEqual(await page.locator('.pc-change .pc-row-name').allInnerTexts(), ['lib/math.js']);
    await page.click('.pc-change');
    await page.waitForSelector('.pc-diff .add');
    assert.match(await page.innerText('.pc-diff'), /\+mine/);
    await shot(page, 'files-changes');

    // Run: a confirm first, then the output and exit code. Cancel runs nothing.
    await page.click('.pc-tab[data-tab="run"]');
    await page.waitForSelector('.pc-cmd');
    assert.match(await page.innerText('.pc-run-label'), /Runs in app\/lib on vps/);
    await page.fill('.pc-cmd', 'touch ran.txt; echo from-the-phone; pwd');
    await page.click('.pc-run button[type=submit]');
    await page.waitForSelector('.pc-confirm:not([hidden])');
    await page.click('.pc-confirm .btn:not(.btn-primary)');
    assert.ok(!fs.existsSync(path.join(app, 'lib', 'ran.txt')));
    await page.click('.pc-run button[type=submit]');
    await page.click('.pc-confirm .btn-primary');
    await page.waitForSelector('.pc-output');
    assert.equal(await page.innerText('.pc-exit'), 'Exit code 0');
    assert.match(await page.innerText('.pc-output'), /from-the-phone\n.*\/src\/app\/lib/);
    assert.ok(fs.existsSync(path.join(app, 'lib', 'ran.txt')));
    await shot(page, 'files-run');

    // Phone layout: nothing wider than the screen, controls at least 36px tall.
    const layout = await page.evaluate(() => {
      const small = [...document.querySelectorAll('.pc-page button, .pc-page select, .pc-page textarea')].filter((n) => n.offsetParent && n.getBoundingClientRect().height < 36).map((n) => n.className || n.tagName);
      return { width: document.documentElement.scrollWidth, small };
    });
    assert.ok(layout.width <= 390, `page is ${layout.width}px wide`);
    assert.deepEqual(layout.small, []);

    // Reload keeps the place; Settings > Computers has "Open files" too.
    await page.reload();
    await page.waitForSelector('.pc-row[data-name="math.js"]');
    assert.equal(await page.inputValue('.pc-root'), 'f1');
    await page.goto(base + '/');
    await page.waitForSelector('#shell:not([hidden])');
    // RD2: Computers and models (the "where your AI runs" strip) shows vps with Open files.
    await page.click('#open-drawer');
    await page.click('#status-pill');
    await page.click('.cm-row[data-kind="pc"][data-id="vps"]');
    await page.waitForSelector('[data-open-files="vps"]');
    await page.click('[data-open-files="vps"]');
    await page.waitForSelector('.pc-page .pc-row');
    assert.equal(new URL(page.url()).pathname, '/computers/vps');
    assert.equal(await page.locator('.cm-page').count(), 0, 'Computers and models gave way');
    // The sidebar lists it under "Your computers"; an old #/computers/<name> link lands on the page.
    await page.goto(base + '/#/computers/vps');
    await page.waitForSelector('.pc-page .pc-row');
    assert.equal(new URL(page.url()).pathname, '/computers/vps');
    assert.equal(await page.locator('#computers-nav .pc-nav-link').count(), 1);
    // Another page closes it.
    await page.click('#open-drawer');
    await page.click('#new-chat');
    await page.waitForFunction(() => !document.body.classList.contains('computer-view'));
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    engine.stop(); nodes.closeAll(); core.closeAllConnections?.(); core.close();
    await auth.stopRevokeListener().catch(() => {}); await db.pool.end();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
