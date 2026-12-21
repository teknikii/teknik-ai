'use strict';
// Phase 4 in the real app (Chromium): Projects, Settings > Tools (MCP server + plugin), plugin quick prompts,
// an MCP tool approval in chat, then Projects in local "own AI" mode. Real Core + fake home PC.
// Skips if playwright-core or Chromium is missing. Screenshots when SHOTS=<dir>.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const fs = require('fs');
const os = require('os');
const http = require('http');
const crypto = require('crypto');
const { spawn } = require('child_process');
const WebSocket = require('ws');

const PW = process.env.PLAYWRIGHT_CORE || '/tmp/claude-1001/-srv/3a895e85-f957-5a6e-a91d-0afd13916c91/scratchpad/appvendor/node_modules/playwright-core';
const CHROME = process.env.CHROMIUM || '/usr/bin/chromium';
const SHOTS = process.env.SHOTS || '';
const have = fs.existsSync(PW) && fs.existsSync(CHROME);

const envFile = fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8');
process.env.DATABASE_URL = envFile.match(/DATABASE_URL=(.*)/)[1].replace(/\/teknik_ai$/, '/teknik_ai_test_p4');
process.env.NODE_ENV = 'test';
process.env.TEKNIK_SECRET_KEY = crypto.randomBytes(32).toString('base64');
process.env.TEKNIK_FILES_DIR = path.join(os.tmpdir(), `teknik-files-p4app-${process.pid}`);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const listen = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-p4app-'));
const seen = { model: [] };

function reply(body) {
  seen.model.push(body);
  const last = body.messages.at(-1);
  if (last.role === 'tool') return { text: `Done: ${String(last.content).slice(0, 60)}` };
  const u = [...body.messages].reverse().find((m) => m.role === 'user');
  const t = typeof u.content === 'string' ? u.content : u.content.filter((p) => p.type === 'text').map((p) => p.text).join(' ');
  if (t.startsWith('mcp http')) return { tool: { id: `call_${seen.model.length}`, name: 'mcp__http-tools__echo', args: JSON.stringify({ text: 'from the app' }) } };
  return { text: `Hello there. You said: ${t}` };
}
function sse(r) {
  const ev = r.tool
    ? [{ choices: [{ delta: { tool_calls: [{ index: 0, id: r.tool.id, type: 'function', function: { name: r.tool.name, arguments: r.tool.args } }] } }] }]
    : [{ choices: [{ delta: { content: r.text } }] }];
  return ev.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('') + 'data: [DONE]\n\n';
}

test('phase 4 in the app', { skip: !have && 'playwright-core or chromium missing' }, async (t) => {
  const db = require('../core/db');
  const auth = require('../core/auth');
  const tools = require('../core/tools');
  const { createServer } = require('../core/server');
  const converter = require('../plugins/examples/unit-converter/server.js');
  const { chromium } = require(PW);

  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await db.migrate();
  tools._setSearchOk(false);
  await auth.setPassword('owner', 'phase4-app-password');
  const key = await auth.createApiKey('owner', 'test');
  const core = createServer(); const base = `http://127.0.0.1:${await listen(core)}`;
  const api = async (method, p, body) => (await fetch(base + p, { method, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body) })).json();

  // fake home PC: the model
  const token = await auth.createNodeToken('fake-pc');
  const ws = new WebSocket(base.replace('http', 'ws') + '/node/connect', { headers: { authorization: `Bearer ${token}` } });
  await new Promise((r) => ws.on('open', r));
  ws.send(JSON.stringify({ t: 'hello', name: 'home-pc', version: 'test', models: ['main'], capabilities: { tools: [], workspace: TMP, sandbox: 'bwrap', mcp: true } }));
  ws.on('message', (raw) => {
    const m = JSON.parse(raw); if (m.t !== 'req') return;
    const out = sse(reply(JSON.parse(Buffer.from(m.body, 'base64'))));
    ws.send(JSON.stringify({ t: 'head', id: m.id, status: 200, headers: { 'content-type': 'text/event-stream' } }));
    ws.send(JSON.stringify({ t: 'chunk', id: m.id, data: Buffer.from(out).toString('base64') }));
    ws.send(JSON.stringify({ t: 'end', id: m.id }));
  });

  // an MCP server over HTTP
  const mcpSrv = http.createServer((req, res) => {
    let raw = ''; req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      if (req.method !== 'POST') { res.writeHead(200); return res.end(); }
      const m = JSON.parse(raw);
      if (m.id === undefined) { res.writeHead(202); return res.end(); }
      const result = m.method === 'initialize' ? { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'mock', version: '1' } }
        : m.method === 'tools/list' ? { tools: [{ name: 'echo', description: 'Echo text back', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } }] }
          : { content: [{ type: 'text', text: `echo: ${m.params.arguments.text}` }] };
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }));
    });
  });
  const mcpUrl = `http://127.0.0.1:${await listen(mcpSrv)}/mcp`;
  const convPort = await listen(converter.server);
  const plugDir = path.join(TMP, 'unit-converter'); fs.mkdirSync(plugDir);
  const man = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'plugins/examples/unit-converter/teknik-plugin.json'), 'utf8'));
  man.base_url = `http://127.0.0.1:${convPort}/`;
  fs.writeFileSync(path.join(plugDir, 'teknik-plugin.json'), JSON.stringify(man));

  const browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
  const procs = [];
  t.after(async () => {
    await browser.close(); procs.forEach((p) => p.kill()); ws.close();
    await require('../core/mcp/manager').closeAll();
    core.closeAllConnections?.(); core.close(); mcpSrv.close(); converter.server.close();
    await db.pool.end(); fs.rmSync(TMP, { recursive: true, force: true });
  });
  const errors = [];
  async function newPage(opts = {}) {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: SHOTS ? 2 : 1, colorScheme: 'dark', ...opts });
    const page = await ctx.newPage();
    page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
    page.on('console', (m) => { if (m.type() === 'error' && !/status of (401|400|404)/.test(m.text())) errors.push(`console: ${m.text()}`); });
    return { ctx, page };
  }
  const shot = async (page, name, opts) => { if (SHOTS) { fs.mkdirSync(SHOTS, { recursive: true }); await page.screenshot({ path: path.join(SHOTS, `${name}.png`), ...opts }); } };
  async function waitIdle(page) {
    await page.waitForFunction(() => document.querySelector('#send-btn').classList.contains('stop'), null, { timeout: 3000 }).catch(() => {});
    await page.waitForFunction(() => !document.querySelector('#send-btn').classList.contains('stop'), null, { timeout: 15000 });
    await sleep(150);
  }

  const { page } = await newPage();
  await page.goto(`${base}/`);
  await page.waitForSelector('#login:not([hidden])');
  await page.fill('#login-password', 'phase4-app-password');
  await page.click('#login-form button[type=submit]');
  await page.waitForSelector('#shell:not([hidden])');

  let projectId;
  await t.test('create a project from the sidebar and open its page', async () => {
    await page.waitForSelector('#project-list .proj-head');
    await page.click('#project-list .proj-add');
    await page.fill('.proj-new input', 'Home Lab');
    await page.press('.proj-new input', 'Enter');
    await page.waitForSelector('.proj-page h1');
    assert.equal(await page.textContent('.proj-page h1'), 'Home Lab');
    assert.match(page.url(), /\/p\/[0-9a-f-]{36}$/);
    projectId = page.url().split('/p/')[1];
    assert.equal(await page.textContent('#topbar-title'), 'Home Lab');
  });

  await t.test('instructions and a text file', async () => {
    await page.fill('.proj-instr', 'Answer for Arch Linux and an RX 6900 XT.');
    await page.click('.proj-card button:has-text("Save")');
    await page.waitForSelector('.proj-card .saved-note:not([hidden])');
    await page.setInputFiles('.proj-card input[type=file]', { name: 'notes.md', mimeType: 'text/markdown', buffer: Buffer.from('# Lab\nThe NAS is at 10.0.0.5.') });
    await page.waitForSelector('.proj-file b:has-text("notes.md")');
    assert.match(await page.textContent('.proj-file small'), /In every chat/);
    const p = await api('GET', `/api/projects/${projectId}`);
    assert.equal(p.instructions, 'Answer for Arch Linux and an RX 6900 XT.');
    assert.equal(p.files.length, 1);
    await shot(page, 'desktop-project-page');
  });

  await t.test('a chat in the project sees its instructions and files', async () => {
    await page.click('button:has-text("New chat in this project")');
    await page.waitForSelector('.empty p:has-text("New chat in Home Lab")');
    await page.fill('#input', 'hello project');
    await page.click('#send-btn');
    await waitIdle(page);
    const sys = seen.model.at(-1).messages[0].content;
    assert.match(sys, /project "Home Lab"/);
    assert.match(sys, /Answer for Arch Linux and an RX 6900 XT\./);
    assert.match(sys, /The NAS is at 10\.0\.0\.5\./);
    assert.equal(await page.textContent('#topbar-title'), 'Home Lab / hello project');
    const list = await api('GET', `/api/conversations?project_id=${projectId}`);
    assert.equal(list.data.length, 1);
    // project chats live under the project, not in the main list
    assert.equal(await page.locator('#conv-list .conv-item').count(), 0);
    assert.equal(await page.textContent('#project-list .proj-item .proj-count'), '1');
  });

  await t.test('typing on the project page starts a chat in that project', async () => {
    await page.click('#project-list .proj-item');
    await page.waitForSelector('.proj-page .proj-chat');
    await page.fill('#input', 'second chat from the page');
    await page.click('#send-btn');
    await waitIdle(page);
    assert.equal(await page.locator('.proj-page').count(), 0, 'the page gives way to the chat');
    assert.equal((await api('GET', `/api/conversations?project_id=${projectId}`)).data.length, 2);
  });

  await t.test('Settings > Tools: add an MCP server and install a plugin', async () => {
    await page.click('#open-settings');
    await page.click('#settings-nav .sn-item[data-group="tools"]'); // RD2: Settings > Tools and connections
    await page.waitForSelector('.tools-panel');
    await page.click('.tp-add summary');
    await page.fill('.tp-add input[aria-label="Server name"]', 'HTTP Tools');
    await page.fill('.tp-add input[aria-label="Server URL"]', mcpUrl);
    await page.click('.tp-add button:has-text("Add server")');
    await page.waitForSelector('.tp-card .tp-tool b:has-text("echo")');
    await page.fill('.tp-install input', plugDir);
    await page.click('.tp-install button:has-text("Install")');
    await page.waitForSelector('.tp-card b:has-text("Unit Converter 1.0.0")');
    assert.match(await page.textContent('.tools-panel'), /Quick prompts: \/convert/);
    await shot(page, 'desktop-settings-tools');
    await page.click('#settings-nav .sn-back');
  });

  await t.test('"/" opens plugin quick prompts', async () => {
    await page.click('#new-chat');
    await page.fill('#input', '');
    await page.type('#input', '/con');
    await page.waitForSelector('.prompt-menu .prompt-opt');
    assert.match(await page.textContent('.prompt-menu'), /\/convert.*Convert units/);
    await shot(page, 'desktop-prompt-menu');
    await page.press('#input', 'Enter');
    assert.match(await page.inputValue('#input'), /^Convert this exactly/);
    assert.equal(await page.locator('.prompt-menu').count(), 0);
    assert.equal(await page.locator('.msg-user, .user-msg').count(), 0, 'Enter picked the prompt, it did not send');
  });

  await t.test('an MCP tool asks first and shows where it comes from', async () => {
    await page.fill('#input', 'mcp http please');
    await page.click('#send-btn');
    await page.waitForSelector('.tool[data-state="approval"]');
    const card = await page.textContent('.tool[data-state="approval"]');
    assert.match(card, /echo/); assert.match(card, /MCP: HTTP Tools/);
    await shot(page, 'desktop-mcp-approval');
    await page.click('.tool-approve button:has-text("Allow")');
    await waitIdle(page);
    assert.match(await page.locator('#thread').innerText(), /Done: echo: from the app/);
  });

  await t.test('phone: drawer shows projects, project page stacks', async () => {
    const { page: ph } = await newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: SHOTS ? 3 : 1 });
    await ph.goto(`${base}/`);
    await ph.waitForSelector('#login:not([hidden])');
    await ph.fill('#login-password', 'phase4-app-password');
    await ph.click('#login-form button[type=submit]');
    await ph.waitForSelector('#shell:not([hidden])');
    await ph.click('#open-drawer');
    await ph.waitForSelector('#project-list .proj-item');
    await sleep(450); // drawer slide
    await shot(ph, 'phone-drawer-projects');
    await ph.click('#project-list .proj-item');
    await ph.waitForSelector('.proj-page h1');
    const overflow = await ph.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.ok(overflow <= 0, `no horizontal scroll (got ${overflow}px)`);
    await sleep(450);
    await ph.evaluate(() => { document.querySelector('#thread-scroll').scrollTop = 0; });
    await shot(ph, 'phone-project-page');
  });

  await t.test('local mode: projects live in the browser and reach the provider', async () => {
    const dev = path.join(__dirname, '..', 'app', 'dev');
    const start = (file) => new Promise((resolve, reject) => {
      const port = 20000 + Math.floor(Math.random() * 20000);
      const p = spawn(process.execPath, [path.join(dev, file), String(port)], { stdio: ['ignore', 'pipe', 'pipe'] });
      procs.push(p);
      p.stdout.on('data', (d) => { if (String(d).includes('http://')) resolve(port); });
      p.on('exit', (c) => reject(new Error(`${file} exited ${c}`)));
    });
    const P = await start('mock-providers.js');
    const H = await start('static-host.js');
    const { page: lp } = await newPage();
    await lp.goto(`http://127.0.0.1:${H}/`);
    await lp.waitForSelector('#setup-sheet .setup-sheet');
    await lp.click('#choice-provider'); await lp.click('#setup-next');
    await lp.selectOption('#setup-form select', 'custom');
    await lp.fill('#setup-form input[placeholder^="https://example"]', `http://127.0.0.1:${P}/v1`);
    await lp.fill('#setup-form input[placeholder="Name shown in the app"]', 'My llama');
    await lp.fill('#setup-form input[list]', 'mock-llama');
    await lp.click('#setup-form button:has-text("Continue")');
    await lp.click('#setup-next'); await lp.click('#setup-next');
    await lp.waitForSelector('#shell:not([hidden])');
    await lp.click('#project-list .proj-add');
    await lp.fill('.proj-new input', 'Local Project');
    await lp.press('.proj-new input', 'Enter');
    await lp.waitForSelector('.proj-page h1');
    await lp.fill('.proj-instr', 'Speak like a pirate.');
    await lp.click('.proj-card button:has-text("Save")');
    await lp.waitForSelector('.proj-card .saved-note:not([hidden])');
    await lp.setInputFiles('.proj-card input[type=file]', { name: 'facts.txt', mimeType: 'text/plain', buffer: Buffer.from('The parrot is named Polly.') });
    await lp.waitForSelector('.proj-file b:has-text("facts.txt")');
    await lp.fill('#input', 'ahoy');
    await lp.click('#send-btn');
    await waitIdle(lp);
    const reqs = await (await fetch(`http://127.0.0.1:${P}/_requests`)).json();
    const chat = reqs.filter((r) => r.path && r.path.includes('chat')).at(-1) || reqs.at(-1);
    const sys = JSON.stringify(chat.body);
    assert.match(sys, /Speak like a pirate\./);
    assert.match(sys, /The parrot is named Polly\./);
    await lp.reload();
    await lp.waitForSelector('#project-list .proj-item');
    assert.match(await lp.textContent('#project-list'), /Local Project/);
    await lp.click('#open-settings');
    await lp.waitForSelector('#settings-nav .sn-item');
    assert.equal(await lp.locator('#settings-nav .sn-item[data-group="tools"]').count(), 0, 'no Tools without a Core');
  });

  assert.deepEqual(errors, [], 'no page or console errors');
});
