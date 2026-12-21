'use strict';
// The Code view (desktop/code, formerly the Teknik Code editor), end to end in Chromium with the in-browser adapter (demo project, fake terminal):
// open folder, tree create/rename/delete, tabs, edit + save, search, terminal, AI edit with inline
// Accept/Reject per change (OpenAI-compatible and Anthropic), Ask mode, settings persistence.
// Also checks the LSP client against a fake language server over the same Transport the app uses, and the Teknik
// Core sign-in by device link with the conversation mirrored into a fake Core (one-app plan WP-D4).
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
const ED = path.join(__dirname, '..', 'desktop');
const CODE = path.join(ED, 'code');
const skip = !fs.existsSync(PW) || !fs.existsSync(CHROME) || !fs.existsSync(path.join(ED, 'node_modules', 'esbuild'));

const MOCK_SRC = fs.readFileSync(path.join(CODE, 'src', 'adapter-mock.js'), 'utf8');
const ORIGINAL = MOCK_SRC.match(/'src\/server\.js': "([^"]+)"/)[1].replace(/\\n/g, '\n');
// Project mode: the fake model edits util.js in two places and adds a new file.
const GREET = "import { titleCase } from './util.js';\n\nexport const greet = (name) => `Hello, ${titleCase(name)}`;\n";
// What the fake model proposes for src/server.js: one line changed, one line added (two separate changes).
const PROPOSED = ORIGINAL.replace("const port = Number(process.env.PORT || 3000);", "const port = Number(process.env.PORT || 8080);")
  .replace("  res.writeHead(404);", "  console.warn('unknown path', req.url);\n  res.writeHead(404);");

// Minimal OpenAI-compatible + Anthropic streaming provider for the edit flow (CORS open).
const seen = [];
// A fake Teknik Core next to the provider: device link, status, and the external conversation endpoints.
// It approves on the first poll: a pending answer is a 400, which the browser logs as a console error (the waiting
// path is covered in test/code-ai-history.test.js against a real Core).
const coreSeen = [];
function fakeCore(req, res, cors) {
  let body = ''; req.on('data', (c) => { body += c; });
  req.on('end', () => {
    const j = body ? JSON.parse(body) : null; coreSeen.push({ method: req.method, url: req.url, body: j, auth: req.headers.authorization || null });
    const send = (status, o) => { res.writeHead(status, { ...cors, 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    const here = `http://${req.headers.host}`;
    if (req.url === '/api/device/start') return send(201, { device_code: `tkd_${'a'.repeat(43)}`, user_code: 'WXYZ-2345', verify_url: `${here}/link`, verify_url_complete: `${here}/link?code=WXYZ-2345`, interval: 1, expires_in: 600 });
    if (req.url === '/api/device/token') {
      return send(200, { api_key: 'tk_linked', key_id: 'k1', name: j && 'Teknik Code view', scopes: ['chat', 'conversations', 'files', 'tools'], core: here, user: { name: 'owner' } });
    }
    if (req.headers.authorization !== 'Bearer tk_linked') return send(401, { error: { type: 'unauthorized', message: 'bad key', code: 401 } });
    if (req.url === '/api/status') return send(200, { version: 'test', features: { web_search: false } });
    if (req.method === 'PUT' && req.url.startsWith('/api/conversations/external/')) return send(201, { id: '0c0ffee0-0000-4000-8000-000000000001', source: j.source, meta: j.meta || {} });
    if (req.method === 'POST' && /^\/api\/conversations\/[^/]+\/import$/.test(req.url)) return send(200, { imported: j.messages.length });
    return send(404, { error: { type: 'not_found', message: 'not found', code: 404 } });
  });
}
function provider() {
  const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': 'GET, POST, PUT, OPTIONS' };
  return http.createServer((req, res) => {
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
    if (req.url.startsWith('/api/')) return fakeCore(req, res, cors);
    if (req.url.endsWith('/models')) { res.writeHead(200, { ...cors, 'content-type': 'application/json' }); return res.end(JSON.stringify({ data: [{ id: 'edit-model' }] })); }
    let body = ''; req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const j = JSON.parse(body); seen.push({ url: req.url, body: j, headers: req.headers });
      if (j.tools && j.tools.length && !req.url.includes('/messages')) return projectReply(j, res, cors);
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

// Scripted tool-calling model for Project mode (OpenAI streaming tool_calls format).
function projectReply(j, res, cors) {
  const done = j.messages.filter((m) => m.role === 'tool').length;
  const call = (i, id, name, args) => ({ index: i, id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
  let calls = []; let text = '';
  if (done === 0) { text = 'Let me look around first.'; calls = [call(0, 'c1', 'list_dir', { path: '.' }), call(1, 'c2', 'read_file', { path: 'src/util.js' }), call(2, 'c3', 'read_file', { path: '../outside.txt' })]; }
  else if (done === 3) {
    // build the edit from what read_file actually returned, like a real model would
    const read = j.messages.find((m) => m.role === 'tool' && m.tool_call_id === 'c2').content;
    const next = read.replace('String(s).toLowerCase()', 'String(s).trim().toLowerCase()') + '\nexport function titleCase(s) {\n  return String(s).replace(/\\b\\w/g, (c) => c.toUpperCase());\n}\n';
    calls = [call(0, 'c4', 'propose_edit', { path: 'src/util.js', content: next, summary: 'Trim input and add titleCase' }), call(1, 'c5', 'propose_edit', { path: 'src/greet.js', content: GREET, summary: 'New greet helper' })];
  }
  else text = 'I proposed changes to src/util.js and a new src/greet.js.';
  res.writeHead(200, { ...cors, 'content-type': 'text/event-stream' });
  if (text) res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`);
  for (const c of calls) {
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ ...c, function: { name: c.function.name, arguments: '' } }] } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: c.index, function: { arguments: c.function.arguments } }] } }] })}\n\n`);
  }
  res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: calls.length ? 'tool_calls' : 'stop' }] })}\n\n`);
  res.end('data: [DONE]\n\n');
}

let browser, page, web, prov, provUrl, webUrl, out;
const errors = [];
const listen = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));
const files = () => page.evaluate(() => Object.fromEntries(window.__teknik.adapter._files));
const shot = async (name) => { if (SHOTS) { fs.mkdirSync(SHOTS, { recursive: true }); await page.screenshot({ path: path.join(SHOTS, `${name}.png`) }); } };
const editorText = () => page.evaluate(() => window.__teknik.editor.text());

test.before(async () => {
  if (skip) return;
  // Build the Code view the way prepare-app does, into a temp folder so the test never touches desktop/dist.
  out = fs.mkdtempSync(path.join(require('os').tmpdir(), 'tk-code-'));
  execFileSync(process.execPath, [path.join(ED, 'scripts', 'build-code.mjs'), out], { cwd: ED });
  prov = provider(); provUrl = `http://127.0.0.1:${await listen(prov)}`;
  const probe = http.createServer(); const port = await listen(probe); await new Promise((r) => probe.close(r)); // a free port
  web = spawn(process.execPath, [path.join(ED, 'scripts', 'serve-code.mjs'), String(port), out], { stdio: 'pipe' });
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
test.after(async () => { if (browser) await browser.close(); if (web) web.kill(); if (prov) { prov.closeAllConnections(); prov.close(); } if (out) fs.rmSync(out, { recursive: true, force: true }); });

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

async function freshProject() {
  await page.evaluate((url) => {
    const s = JSON.parse(localStorage.getItem('teknik.code.settings'));
    s.ai = { ...s.ai, mode: 'own', preset: 'custom', kind: 'openai', baseUrl: `${url}/v1`, apiKey: '', model: 'edit-model' };
    localStorage.setItem('teknik.code.settings', JSON.stringify(s));
  }, provUrl);
  await page.reload();
  await page.click('#welcome-recent .recent');
  await page.waitForSelector('.tree-row[data-path="/demo/src"]');
}

test('git: changed files in the tree and the Git panel; diff, stage, commit, switch branch', { skip }, async () => {
  await freshProject();
  await page.click('.tree-row[data-path="/demo/src"]');
  await page.click('.tree-row[data-path="/demo/src/util.js"]');
  await page.click('.cm-content'); await page.keyboard.press('Control+End');
  await page.keyboard.type('\nexport const three = 3;');
  await page.keyboard.press('Control+s');
  await page.waitForSelector('.tree-row[data-path="/demo/src/util.js"] .git-badge.modified');
  assert.equal(await page.textContent('.tree-row[data-path="/demo/src/util.js"] .git-badge'), 'M');
  assert.equal(await page.locator('.tree-row[data-path="/demo/src"] .git-badge.dir').count(), 1, 'folder shows it contains changes');
  assert.equal(await page.textContent('#git-count'), '1');
  await page.keyboard.press('Control+Shift+G');
  await page.waitForSelector('#git .git-row[data-path="src/util.js"]');
  assert.match(await page.textContent('#st-branch'), /main \(1 changed\)/);
  await page.click('#git .git-row[data-path="src/util.js"] .git-file');
  await page.waitForSelector('#diff-bar:not([hidden])');
  assert.match(await page.textContent('#diff-text'), /src\/util\.js since the last commit \(1 change\)/);
  assert.ok(await page.locator('.cm-changedLine, .cm-insertedLine').count() > 0, 'inserted line is highlighted');
  assert.equal(await page.locator('#review-bar[hidden]').count(), 1, 'a diff is not an AI review');
  await shot('06-git-diff');
  await page.click('#diff-close');
  await page.waitForSelector('#diff-bar[hidden]', { state: 'attached' });
  await page.click('#git .git-row[data-path="src/util.js"] [aria-label="Stage src/util.js"]');
  await page.waitForSelector('#git .git-row[data-staged="1"][data-path="src/util.js"]');
  await page.fill('.git-msg', 'Add three');
  await page.keyboard.press('Control+Enter');
  await page.waitForFunction(() => document.querySelector('#git .git-subject') && document.querySelector('#git .git-subject').textContent === 'Add three');
  assert.equal(await page.locator('#git .git-row').count(), 0, 'nothing left to commit');
  assert.equal(await page.locator('.tree-row[data-path="/demo/src/util.js"] .git-badge').count(), 0);
  await page.selectOption('.git-branch', 'feature/login');
  await page.waitForFunction(() => document.getElementById('st-branch').textContent === 'feature/login');
});

test('project AI: reads the project, proposes edits to two files; review one, accept the other', { skip }, async () => {
  await page.click('.side-tab[data-side="files"]');
  const utilBefore = (await files())['/demo/src/util.js'];
  await page.click('.seg:has-text("Project")');
  await page.fill('.ai-input', 'Trim slugify input, add titleCase and a greet helper');
  await page.keyboard.press('Enter');
  await page.waitForSelector('.proposals .prop-row[data-path="src/greet.js"]');
  const steps = await page.locator('.ai-step').allTextContents();
  assert.deepEqual(steps.slice(0, 3), ['Listed .', 'Read src/util.js', 'Read ../outside.txt (failed)']);
  const req = seen.filter((r) => r.body.tools).at(-1).body;
  assert.ok(req.tools.some((t) => t.function.name === 'propose_edit'), 'tools are offered');
  assert.equal(req.messages.filter((m) => m.role === 'tool').length, 5, 'all tool results went back to the model');
  assert.ok(req.messages.some((m) => m.role === 'tool' && /outside the project/.test(m.content)), 'escape refused');
  assert.equal((await files())['/demo/src/util.js'], utilBefore, 'nothing written before review');
  assert.ok(!('/demo/src/greet.js' in (await files())));
  assert.match(await page.textContent('.prop-row[data-path="src/greet.js"]'), /new/);
  await shot('07-project-proposals');
  // review util.js change by change
  await page.click('.prop-row[data-path="src/util.js"] .btn:has-text("Review")');
  await page.waitForSelector('#review-bar:not([hidden])');
  assert.match(await page.textContent('#review-text'), /2 changes to review/);
  await page.locator('.cm-chunkButtons button[name="accept"]').first().click();
  await page.locator('.cm-chunkButtons button[name="reject"]').first().click();
  await page.waitForSelector('.prop-row[data-path="src/util.js"].partial');
  await page.waitForFunction(() => /trim\(\)/.test(window.__teknik.adapter._files.get('/demo/src/util.js')));
  const util = (await files())['/demo/src/util.js'];
  assert.match(util, /trim\(\)\.toLowerCase/, 'accepted change saved'); assert.doesNotMatch(util, /titleCase/, 'rejected change dropped');
  // accept the new file without a line-by-line review
  await page.click('.prop-row[data-path="src/greet.js"] .btn.primary:has-text("Accept")');
  await page.waitForSelector('.prop-row[data-path="src/greet.js"].accepted');
  assert.equal((await files())['/demo/src/greet.js'], GREET);
  await page.waitForSelector('.tree-row[data-path="/demo/src/greet.js"]');
  assert.equal(await page.locator('.prop-row .btn:has-text("Review")').count(), 0, 'all proposals handled');
});

test('command palette, quick open and the shortcuts list', { skip }, async () => {
  await page.keyboard.press('Control+Shift+P');
  await page.waitForSelector('.pal-input');
  await page.keyboard.type('wrap');
  assert.match(await page.textContent('.pal-item.sel'), /Toggle word wrap/);
  await page.keyboard.press('Enter');
  await page.waitForSelector('.pal-overlay', { state: 'detached' });
  assert.equal(await page.evaluate(() => window.__teknik.settings().editor.wrap), true);
  assert.equal(await page.locator('.cm-lineWrapping').count(), 1);
  await page.keyboard.press('Control+p');
  await page.waitForSelector('.pal-input');
  await page.keyboard.type('repy');
  assert.match(await page.textContent('.pal-item.sel'), /tools\/report\.py/);
  await shot('08-quick-open');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.querySelector('.tab.active .tab-name').textContent === 'report.py');
  // RD3: Ctrl+K is Search everything (as in the chat); the shortcuts list moved to Ctrl+/ and the palette.
  await page.keyboard.press('Control+k');
  await page.waitForSelector('.pal-input[placeholder^="Search everything"]');
  await page.keyboard.type('report.py');
  assert.match(await page.textContent('.pal-item.sel'), /tools\/report\.py\s*File/);
  await page.keyboard.press('Escape');
  await page.waitForSelector('.pal-overlay', { state: 'detached' });
  await page.keyboard.press('Control+/');
  await page.waitForSelector('.dlg.shortcuts');
  const keys = await page.textContent('.dlg.shortcuts');
  for (const k of ['Ctrl+P', 'Ctrl+Shift+P', 'Ctrl+Shift+G', 'Go to file', 'Show source control']) assert.ok(keys.includes(k), k);
  await page.keyboard.press('Escape');
  await page.waitForSelector('.dlg.shortcuts', { state: 'detached' });
});

test('settings: tab size, tabs vs spaces, save automatically', { skip }, async () => {
  await page.click('#btn-settings');
  await page.selectOption('select[name="tabSize"]', '4');
  await page.selectOption('select[name="insertSpaces"]', 'tabs');
  await page.selectOption('select[name="autosave"]', 'delay');
  await page.click('.dlg .btn.primary:has-text("Save")');
  assert.deepEqual(await page.evaluate(() => [window.__teknik.editor.view.state.tabSize, window.__teknik.editor.prefs.insertSpaces]), [4, false]);
  await page.click('.tree-row[data-path="/demo/src/styles.css"]');
  await page.click('.cm-content'); await page.keyboard.press('Control+End');
  await page.keyboard.type('\n/* auto */');
  await page.waitForFunction(() => /auto/.test(window.__teknik.adapter._files.get('/demo/src/styles.css')), null, { timeout: 5000 });
  assert.equal(await page.locator('.tab.active.dirty').count(), 0, 'saved without Ctrl+S');
  await page.click('#btn-settings');
  await page.selectOption('select[name="autosave"]', 'off');
  await page.click('.dlg .btn.primary:has-text("Save")');
});

test('a 50,000-line file opens and edits smoothly (large-file mode)', { skip }, async () => {
  const perf = await page.evaluate(async () => {
    const T = window.__teknik;
    const lines = []; for (let i = 0; i < 50000; i++) lines.push(`export const value${i} = { id: ${i}, name: 'item ${i}', tags: ['a', 'b'], ok: ${i % 2 === 0} };`);
    T.adapter._files.set('/demo/big.js', lines.join('\n') + '\n');
    const frame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    let t = performance.now(); await T.openFile('/demo/big.js'); await frame(); const open = performance.now() - t;
    const v = T.editor.view;
    t = performance.now(); v.scrollDOM.scrollTop = v.scrollDOM.scrollHeight; await frame(); const scrollEnd = performance.now() - t;
    t = performance.now(); T.editor.goto(25000); await frame(); const jumpMiddle = performance.now() - t;
    const n = 200; t = performance.now();
    for (let i = 0; i < n; i++) { const pos = v.state.selection.main.head; v.dispatch({ changes: { from: pos, insert: 'x' }, selection: { anchor: pos + 1 }, userEvent: 'input.type' }); v.coordsAtPos(pos); }
    await frame(); const perKey = (performance.now() - t) / n;
    return { chars: v.state.doc.length, lines: v.state.doc.lines, open, scrollEnd, jumpMiddle, perKey, large: T.editor.isLarge() };
  });
  console.log(`# large file: ${perf.lines} lines, ${(perf.chars / 1e6).toFixed(1)} MB; open ${perf.open.toFixed(0)} ms, scroll to end ${perf.scrollEnd.toFixed(0)} ms, jump to middle ${perf.jumpMiddle.toFixed(0)} ms, ${perf.perKey.toFixed(2)} ms per keystroke`);
  assert.equal(perf.large, 'plain', 'a multi-MB file also drops syntax highlighting');
  assert.equal(await page.locator('#st-large:not([hidden])').count(), 1, 'status bar says large file mode');
  assert.ok(perf.open < 2500, `open ${perf.open}`);
  assert.ok(perf.scrollEnd < 600, `scroll ${perf.scrollEnd}`);
  assert.ok(perf.perKey < 10, `per keystroke ${perf.perKey}`);
  const t0 = Date.now(); await page.keyboard.type('typed'); const typed = Date.now() - t0;
  assert.ok(typed < 1500, `real typing took ${typed} ms`);
  await page.evaluate(() => window.__teknik.editor.close('/demo/big.js', { force: true }));
  // long but under 2 MB: large-file mode keeps syntax highlighting
  const mid = await page.evaluate(async () => {
    const T = window.__teknik; const lines = []; for (let i = 0; i < 35000; i++) lines.push(`let v${i} = ${i};`);
    T.adapter._files.set('/demo/long.js', lines.join('\n')); await T.openFile('/demo/long.js');
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const r = { mode: T.editor.isLarge(), highlighted: document.querySelectorAll('.cm-content span').length > 10 };
    await T.editor.close('/demo/long.js', { force: true }); return r;
  });
  assert.deepEqual(mid, { mode: 'large', highlighted: true });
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
  assert.equal(await page.inputValue('input[name="coreUrl"]'), '', 'no Core address is filled in for the user');
  await page.fill('input[name="coreUrl"]', 'https://core.example.com');
  await page.click('.key-box summary'); // pasting a key is the fallback for a Core that cannot link devices
  await page.fill('input[name="coreKey"]', 'tk_test');
  await page.click('.dlg .btn.primary:has-text("Save")');
  assert.equal(await page.getAttribute('html', 'data-theme'), 'light');
  const s = await page.evaluate(() => JSON.parse(localStorage.getItem('teknik.code.settings')));
  assert.equal(s.ai.mode, 'core'); assert.equal(s.ai.coreKey, undefined, 'a pasted key is kept by the app, not in localStorage');
  assert.ok(!(await page.evaluate(() => Object.values(localStorage).some((v) => v.includes('tk_test')))), 'no key anywhere in localStorage');
  assert.match(await page.textContent('#st-ai'), /Teknik Core, coder/);
  await shot('05-light');
});

test('Teknik Core: sign in by device link, then the conversation is saved to the Core as a Code conversation', { skip }, async () => {
  await page.click('#btn-settings');
  await page.waitForSelector('.dlg.settings');
  await page.fill('input[name="coreUrl"]', provUrl);
  assert.match(await page.textContent('.core-status'), /not to this address/);
  await page.click('.dlg button:has-text("Sign in")');
  await page.waitForFunction(() => document.querySelector('.link-code').textContent === 'WXYZ-2345');
  assert.equal(await page.getAttribute('.link-box a', 'href'), `${provUrl}/link?code=WXYZ-2345`);
  await shot('06-device-link');
  await page.waitForFunction(() => /Signed in as owner/.test(document.querySelector('.core-status').textContent), null, { timeout: 15000 });
  const start = coreSeen.find((r) => r.url === '/api/device/start');
  assert.equal(start.body.client, 'code'); assert.deepEqual(start.body.scopes, ['chat', 'conversations', 'files', 'tools']); assert.match(start.body.name, /^Teknik Code view/);
  await page.click('.dlg .btn.primary:has-text("Save")');
  assert.match(await page.textContent('#st-ai'), /Teknik Core, coder/);
  assert.ok(!(await page.evaluate(() => Object.values(localStorage).some((v) => v.includes('tk_linked')))), 'the linked key is not in localStorage');
  await page.click('.seg:has-text("Ask")');
  await page.click('#mode-chat'); // the conversations are in Chat
  await page.click('#ps-conv-new'); // RD3: the project sidebar's New conversation
  const n = await page.locator('.ai-msg.assistant').count();
  await page.fill('.ai-input', 'What does this file do?');
  await page.keyboard.press('Enter');
  await page.waitForFunction((k) => document.querySelectorAll('.ai-msg.assistant:not(.streaming)').length > k, n);
  assert.equal(seen.at(-1).headers.authorization, 'Bearer tk_linked');
  assert.match(seen.at(-1).url, /^\/v1\/chat\/completions/);
  const put = await (async () => { for (let i = 0; i < 50; i++) { const r = coreSeen.find((x) => x.method === 'PUT'); if (r && coreSeen.some((x) => x.url.endsWith('/import'))) return r; await page.waitForTimeout(50); } return null; })();
  assert.ok(put, 'the conversation was sent to the Core');
  assert.match(decodeURIComponent(put.url), /\/api\/conversations\/external\/editor:[0-9a-f-]{36}$/);
  assert.equal(put.body.source, 'editor'); assert.deepEqual(put.body.meta, { folder: '/demo' }); assert.equal(put.body.title, 'What does this file do?');
  const imp = coreSeen.find((x) => x.url.endsWith('/import'));
  const conv = decodeURIComponent(put.url).split('editor:')[1];
  assert.deepEqual(imp.body.messages.map((m) => [m.external_id, m.role]), [[`ed:${conv}:1`, 'user'], [`ed:${conv}:2`, 'assistant']]);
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
