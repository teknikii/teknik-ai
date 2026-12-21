'use strict';
// The Code view's coding agent panel (desktop/code/src/agent) in Chromium, against a fake `opencode serve` that
// replays an event stream recorded from real OpenCode 2.6.4 (test/fixtures/fake-opencode-agent.js). The mock
// adapter's agent stands in for the Rust process manager (src-tauri/src/code/agent.rs).
//
// Covers: OpenCode missing, the size shown and installed only after "Install OpenCode"; the server started with the
// config from the AI setup and the key in its environment only; a request that creates a file (diff card), asks
// before a command (Allow once), runs it (output card) and answers; the file shows in the tree; a follow-up continues
// the same session and edits the file, and the open tab is refreshed (no rewriting of the earlier answer); Plan mode
// switches to OpenCode's plan agent; the conversation is saved to Teknik's chat history; a reload reopens the session.
// Skips if playwright-core or Chromium is missing.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const fs = require('fs');
const os = require('os');
const http = require('http');
const { spawn, execFileSync } = require('child_process');

const PW = process.env.PLAYWRIGHT_CORE || '/tmp/claude-1001/-srv/3a895e85-f957-5a6e-a91d-0afd13916c91/scratchpad/appvendor/node_modules/playwright-core';
const CHROME = process.env.CHROMIUM || '/usr/bin/chromium';
const SHOTS = process.env.AGENT_SHOTS || '';
const ED = path.join(__dirname, '..', 'desktop');
const skip = !fs.existsSync(PW) || !fs.existsSync(CHROME) || !fs.existsSync(path.join(ED, 'node_modules', 'esbuild'));

let browser, page, web, fake, out, webUrl;
const errors = [];
const listen = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));
const shot = async (name) => { if (SHOTS) { fs.mkdirSync(SHOTS, { recursive: true }); await page.screenshot({ path: path.join(SHOTS, `${name}.png`) }); } };
const panel = '#ai .agent-panel';
const mockWrite = (p, text) => page.evaluate(async ([p, text]) => {
  const a = window.__teknik.adapter;
  if (!a._files.has(p)) await a.createFile(p.slice(0, p.lastIndexOf('/')), p.slice(p.lastIndexOf('/') + 1));
  await a.writeFile(p, text);
}, [p, text]);

test.before(async () => {
  if (skip) return;
  out = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-agent-'));
  execFileSync(process.execPath, [path.join(ED, 'scripts', 'build-code.mjs'), out], { cwd: ED });
  fake = await require('./fixtures/fake-opencode-agent').start();
  const probe = http.createServer(); const port = await listen(probe); await new Promise((r) => probe.close(r));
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
    if (!localStorage.getItem('teknik.code.settings')) localStorage.setItem('teknik.code.settings', JSON.stringify({ ai: { mode: 'own', preset: 'openai', kind: 'openai', baseUrl: 'https://api.example.com/v1', apiKey: 'sk-own-test', model: 'gpt-test' } }));
    if (!localStorage.getItem('teknik.code.agentMock')) localStorage.setItem('teknik.code.agentMock', JSON.stringify({ url, installed: false }));
  }, fake.url);
  await page.goto(webUrl);
  await page.click('#welcome-open');
  await page.waitForSelector('.tree-row[data-path="/demo/src"]');
}, { timeout: 90000 });
test.after(async () => {
  if (browser) await browser.close();
  if (web) web.kill();
  if (fake) { for (const c of fake.clients) c.destroy(); fake.server.closeAllConnections(); fake.server.close(); }
  if (out) fs.rmSync(out, { recursive: true, force: true });
});

test('OpenCode is installed only after a yes, with the size shown first', { skip, timeout: 45000 }, async () => {
  const card = page.locator(`${panel} .agent-card.setup`);
  await card.waitFor();
  await page.waitForFunction(() => /87 MB \(258 MB on disk\)/.test(document.querySelector('#ai .agent-card.setup').textContent));
  assert.match(await card.textContent(), /OpenCode 2\.6\.4, the same engine as the teknik code command/);
  assert.strictEqual(fake.seen.starts.length, 0, 'nothing starts before the yes');
  await shot('01-install');
  await page.click(`${panel} .agent-card.setup .btn:has-text("Install OpenCode")`);
  await page.waitForFunction(() => !document.querySelector('#ai .agent-card.setup'));
  await page.waitForSelector(`${panel} .agent-hint`);
  assert.strictEqual(fake.seen.starts.length, 1);
});

test('the server gets the provider config, and the key only in its environment', { skip, timeout: 45000 }, async () => {
  const s = fake.seen.starts[0];
  assert.strictEqual(s.folder, '/demo');
  assert.ok(s.password.length >= 24, 'a random password');
  assert.deepStrictEqual(s.env, { TEKNIK_PROVIDER_KEY: 'sk-own-test' });
  assert.ok(!JSON.stringify(s.config).includes('sk-own-test'), 'the key is not in the config');
  assert.strictEqual(s.config.model, 'teknik-own/gpt-test');
  assert.strictEqual(s.config.providers['teknik-own'].settings.baseURL, 'https://api.example.com/v1');
  assert.strictEqual(s.config.providers['teknik-own'].settings.apiKey, '{env:TEKNIK_PROVIDER_KEY}');
  // Permission modes: OpenCode asks before edits, commands, fetches and outside folders; the panel answers by the mode.
  const { opencodeRules } = await import('../packages/permissions/index.js');
  assert.deepStrictEqual(s.config.permissions, opencodeRules('auto'));
  assert.ok(s.config.permissions.some((r) => r.action === 'edit' && r.resource === '*' && r.effect === 'ask'));
  assert.ok(fake.seen.auth.every(Boolean), 'every call used the password');
  assert.ok(fake.seen.calls.every((c) => c.dir === '/demo'), 'every call names the folder');
});

test('a request creates a file, asks before a command, runs it and answers', { skip, timeout: 45000 }, async () => {
  // OpenCode writes the file on disk before it reports the write; the mock adapter's files stand in for the disk.
  await mockWrite('/demo/hello.js', 'console.log(1)\n');
  assert.strictEqual(await page.locator('.tree-row[data-path="/demo/hello.js"]').count(), 0);
  await page.fill(`${panel} .ai-input`, 'create hello.js with console.log(1) and run node hello.js');
  await page.keyboard.press('Enter');
  const perm = page.locator(`${panel} .agent-card.permission`);
  await perm.waitFor();
  assert.match(await perm.textContent(), /The agent wants to run a command/);
  assert.match(await perm.locator('.agent-resource').textContent(), /^node hello\.js$/);
  assert.deepStrictEqual(fake.seen.agents, ['build']);
  // The write card: a new file with its content as the diff.
  const write = page.locator(`${panel} .agent-tool[data-tool="write"]`);
  assert.match(await write.locator('.agent-tool-head').textContent(), /Wrote\s*hello\.js.*new.*\+1.*-0/);
  assert.strictEqual(await write.locator('.dl.add').textContent(), '+console.log(1)');
  assert.ok(await page.locator(`${panel} button[aria-label="Stop"]`).isVisible(), 'Stop while the agent works');
  await shot('02-permission');
  // RD3: the one approval card (as in Hands-on, live sessions and Waiting for you), with the keys on it.
  assert.deepStrictEqual((await perm.locator('.ap-card .ap-btn').allTextContents()).map((t) => t.replace(/\s+/g, ' ').trim()), ['Allow onceEnter', 'Always allow here', 'RefuseEsc']);
  assert.strictEqual(await perm.locator('.ap-card').getAttribute('data-state'), 'waiting');
  await perm.locator('.btn:has-text("Allow once")').click();
  await page.waitForFunction(() => [...document.querySelectorAll('#ai .ai-msg.assistant')].some((n) => /Created hello\.js and ran node hello\.js\./.test(n.textContent)));
  assert.deepStrictEqual(fake.seen.replies.map((r) => r.decision), ['once']);
  assert.match(await perm.textContent(), /Allowed once/);
  assert.strictEqual(await perm.locator('.ap-card').getAttribute('data-state'), 'done');
  const shell = page.locator(`${panel} .agent-tool[data-tool="shell"]`);
  assert.match(await shell.locator('.agent-tool-head').textContent(), /Ran\s*node hello\.js/);
  assert.strictEqual((await shell.locator('.agent-output').textContent()).trim(), '1');
  await page.waitForSelector(`${panel} button[aria-label="Send"]`); // Send again once it is done
  await page.waitForSelector('.tree-row[data-path="/demo/hello.js"]');
  await shot('03-done');
});

test('a follow-up continues the session and the open tab shows the edit', { skip, timeout: 45000 }, async () => {
  await page.click('.tree-row[data-path="/demo/hello.js"]');
  await page.waitForFunction(() => window.__teknik.editor.text() === 'console.log(1)\n');
  await mockWrite('/demo/hello.js', 'console.log(2)\n'); // what OpenCode's edit leaves on disk
  await page.fill(`${panel} .ai-input`, 'change 1 to 2 in hello.js');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => [...document.querySelectorAll('#ai .ai-msg.assistant')].some((n) => /Changed 1 to 2 in hello\.js\./.test(n.textContent)));
  await page.waitForFunction(() => window.__teknik.editor.text() === 'console.log(2)\n');
  assert.ok(!(await page.locator('.tab.active.dirty').count()), 'the refreshed tab is not dirty');
  // RD3: the changes are marked in place, and the review bar names the conversation that made them (this one created
  // the file, then changed it: both show until kept). Keep (Ctrl+Enter) leaves the file as the agent wrote it.
  await page.waitForSelector('#review-bar.agent:not([hidden])');
  const title = (await page.textContent('#crumb-conv')).trim();
  assert.ok(title && title !== 'New conversation', 'the conversation has its title in the title bar');
  assert.strictEqual((await page.textContent('#review-text')).trim(), `Created in ${title}. Review it in place.`);
  assert.match(await page.textContent('#review-accept'), /^Keep/);
  assert.strictEqual(await page.textContent('#review-reject'), 'Undo');
  await page.keyboard.press('Control+Enter');
  await page.waitForSelector('#review-bar[hidden]', { state: 'attached' });
  assert.strictEqual(await page.evaluate(() => window.__teknik.editor.text()), 'console.log(2)\n');
  const edit = page.locator(`${panel} .agent-tool[data-tool="edit"]`);
  assert.deepStrictEqual(await edit.locator('.dl.add, .dl.del').allTextContents(), ['-console.log(1)', '+console.log(2)']);
  // Same session, both answers kept, in order.
  assert.strictEqual(fake.seen.calls.filter((c) => c.method === 'POST' && c.path === '/api/session').length, 1);
  assert.deepStrictEqual(fake.seen.prompts, ['create hello.js with console.log(1) and run node hello.js', 'change 1 to 2 in hello.js']);
  const texts = await page.locator(`${panel} .ai-msg`).allTextContents();
  assert.deepStrictEqual(texts.map((t) => t.trim()), ['create hello.js with console.log(1) and run node hello.js', 'Created hello.js and ran node hello.js.', 'change 1 to 2 in hello.js', 'Changed 1 to 2 in hello.js.']);
  await shot('04-follow-up');
});

test('Plan mode uses OpenCode\'s read-only plan agent', { skip, timeout: 45000 }, async () => {
  await page.click(`${panel} [data-testid="permission-chip"]`);
  await page.click(`${panel} .pm-menu .pm-item[data-mode="plan"]`);
  await page.fill(`${panel} .ai-input`, 'what does hello.js do');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => [...document.querySelectorAll('#ai .ai-msg.assistant')].some((n) => /It prints a number\./.test(n.textContent)));
  assert.deepStrictEqual(fake.seen.agents, ['build', 'plan']);
  await page.click(`${panel} [data-testid="permission-chip"]`);
  await page.click(`${panel} .pm-menu .pm-item[data-mode="auto"]`);
});

test('the conversation is saved to Teknik\'s chat history', { skip, timeout: 45000 }, async () => {
  // Saved when each run ends (the last one may still be on its way).
  const read = () => page.evaluate(() => new Promise((resolve, reject) => {
    const req = indexedDB.open('teknik-local');
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('messages')) { db.close(); return resolve({ convs: [], msgs: [] }); }
      const t = db.transaction(['conversations', 'messages'], 'readonly');
      const c = t.objectStore('conversations').getAll(); const m = t.objectStore('messages').getAll();
      t.oncomplete = () => { db.close(); resolve({ convs: c.result, msgs: m.result }); };
    };
  }));
  let conv = await read();
  for (let i = 0; i < 50 && conv.msgs.length < 11; i++) { await new Promise((r) => setTimeout(r, 100)); conv = await read(); }
  const c = conv.convs.find((x) => x.source === 'editor');
  assert.ok(c, 'a Code conversation');
  assert.deepStrictEqual(c.meta, { folder: '/demo' });
  assert.strictEqual(c.title, 'create hello.js with console.log(1) and run node hello.js');
  const mine = conv.msgs.filter((m) => m.conversation_id === c.id);
  assert.deepStrictEqual(mine.map((m) => m.role), ['user', 'assistant', 'tool', 'tool', 'assistant', 'user', 'assistant', 'tool', 'assistant', 'user', 'assistant']);
  assert.strictEqual(new Set(mine.map((m) => m.external_id)).size, mine.length, 'no message saved twice');
});

test('a reload opens the same session again', { skip, timeout: 45000 }, async () => {
  await page.reload();
  await page.click('#welcome-open').catch(() => {});
  await page.waitForSelector(`${panel} .agent-tool[data-tool="edit"]`);
  const tools = await page.locator(`${panel} .agent-tool`).evaluateAll((n) => n.map((x) => x.dataset.tool));
  assert.deepStrictEqual(tools, ['write', 'shell', 'edit']);
  assert.match(await page.locator(`${panel} .agent-sessions`).inputValue(), /^ses_/);
  assert.strictEqual(fake.seen.starts.length, 2, 'started again for the reloaded window');
  assert.deepStrictEqual(errors.filter((e) => !/favicon/.test(e)), []);
});

// RD3: the project page around the agent. The sidebar lists the session as the project's conversation, a tool card
// opens the file it touched beside the conversation, a command card opens the AI terminal at that command (named for
// its conversation), Ctrl+L quotes the editor selection into the next message, and the file menu lists the
// conversations that changed a file.
test('the project page: sidebar conversation, tool links, AI terminal, Ctrl+L quote, file menu', { skip, timeout: 60000 }, async () => {
  await page.click('#mode-chat'); // the project's conversations are in Chat
  const cur = page.locator('#ps-convs .ps-conv.cur');
  await cur.waitFor();
  assert.match(await cur.getAttribute('data-session'), /^ses_/);
  const title = (await cur.textContent()).trim();
  assert.strictEqual((await page.textContent('#crumb-conv')).trim(), title);
  assert.strictEqual(await page.textContent('#crumb-project'), 'demo');
  // The write card's file: from Chat it switches to Code, the conversation in the AI dock beside it.
  assert.strictEqual(await page.getAttribute('#split', 'data-editor'), '0', 'Chat has no editor');
  await mockWrite('/demo/hello.js', 'console.log(2)\n');
  await page.click(`${panel} .agent-tool[data-tool="write"] .agent-link`);
  await page.waitForSelector('#split[data-editor="1"]');
  await page.waitForFunction(() => document.querySelector('.tab.active .tab-name')?.textContent === 'hello.js');
  // The command card: the AI terminal, at that command, with the conversation that ran it.
  await page.click(`${panel} .agent-tool[data-tool="shell"] .agent-go`);
  await page.waitForSelector('#ai-terminal:not([hidden]) .ait-run');
  assert.strictEqual(await page.getAttribute('#term-tab-ai', 'aria-selected'), 'true');
  assert.strictEqual(await page.textContent('#ai-terminal .ait-who'), `The AI ran this for "${title}".`);
  assert.match(await page.textContent('#ai-terminal .ait-cmd'), /node hello\.js$/);
  await shot('05-project');
  await page.click('#mode-chat');
  assert.strictEqual(await page.getAttribute('#split', 'data-editor'), '0');
  await page.click('#mode-code');
  assert.strictEqual(await page.getAttribute('#split', 'data-editor'), '1');
  // Ctrl+L: the selection goes into the next message as a quote, and the message shows where it came from.
  await page.click('.cm-content');
  await page.keyboard.press('Control+a');
  await page.keyboard.press('Control+l');
  await page.waitForSelector(`${panel} .ai-quote-chip`);
  assert.strictEqual((await page.textContent(`${panel} .ai-quote-chip`)).trim(), 'hello.js 1');
  assert.ok(await page.evaluate(() => document.activeElement.classList.contains('ai-input')), 'the message box has the focus');
  await page.keyboard.type('why 2?');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.querySelector('#ai .ai-msg.user.quoted .ai-quote-head'));
  assert.strictEqual(fake.seen.prompts.at(-1), '[hello.js, line 1]\n```\nconsole.log(2)\n```\n\nwhy 2?');
  assert.strictEqual((await page.textContent('#ai .ai-msg.user.quoted .ai-quote-head')).trim(), 'hello.js, line 1');
  assert.strictEqual((await page.textContent('#ai .ai-msg.user.quoted .ai-quote-text')).trim(), 'why 2?');
  assert.strictEqual(await page.locator(`${panel} .ai-quote-chip`).count(), 0, 'the quote went with the message');
  // The file menu: the conversations that changed the file, and asking about it.
  await page.click('.tree-row[data-path="/demo/hello.js"]', { button: 'right' });
  const items = await page.locator('.menu .menu-item').allTextContents();
  assert.deepStrictEqual(items.slice(0, 3), ['Ask about this file', 'Add to the conversation', 'Conversations that changed it (1)']);
  await page.click('.menu-item:has-text("Ask about this file")');
  assert.match(await page.inputValue(`${panel} .ai-input`), /^About hello\.js: /);
  await page.fill(`${panel} .ai-input`, '');
  assert.deepStrictEqual(errors.filter((e) => !/favicon/.test(e)), []);
});

