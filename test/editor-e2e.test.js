'use strict';
// Teknik Code editor, end to end in Chromium with the in-browser adapter (demo project, fake terminal):
// open folder, tree create/rename/delete, tabs, edit + save, search, terminal, AI edit with inline
// Accept/Reject per change (OpenAI-compatible and Anthropic), Ask mode, settings persistence.
// Also checks the LSP client against a fake language server over the same Transport the app uses.
// Skips if playwright-core or Chromium is missing.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const fs = require('fs');
const http = require('http');
const { spawn, execFileSync } = require('child_process');

const PW = process.env.PLAYWRIGHT_CORE || '/tmp/claude-1001/-srv/3a895e85-f957-5a6e-a91d-0afd13916c91/scratchpad/appvendor/node_modules/playwright-core';
const CHROME = process.env.CHROMIUM || '/usr/bin/chromium';
const SHOTS = process.env.EDITOR_SHOTS || '';
const ED = path.join(__dirname, '..', 'editor');
const skip = !fs.existsSync(PW) || !fs.existsSync(CHROME) || !fs.existsSync(path.join(ED, 'node_modules', 'esbuild'));

const ORIGINAL = fs.readFileSync(path.join(ED, 'web', 'src', 'adapter-mock.js'), 'utf8').match(/'src\/server\.js': "([^"]+)"/)[1].replace(/\\n/g, '\n');
// What the fake model proposes for src/server.js: one line changed, one line added (two separate changes).
const PROPOSED = ORIGINAL.replace("const port = Number(process.env.PORT || 3000);", "const port = Number(process.env.PORT || 8080);")
  .replace("  res.writeHead(404);", "  console.warn('unknown path', req.url);\n  res.writeHead(404);");

// Minimal OpenAI-compatible + Anthropic streaming provider for the edit flow (CORS open).
const seen = [];
function provider() {
  const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': 'GET, POST, OPTIONS' };
  return http.createServer((req, res) => {
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
    if (req.url.endsWith('/models')) { res.writeHead(200, { ...cors, 'content-type': 'application/json' }); return res.end(JSON.stringify({ data: [{ id: 'edit-model' }] })); }
    let body = ''; req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const j = JSON.parse(body); seen.push({ url: req.url, body: j, headers: req.headers });
      const reply = `Changed the port and logged unknown paths.\n\n\`\`\`js\n${PROPOSED}\`\`\`\n`;
      res.writeHead(200, { ...cors, 'content-type': 'text/event-stream' });
      const parts = reply.match(/[\s\S]{1,40}/g);
      if (req.url.includes('/messages')) {
        res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 5 } } })}\n\n`);
        res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}\n\n`);
        for (const p of parts) res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: p } })}\n\n`);
        res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`);
        res.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 9 } })}\n\n`);
        res.end(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
        return;
      }
      for (const p of parts) res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: p } }] })}\n\n`);
      res.end('data: [DONE]\n\n');
    });
  });
}

let browser, page, web, prov, provUrl, webUrl;
const errors = [];
const listen = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));
const files = () => page.evaluate(() => Object.fromEntries(window.__teknik.adapter._files));
const shot = async (name) => { if (SHOTS) { fs.mkdirSync(SHOTS, { recursive: true }); await page.screenshot({ path: path.join(SHOTS, `${name}.png`) }); } };
const editorText = () => page.evaluate(() => window.__teknik.editor.text());

test.before(async () => {
  if (skip) return;
  execFileSync(process.execPath, [path.join(ED, 'scripts', 'sync-providers.mjs')]);
  execFileSync(process.execPath, [path.join(ED, 'scripts', 'build.mjs')], { cwd: ED });
  prov = provider(); provUrl = `http://127.0.0.1:${await listen(prov)}`;
  const probe = http.createServer(); const port = await listen(probe); await new Promise((r) => probe.close(r)); // a free port
  web = spawn(process.execPath, [path.join(ED, 'dev', 'serve.mjs'), String(port)], { stdio: 'pipe' });
  await new Promise((r) => web.stdout.once('data', r));
  webUrl = `http://127.0.0.1:${port}`;
  const { chromium } = require(PW);
  browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: SHOTS ? 2 : 1, colorScheme: 'dark' });
  page = await ctx.newPage();
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(e.message));
  await page.addInitScript((url) => {
    if (!localStorage.getItem('teknik.code.settings')) localStorage.setItem('teknik.code.settings', JSON.stringify({ ai: { mode: 'own', preset: 'custom', kind: 'openai', baseUrl: `${url}/v1`, apiKey: '', model: 'edit-model' } }));
  }, provUrl);
  await page.goto(webUrl);
});
test.after(async () => { if (browser) await browser.close(); if (web) web.kill(); if (prov) { prov.closeAllConnections(); prov.close(); } });

test('welcome screen, then open the folder', { skip }, async () => {
  assert.ok(await page.locator('#welcome-open').isVisible());
  await shot('01-welcome');
  await page.click('#welcome-open');
  await page.waitForSelector('.tree-row[data-path="/demo/src"]');
  assert.equal(await page.textContent('#folder-name'), 'demo');
});

test('open files in tabs, edit, save with Ctrl+S', { skip }, async () => {
  await page.click('.tree-row[data-path="/demo/src"]');
  await page.click('.tree-row[data-path="/demo/src/util.js"]');
  await page.click('.tree-row[data-path="/demo/src/server.js"]');
  assert.equal(await page.locator('.tab').count(), 2);
  assert.equal(await page.textContent('.tab.active .tab-name'), 'server.js');
  assert.ok(await page.locator('.cm-content .tok-keyword, .cm-content span').count() > 5, 'syntax highlighting spans');
  await page.click('.tab:has-text("util.js")');
  await page.click('.cm-content');
  await page.keyboard.press('Control+End');
  await page.keyboard.type('\nexport const two = 2;');
  assert.equal(await page.locator('.tab.active.dirty').count(), 1);
  await page.keyboard.press('Control+s');
  await page.waitForFunction(() => !document.querySelector('.tab.active.dirty'));
  assert.match((await files())['/demo/src/util.js'], /export const two = 2;\n?$/);
  assert.equal(await page.textContent('#st-lang'), 'JavaScript');
});

test('closing a tab with unsaved changes asks first', { skip }, async () => {
  await page.click('.cm-content'); await page.keyboard.type(' ');
  await page.click('.tab.active .tab-close');
  await page.waitForSelector('.dlg');
  await page.click('.dlg .btn:has-text("Cancel")');
  assert.equal(await page.locator('.tab').count(), 2);
  await page.click('.tab.active .tab-close');
  await page.click('.dlg .btn.danger');
  assert.equal(await page.locator('.tab').count(), 1);
});

test('search in files and jump to the hit', { skip }, async () => {
  await page.keyboard.press('Control+Shift+F');
  await page.fill('.search-input', 'slugify');
  await page.waitForSelector('.sr-hit');
  assert.match(await page.textContent('.search-summary'), /1 results in 1 files/);
  await page.click('.sr-hit');
  assert.equal(await page.textContent('.tab.active .tab-name'), 'util.js');
  assert.equal(await page.textContent('#st-pos'), 'Ln 1, Col 17');
  await shot('02-search');
  await page.click('.side-tab[data-side="files"]');
});

test('file tree: create, rename and delete', { skip }, async () => {
  await page.click('.tree-row[data-path="/demo/tools"]');
  await page.click('#tree-new-file');
  await page.fill('.dlg-input', 'notes.md'); await page.keyboard.press('Enter');
  await page.waitForSelector('.tree-row[data-path="/demo/tools/notes.md"]');
  assert.equal(await page.textContent('.tab.active .tab-name'), 'notes.md');
  await page.click('.tree-row[data-path="/demo/tools/notes.md"]', { button: 'right' });
  await page.click('.menu-item:has-text("Rename")');
  await page.fill('.dlg-input', 'todo.md'); await page.keyboard.press('Enter');
  await page.waitForSelector('.tree-row[data-path="/demo/tools/todo.md"]');
  assert.equal(await page.textContent('.tab.active .tab-name'), 'todo.md', 'open tab follows the rename');
  await page.click('.tree-row[data-path="/demo/tools/todo.md"]', { button: 'right' });
  await page.click('.menu-item:has-text("Delete")');
  await page.click('.dlg .btn.danger');
  await page.waitForSelector('.tree-row[data-path="/demo/tools/todo.md"]', { state: 'detached' });
  assert.ok(!('/demo/tools/todo.md' in (await files())));
  assert.ok(!(await page.locator('.tab:has-text("todo.md")').count()), 'its tab closed');
});

test('AI edit shows each change inline; accept one, reject the other, then save', { skip }, async () => {
  await page.click('.tree-row[data-path="/demo/src/server.js"]');
  await page.fill('.ai-input', 'Use port 8080 and log unknown paths');
  await page.keyboard.press('Enter');
  await page.waitForSelector('#review-bar:not([hidden])');
  assert.match(await page.textContent('#review-text'), /2 changes to review/);
  const req = seen.at(-1).body;
  assert.equal(req.model, 'edit-model');
  assert.match(req.messages[0].content, /src\/server\.js/); // file sent as context
  assert.match(req.messages[0].content, /COMPLETE updated file/);
  await shot('03-ai-review');
  await page.locator('.cm-chunkButtons button[name="accept"]').first().click();
  assert.match(await page.textContent('#review-text'), /1 change to review/);
  await page.locator('.cm-chunkButtons button[name="reject"]').first().click();
  await page.waitForSelector('#review-bar[hidden]', { state: 'attached' });
  const text = await editorText();
  assert.match(text, /PORT \|\| 8080/, 'accepted change kept');
  assert.doesNotMatch(text, /unknown path/, 'rejected change dropped');
  await page.keyboard.press('Control+s');
  await page.waitForFunction(() => !document.querySelector('.tab.active.dirty'));
  assert.match((await files())['/demo/src/server.js'], /PORT \|\| 8080/);
});

test('Reject all restores the file exactly', { skip }, async () => {
  const before = await editorText();
  await page.fill('.ai-input', 'Try again');
  await page.keyboard.press('Enter');
  await page.waitForSelector('#review-bar:not([hidden])');
  await page.click('#review-reject');
  assert.equal(await editorText(), before);
  assert.equal(await page.locator('.tab.active.dirty').count(), 0);
});

test('Anthropic provider works for edits too', { skip }, async () => {
  await page.evaluate((url) => {
    const s = JSON.parse(localStorage.getItem('teknik.code.settings'));
    s.ai = { ...s.ai, preset: 'anthropic', kind: 'anthropic', baseUrl: `${url}/v1`, apiKey: 'sk-ant-test', model: 'claude-test' };
    localStorage.setItem('teknik.code.settings', JSON.stringify(s));
  }, provUrl);
  await page.reload();
  await page.click('#welcome-recent .recent');
  await page.waitForSelector('.tree-row[data-path="/demo/src"]');
  await page.click('.tree-row[data-path="/demo/src"]');
  await page.click('.tree-row[data-path="/demo/src/server.js"]');
  assert.match(await page.textContent('.ai-provider'), /Anthropic, claude-test/);
  await page.fill('.ai-input', 'Same edit please');
  await page.keyboard.press('Enter');
  await page.waitForSelector('#review-bar:not([hidden])');
  const last = seen.at(-1);
  assert.match(last.url, /\/v1\/messages$/);
  assert.equal(last.headers['anthropic-dangerous-direct-browser-access'], 'true');
  assert.equal(last.headers['x-api-key'], 'sk-ant-test');
  await page.click('#review-accept');
  assert.equal(await page.locator('#review-bar[hidden]').count(), 1);
  assert.match(await editorText(), /unknown path/);
});

test('Ask mode answers in the panel without touching the file', { skip }, async () => {
  const before = await editorText();
  const n = await page.locator('.ai-msg.assistant').count();
  await page.click('.seg:has-text("Ask")');
  await page.fill('.ai-input', 'What does this do?');
  await page.keyboard.press('Enter');
  await page.waitForFunction((k) => document.querySelectorAll('.ai-msg.assistant:not(.streaming)').length > k, n);
  assert.equal(await page.locator('#review-bar[hidden]').count(), 1);
  assert.equal(await editorText(), before);
  assert.doesNotMatch(seen.at(-1).body.system || '', /COMPLETE updated file/);
});

test('integrated terminal runs commands', { skip }, async () => {
  await page.keyboard.press('Control+Backquote');
  await page.waitForSelector('#terminal .xterm');
  await page.waitForTimeout(150);
  await page.keyboard.type('npm test'); await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.querySelector('#terminal .xterm-rows').textContent.includes('unknown path returns 404'));
  await shot('04-terminal');
});

test('settings dialog saves the theme and AI connection', { skip }, async () => {
  await page.click('#btn-settings');
  await page.waitForSelector('.dlg.settings');
  await page.selectOption('select[name="theme"]', 'light');
  await page.click('.seg:has-text("Teknik Core")');
  await page.fill('input[name="coreKey"]', 'tk_test');
  await page.click('.dlg .btn.primary:has-text("Save")');
  assert.equal(await page.getAttribute('html', 'data-theme'), 'light');
  const s = await page.evaluate(() => JSON.parse(localStorage.getItem('teknik.code.settings')));
  assert.equal(s.ai.mode, 'core'); assert.equal(s.ai.coreKey, 'tk_test');
  assert.match(await page.textContent('#st-ai'), /Teknik Core, teknik-code/);
  await shot('05-light');
});

test('no console or page errors', { skip }, async () => {
  assert.deepEqual(errors, []);
});

test('LSP client talks to a language server over the app transport', { skip }, async () => {
  const { LSPClient, languageServerExtensions } = await import(path.join(ED, 'node_modules', '@codemirror', 'lsp-client', 'dist', 'index.js'));
  // fake server: answers initialize, records notifications
  const got = [];
  const handlers = new Set();
  const transport = {
    send(msg) {
      const m = JSON.parse(msg); got.push(m.method);
      if (m.method === 'initialize') setTimeout(() => { for (const h of handlers) h(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { capabilities: { textDocumentSync: 1, hoverProvider: true } } })); }, 5);
    },
    subscribe: (h) => handlers.add(h), unsubscribe: (h) => handlers.delete(h),
  };
  const client = new LSPClient({ rootUri: 'file:///demo', extensions: languageServerExtensions() }).connect(transport);
  await client.initializing;
  assert.equal(client.serverCapabilities.hoverProvider, true);
  assert.deepEqual(got.slice(0, 2), ['initialize', 'initialized']);
});
