'use strict';
// The Code view's two views and its Code layout (desktop/code/src/workspace.js, history-view.js) in Chromium with the
// in-browser demo adapter (its repository has a merged branch, an open one and a tag):
//   Chat | Code by click, by keyboard on the switch and by Ctrl+E; the docks by their status bar buttons and by
//   Ctrl+B, Ctrl+` and Ctrl+L, a dock dragged to a new size, all remembered for the project after a reload;
//   History from the palette ("Git: History") with coloured lanes, the search (message, hash, file name), a commit
//   picked shows its strip (files, Show changes, Ask AI about it, Check out); split right gives two groups, each
//   with its own tabs; on a phone (390x844) Code shows one thing at a time and the switch stays in reach.
// SHOTS=<dir> saves screenshots (codeview-dark, codeview-light, codeview-chat, codeview-phone). Skips without
// playwright-core, Chromium or desktop/node_modules.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const fs = require('fs');
const http = require('http');
const { spawn, execFileSync } = require('child_process');

const PW = process.env.PLAYWRIGHT_CORE || '/home/ubuntu/.cache/teknik-testvendor/node_modules/playwright-core';
const CHROME = process.env.CHROMIUM || '/usr/bin/chromium';
const SHOTS = process.env.SHOTS || '';
const ED = path.join(__dirname, '..', 'desktop');
const skip = !fs.existsSync(PW) || !fs.existsSync(CHROME) || !fs.existsSync(path.join(ED, 'node_modules', 'esbuild'));

let browser, web, out, url;
const errors = [];
const listen = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));

test.before(async () => {
  if (skip) return;
  out = fs.mkdtempSync(path.join(require('os').tmpdir(), 'tk-codews-'));
  execFileSync(process.execPath, [path.join(ED, 'scripts', 'build-code.mjs'), out], { cwd: ED });
  const probe = http.createServer(); const port = await listen(probe); await new Promise((r) => probe.close(r));
  web = spawn(process.execPath, [path.join(ED, 'scripts', 'serve-code.mjs'), String(port), out], { stdio: 'pipe' });
  await new Promise((r) => web.stdout.once('data', r));
  url = `http://127.0.0.1:${port}`;
  const { chromium } = require(PW);
  browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
});
test.after(async () => { if (browser) await browser.close(); if (web) web.kill(); if (out) fs.rmSync(out, { recursive: true, force: true }); });

async function newPage(opts = {}) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: 'dark', ...opts });
  const page = await ctx.newPage();
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(url);
  await page.click('#welcome-open');
  await page.waitForSelector('.tree-row[data-path="/demo/src"]', { state: 'attached' });
  return page;
}
const shot = async (page, name) => { if (SHOTS) { fs.mkdirSync(SHOTS, { recursive: true }); await page.waitForTimeout(250); await page.screenshot({ path: path.join(SHOTS, `${name}.png`) }); } };
const mode = (page) => page.evaluate(() => document.body.dataset.mode);
const visible = (page, sel) => page.locator(sel).first().isVisible();
const box = (page, sel) => page.locator(sel).first().evaluate((n) => { const r = n.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }; });
async function openFile(page, rel) {
  const parts = rel.split('/');
  for (let i = 1; i < parts.length; i++) {
    const dir = `/demo/${parts.slice(0, i).join('/')}`;
    if (await page.getAttribute(`.tree-row[data-path="${dir}"]`, 'aria-expanded') !== 'true') await page.click(`.tree-row[data-path="${dir}"]`);
  }
  await page.click(`.tree-row[data-path="/demo/${rel}"]`);
  await page.waitForFunction((n) => [...document.querySelectorAll('.tab.active .tab-name')].some((t) => t.textContent === n), parts.at(-1));
}

test('Chat and Code: the switch by click, arrow keys and Ctrl+E', { skip }, async () => {
  const page = await newPage();
  assert.strictEqual(await mode(page), 'code', 'a wide window starts in Code');
  assert.strictEqual(await page.getAttribute('#mode-code', 'aria-selected'), 'true');
  assert.strictEqual(await page.getAttribute('#mode-switch', 'role'), 'tablist');
  assert.match(await page.getAttribute('#mode-switch', 'title'), /Ctrl\+E swaps between Chat and Code/);
  assert.ok(await visible(page, '#editor-pane') && await visible(page, '#ai .ai-input'), 'Code: the editor with the AI dock beside it');
  assert.ok(await visible(page, '#dock-open-chat'));
  // Click Chat: the conversation takes the page.
  await page.click('#mode-chat');
  assert.strictEqual(await mode(page), 'chat');
  assert.ok(!(await visible(page, '#editor-pane')), 'no editor in Chat');
  assert.ok(!(await visible(page, '#dock-head')), 'no dock header in Chat');
  assert.ok((await box(page, '.convo')).width > 1000, 'the conversation is full width');
  assert.ok(await visible(page, '#ps-convs'), 'the conversations list is in the sidebar');
  assert.strictEqual(await page.evaluate(() => document.activeElement.classList.contains('ai-input')), true, 'the message box has the focus');
  // Ctrl+E from the message box: back to Code.
  await page.keyboard.press('Control+e');
  assert.strictEqual(await mode(page), 'code');
  assert.ok(!(await visible(page, '#ps-convs')), 'the files dock has no conversation list');
  // The tablist by keyboard.
  await page.focus('#mode-code');
  await page.keyboard.press('ArrowLeft');
  assert.strictEqual(await mode(page), 'chat');
  assert.strictEqual(await page.evaluate(() => document.activeElement.id), 'mode-chat');
  await page.keyboard.press('ArrowRight');
  assert.strictEqual(await mode(page), 'code');
  // Opening a file from Chat switches to Code; the AI dock's "Open in Chat" goes back.
  await page.click('#mode-chat');
  await openFile(page, 'src/util.js');
  assert.strictEqual(await mode(page), 'code');
  await page.click('#dock-open-chat');
  assert.strictEqual(await mode(page), 'chat');
  await page.keyboard.press('Control+e');
  await page.context().close();
});

test('docks: status bar buttons and Ctrl+B, Ctrl+`, Ctrl+L; sizes drag; all remembered', { skip }, async () => {
  const page = await newPage();
  await openFile(page, 'src/server.js');
  assert.strictEqual(await page.getAttribute('#dock-left', 'aria-pressed'), 'true');
  // Files dock
  await page.click('#dock-left');
  assert.ok(!(await visible(page, '#psidebar')));
  assert.strictEqual(await page.getAttribute('#dock-left', 'aria-pressed'), 'false');
  assert.ok((await box(page, '.pmain')).left < 1, 'the page takes the room');
  await page.click('.cm-content');
  await page.keyboard.press('Control+b');
  assert.ok(await visible(page, '#psidebar'));
  // Terminal dock
  assert.ok(!(await visible(page, '#terminal-panel')));
  await page.keyboard.press('Control+Backquote');
  await page.waitForSelector('#terminal .xterm');
  assert.strictEqual(await page.getAttribute('#btn-terminal', 'aria-pressed'), 'true');
  await page.click('#btn-terminal');
  assert.ok(!(await visible(page, '#terminal-panel')));
  assert.strictEqual(await page.getAttribute('#btn-terminal', 'aria-pressed'), 'false');
  await page.click('#btn-terminal');
  assert.ok(await visible(page, '#terminal-panel'));
  // AI dock: Ctrl+L with nothing selected goes to its message box; again from there it hides the dock.
  const inAi = () => page.evaluate(() => document.activeElement.classList.contains('ai-input'));
  await page.click('.cm-content');
  await page.keyboard.press('Control+l');
  assert.ok(await visible(page, '#ai .ai-input') && await inAi(), 'Ctrl+L puts the cursor in the AI dock');
  await page.keyboard.press('Control+l');
  assert.ok(!(await visible(page, '#ai .ai-input')), 'Ctrl+L again hides the AI dock');
  assert.strictEqual(await page.getAttribute('#dock-right', 'aria-pressed'), 'false');
  assert.ok(await page.evaluate(() => document.activeElement.classList.contains('cm-content')), 'back in the editor');
  await page.keyboard.press('Control+l');
  assert.ok(await visible(page, '#ai .ai-input') && await inAi(), 'Ctrl+L shows the hidden dock');
  await page.click('#dock-right');
  assert.ok(!(await visible(page, '#ai .ai-input')), 'the status bar button hides it');
  await page.click('#dock-right');
  assert.ok(await visible(page, '#ai .ai-input'));
  // With a selection Ctrl+L quotes it into the conversation (the dock stays open).
  await page.click('.cm-content'); await page.keyboard.press('Control+a'); await page.keyboard.press('Control+l');
  assert.ok(await visible(page, '#ai .ai-input'));
  assert.match(await page.inputValue('#ai .ai-input'), /^\[src\/server\.js, lines 1 to /);
  await page.fill('#ai .ai-input', '');
  // Drag the AI dock 100px wider and the terminal 60px taller.
  const before = await box(page, '.convo');
  const h = await box(page, '#rsz-right');
  await page.mouse.move(h.left + 4, h.top + 200); await page.mouse.down(); await page.mouse.move(h.left - 96, h.top + 200, { steps: 5 }); await page.mouse.up();
  const after = await box(page, '.convo');
  assert.ok(Math.abs(after.width - before.width - 100) <= 2, `the AI dock grew by 100px (${before.width} -> ${after.width})`);
  const t0 = await box(page, '#terminal-panel'); const hb = await box(page, '#rsz-bottom');
  await page.mouse.move(hb.left + 300, hb.top + 4); await page.mouse.down(); await page.mouse.move(hb.left + 300, hb.top - 56, { steps: 5 }); await page.mouse.up();
  assert.ok(Math.abs((await box(page, '#terminal-panel')).height - t0.height - 60) <= 2, 'the terminal dock grew by 60px');
  // The files dock by keyboard on its handle.
  const l0 = (await box(page, '#psidebar')).width;
  await page.focus('#rsz-left'); await page.keyboard.press('ArrowRight'); await page.keyboard.press('ArrowRight');
  assert.strictEqual((await box(page, '#psidebar')).width, l0 + 32);
  await page.click('#dock-left');
  // Reload and open the project again: the same layout.
  await page.reload();
  await page.click('#welcome-recent .recent');
  await page.waitForSelector('.tree-row[data-path="/demo/src"]', { state: 'attached' });
  assert.strictEqual(await mode(page), 'code');
  assert.ok(!(await visible(page, '#psidebar')), 'the files dock stays hidden');
  assert.ok(await visible(page, '#terminal-panel'), 'the terminal dock stays open');
  assert.ok(Math.abs((await box(page, '.convo')).width - after.width) <= 2, 'the AI dock keeps its width');
  assert.ok(Math.abs((await box(page, '#terminal-panel')).height - t0.height - 60) <= 2, 'the terminal keeps its height');
  // Chat is remembered too.
  await page.click('#mode-chat');
  await page.reload();
  await page.click('#welcome-recent .recent');
  await page.waitForSelector('.tree-row[data-path="/demo/src"]', { state: 'attached' });
  assert.strictEqual(await mode(page), 'chat');
  await page.evaluate(() => { for (const k of Object.keys(localStorage)) if (k.startsWith('teknik.code.layout:')) localStorage.removeItem(k); });
  await page.context().close();
});

test('History: lanes, search, a picked commit, Show changes, Ask AI, Check out', { skip }, async () => {
  const page = await newPage();
  await openFile(page, 'src/server.js');
  await page.keyboard.press('Control+Shift+P');
  await page.keyboard.type('Git: History');
  await page.keyboard.press('Enter');
  await page.waitForSelector('.hv-row');
  // Beside the file: two groups, History in the second.
  assert.strictEqual(await page.getAttribute('#groups', 'data-split'), '1');
  assert.ok(await visible(page, '#group-2 .tab.view:has-text("History")'));
  assert.ok(await visible(page, '#group-1 .tab:has-text("server.js")'));
  assert.strictEqual(await page.locator('.hv-row').count(), 9);
  // Lanes: more than one, in more than one colour; the merge has two lines going down.
  const g = await page.evaluate(() => {
    const strokes = new Set([...document.querySelectorAll('.hv-graph path')].map((p) => p.style.stroke));
    const xs = new Set([...document.querySelectorAll('.hv-graph circle')].map((c) => c.getAttribute('cx')));
    const merge = document.querySelector('.hv-row[data-hash^="a5a5a5a"] .hv-graph');
    const cx = merge.querySelector('circle').getAttribute('cx');
    const down = [...merge.querySelectorAll('path')].filter((p) => p.getAttribute('d').startsWith(`M${cx} 14`)).length;
    return { strokes: [...strokes], lanes: xs.size, down };
  });
  assert.ok(g.strokes.length >= 3, `lane colours ${g.strokes}`);
  assert.ok(g.strokes.every((s) => /^var\(--lane-\d\)$/.test(s)), 'lane colours are the theme variables');
  assert.ok(g.lanes >= 2, 'commits sit in two lanes or more');
  assert.strictEqual(g.down, 2, 'the merge has two lines down');
  assert.strictEqual(await page.textContent('.hv-row.is-head .hv-ref.head'), 'main', 'HEAD in the accent');
  assert.strictEqual(await page.locator('.hv-row[data-hash^="a5a5a5a"] .hv-ref.tag').textContent(), 'v1.0');
  // Search: message, then a file name (asks git), then a hash prefix.
  await page.fill('.hv-input', 'login');
  await page.waitForFunction(() => document.querySelectorAll('.hv-row').length === 3);
  assert.deepStrictEqual((await page.locator('.hv-msg').allTextContents()).sort(), ['Login form', 'Login: remember me', 'Merge feature/login']);
  await page.fill('.hv-input', 'report.py');
  await page.waitForFunction(() => document.querySelectorAll('.hv-row').length === 1);
  assert.strictEqual(await page.textContent('.hv-msg'), 'Report script for the weekly numbers', 'found by its file');
  await page.fill('.hv-input', 'f1f1f1f');
  await page.waitForFunction(() => document.querySelectorAll('.hv-row').length === 1 && document.querySelector('.hv-msg').textContent === 'Login form');
  await page.fill('.hv-input', 'no such thing');
  await page.waitForSelector('.hv-empty:has-text("No commit matches")');
  await page.fill('.hv-input', '');
  await page.waitForFunction(() => document.querySelectorAll('.hv-row').length === 9);
  // Pick the merge: its strip.
  await page.click('.hv-row[data-hash^="a5a5a5a"]');
  await page.waitForSelector('.hv-detail:not([hidden]) .hv-file');
  assert.strictEqual(await page.textContent('.hv-dhash'), 'a5a5a5a');
  assert.strictEqual(await page.textContent('.hv-dmsg'), 'Merge feature/login');
  assert.match(await page.textContent('.hv-stats'), /^1 file changed\+3-0$/);
  assert.strictEqual(await page.getAttribute('.hv-row[data-hash^="a5a5a5a"]', 'aria-selected'), 'true');
  // Arrow keys move the pick.
  await page.keyboard.press('ArrowDown');
  await page.waitForFunction(() => document.querySelector('.hv-dmsg').textContent === 'Login: remember me');
  await page.keyboard.press('ArrowUp');
  await page.waitForFunction(() => document.querySelector('.hv-dmsg').textContent === 'Merge feature/login');
  await shot(page, 'codeview-dark');
  // Show changes: a tab with the commit's patch, beside History.
  await page.click('#hv-show');
  await page.waitForSelector('#group-2 .tab.view.active:has-text("Changes in a5a5a5a")');
  assert.ok(await page.locator('.cview .dl.add').count() >= 3);
  assert.strictEqual(await page.textContent('.cv-fname'), 'src/util.js');
  await page.click('#group-2 .tab:has-text("History")');
  // Ask AI about it: the question waits in the AI dock.
  await page.click('#hv-ask');
  assert.match(await page.inputValue('#ai .ai-input'), /^About commit a5a5a5a \("Merge feature\/login"\): /);
  assert.ok(await page.evaluate(() => document.activeElement.classList.contains('ai-input')));
  await page.fill('#ai .ai-input', '');
  // Check out a commit with no branch: asked first, then HEAD moves there.
  await page.click('.hv-row[data-hash^="3e3e3e3"]');
  await page.click('#hv-checkout');
  await page.waitForSelector('.dlg h3:has-text("Check out 3e3e3e3?")');
  await page.click('.dlg .btn:has-text("Cancel")');
  assert.strictEqual(await page.evaluate(() => window.__teknik.adapter.git._state.detached), null, 'nothing without a yes');
  await page.click('#hv-checkout');
  await page.click('.dlg .btn.primary:has-text("Check out")');
  await page.waitForFunction(() => document.querySelector('.hv-row[data-hash^="3e3e3e3"] .hv-ref.head'));
  assert.strictEqual(await page.textContent('.hv-row[data-hash^="3e3e3e3"] .hv-ref.head'), 'HEAD');
  await page.waitForFunction(() => document.getElementById('st-branch').textContent === 'HEAD');
  // A branch tip checks out its branch.
  await page.click('.hv-row[data-hash^="d2d2d2d"]');
  await page.click('#hv-checkout');
  await page.click('.dlg .btn.primary:has-text("Switch branch")');
  await page.waitForFunction(() => document.getElementById('st-branch').textContent === 'docs');
  // The branch chip opens (or shows) History too.
  await page.click('#group-1 .tab:has-text("server.js")');
  await page.click('#chip-branch');
  assert.strictEqual(await page.getAttribute('#group-2 .tab.view:has-text("History")', 'aria-selected'), 'true');
  assert.deepStrictEqual(errors, []);
  await page.context().close();
});

test('split right: two groups with their own tabs; tabs move between them and back', { skip }, async () => {
  const page = await newPage();
  await openFile(page, 'src/server.js');
  await openFile(page, 'src/util.js');
  await page.click('.cm-content'); await page.keyboard.press('Control+End'); await page.keyboard.type('\n// moved with me');
  assert.strictEqual(await page.locator('#group-1 .tab.dirty').count(), 1);
  await page.click('#split-right');
  assert.strictEqual(await page.getAttribute('#groups', 'data-split'), '1');
  assert.ok(await visible(page, '#group-2'));
  assert.deepStrictEqual(await page.locator('#group-1 .tab-name').allTextContents(), ['server.js']);
  assert.deepStrictEqual(await page.locator('#group-2 .tab-name').allTextContents(), ['util.js']);
  assert.strictEqual(await page.locator('#group-2 .tab.dirty').count(), 1, 'the unsaved change came along');
  const g1 = await box(page, '#group-1'); const g2 = await box(page, '#group-2');
  assert.ok(g2.left >= g1.right - 1 && g1.width > 200 && g2.width > 200, 'side by side');
  assert.ok(await page.evaluate(() => window.__teknik.editor2.text().endsWith('// moved with me')));
  // Ctrl+S saves the group in focus.
  await page.click('#group-2 .cm-content'); await page.keyboard.press('Control+s');
  await page.waitForFunction(() => !document.querySelector('#group-2 .tab.dirty'));
  assert.match(await page.evaluate(() => window.__teknik.adapter._files.get('/demo/src/util.js')), /moved with me$/);
  // A file from the tree opens in the group in focus.
  await openFile(page, 'README.md');
  assert.deepStrictEqual(await page.locator('#group-2 .tab-name').allTextContents(), ['util.js', 'README.md']);
  // Drag a tab from group 2 onto group 1.
  await page.dragAndDrop('#group-2 .tab:has-text("README.md")', '#group-1 .tabs');
  await page.waitForFunction(() => [...document.querySelectorAll('#group-1 .tab-name')].map((t) => t.textContent).join() === 'server.js,README.md');
  // The unsaved guard covers the second group: closing a changed tab there asks.
  await page.click('#group-2 .cm-content'); await page.keyboard.type('x');
  await page.click('#group-2 .tab.active .tab-close');
  await page.waitForSelector('.dlg');
  await page.click('.dlg .btn:has-text("Cancel")');
  assert.strictEqual(await page.locator('#group-2 .tab').count(), 1);
  // Close the group: its tabs come back to the first.
  await page.click('#group-close');
  assert.strictEqual(await page.getAttribute('#groups', 'data-split'), '0');
  assert.ok(!(await visible(page, '#group-2')));
  assert.deepStrictEqual((await page.locator('#group-1 .tab-name').allTextContents()).sort(), ['README.md', 'server.js', 'util.js']);
  assert.strictEqual(await page.locator('#group-1 .tab.dirty').count(), 1, 'still unsaved');
  await shot(page, 'codeview-split');
  assert.deepStrictEqual(errors, []);
  await page.context().close();
});

test('phone width: one thing at a time, the switch in reach', { skip }, async () => {
  const page = await newPage({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 });
  assert.strictEqual(await mode(page), 'chat', 'a phone starts in Chat');
  assert.ok(await visible(page, '#mode-code') && await visible(page, '#mode-chat'), 'the switch is on screen');
  const sw = await box(page, '#mode-switch');
  assert.ok(sw.right <= 390 && sw.left >= 0 && sw.height >= 32, `the switch fits and is big enough to tap (${JSON.stringify(sw)})`);
  assert.ok((await box(page, '#psidebar')).right <= 0, 'the sidebar is a drawer');
  await page.tap('#mode-code');
  assert.strictEqual(await mode(page), 'code');
  assert.ok(!(await visible(page, '#ai .ai-input')), 'no AI dock beside the editor');
  assert.ok((await box(page, '#psidebar')).right <= 0, 'the files dock is a drawer');
  await page.tap('#btn-side');
  await page.waitForFunction(() => document.getElementById('psidebar').getBoundingClientRect().left >= 0);
  await page.tap('.tree-row[data-path="/demo/src"]');
  await page.tap('.tree-row[data-path="/demo/src/server.js"]');
  await page.waitForFunction(() => document.querySelector('.tab.active .tab-name')?.textContent === 'server.js');
  await page.waitForFunction(() => document.getElementById('psidebar').getBoundingClientRect().right <= 0);
  const ed = await box(page, '#group-1');
  assert.ok(ed.width >= 389 && ed.height > 500, `the editor fills the page (${JSON.stringify(ed)})`);
  // The terminal dock takes the editor's place while open.
  await page.tap('#btn-terminal');
  await page.waitForSelector('#terminal .xterm');
  assert.ok(!(await visible(page, '#group-1')));
  assert.ok((await box(page, '#terminal-panel')).height > 500);
  await page.tap('#btn-terminal');
  assert.ok(await visible(page, '#group-1'));
  await shot(page, 'codeview-phone');
  // Ctrl+L on a phone: the conversation (Chat).
  await page.tap('#mode-chat');
  assert.ok(await visible(page, '#ai .ai-input'));
  assert.ok(!(await visible(page, '#editor-pane')));
  await shot(page, 'codeview-phone-chat');
  assert.deepStrictEqual(errors, []);
  await page.context().close();
});

test('light theme and the Chat view (screenshots)', { skip: skip || !SHOTS }, async () => {
  const page = await newPage({ colorScheme: 'light' });
  await openFile(page, 'src/server.js');
  await page.evaluate(() => window.__teknik.openHistory());
  await page.waitForSelector('.hv-row');
  await page.click('.hv-row[data-hash^="a5a5a5a"]');
  await page.waitForSelector('.hv-file');
  await page.keyboard.press('Control+Backquote');
  await page.waitForSelector('#terminal .xterm');
  await shot(page, 'codeview-light');
  await page.click('#mode-chat');
  await shot(page, 'codeview-chat-light');
  await page.context().close();
  const dark = await newPage();
  await dark.click('#mode-chat');
  await shot(dark, 'codeview-chat-dark');
  await dark.context().close();
});
