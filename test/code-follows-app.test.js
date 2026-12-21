'use strict';
// One app (WP-U1): the Code view opens in the main window and uses the AI the chat uses, with no setup of its own.
// The chat side (signed in to a Teknik Core, it approves a Code sign-in and hands the one-time device code over with
// the navigation) is checked in test/app-native-entry.test.js. Here: the Code view as the desktop app shows it after
// that navigation (code/index.html?folder=...&ai=core&core=<Core>&link=<device code>, with the v2 shim), against a
// stand-in Core: it collects its key, offers the chat's models, answers in the AI panel, and shows the Teknik
// sidebar with the Core's chats. Then the own-AI case (ai=own) and the case where nothing is set up anywhere.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { execFileSync } = require('child_process');

const PW = process.env.PLAYWRIGHT_CORE || '/tmp/claude-1001/-srv/3a895e85-f957-5a6e-a91d-0afd13916c91/scratchpad/appvendor/node_modules/playwright-core';
const CHROME = process.env.CHROMIUM || '/usr/bin/chromium';
const ROOT = path.join(__dirname, '..');
const ED = path.join(ROOT, 'desktop');
const SHOTS = process.env.TEKNIK_SHOTS || null;
const skip = (!fs.existsSync(PW) || !fs.existsSync(CHROME) || !fs.existsSync(path.join(ED, 'node_modules', 'esbuild'))) && 'playwright-core, chromium or desktop esbuild missing';
const SHIM = fs.readFileSync(path.join(ED, 'shim', 'teknik-native.js'), 'utf8');
const withInit = (init) => SHIM.replace('/*TEKNIK_NATIVE_INIT*/null', JSON.stringify(init));
const DATA = { version: '0.9.0', features: { code: true, coreHere: true, coreHereOn: false }, recentFolders: [{ name: 'demo', opened_at: '2026-12-21T10:00:00Z' }] };

const WIN_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';
const seen = [];
// One step waiting for the owner's yes (contract section 26), answered from the Code view's Waiting for you (RD3).
const STEP = { id: 'conv:c1111111-1111-4111-8111-111111111111:call_1', kind: 'conversation', tool: 'pc_shell', arguments: { command: 'ls -la /srv' }, title: 'Plan the launch', conversation_id: 'c1111111-1111-4111-8111-111111111111', call_id: 'call_1', decisions: ['refuse', 'once'] };
let waiting = [STEP];
// A stand-in Teknik Core: the device token for the code the chat approved, the chat's models, chats, an answer.
function fakeCore() {
  return http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'authorization, content-type', 'access-control-allow-methods': 'GET, POST, PUT, PATCH, DELETE' };
      if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
      const url = new URL(req.url, 'http://x');
      seen.push({ method: req.method, url: url.pathname, auth: req.headers.authorization || null, body: body ? JSON.parse(body) : null });
      const json = (code, j) => { res.writeHead(code, { ...cors, 'content-type': 'application/json' }); res.end(JSON.stringify(j)); };
      const keyOk = req.headers.authorization === 'Bearer tk_from_chat';
      if (url.pathname === '/api/device/token') {
        return (JSON.parse(body).device_code === 'tkd_from_chat') ? json(200, { api_key: 'tk_from_chat', key_id: 'k1', name: 'Teknik Code view', user: { name: 'owner' } }) : json(400, { error: { type: 'expired_token' } });
      }
      if (!keyOk) return json(401, { error: { type: 'unauthorized' } });
      if (url.pathname === '/api/status') return json(200, { nodes: [{ name: 'gpu-box' }], models: [{ id: 'main', label: 'Main', available: true }, { id: 'coder', label: 'Coder', available: true }, { id: 'old', deprecated: true }], features: {} });
      if (url.pathname === '/api/conversations' && req.method === 'GET') return json(200, { data: [{ id: 'c1111111-1111-4111-8111-111111111111', title: 'Plan the launch' }] });
      if (url.pathname === '/v1/chat/completions') {
        res.writeHead(200, { ...cors, 'content-type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'It starts the web server.' } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`);
        return res.end('data: [DONE]\n\n');
      }
      if (url.pathname.startsWith('/api/conversations/')) return json(200, { id: 'c2222222-2222-4222-8222-222222222222' });
      if (url.pathname === '/api/approvals' && req.method === 'GET') return json(200, { data: waiting, count: waiting.length });
      if (url.pathname.startsWith('/api/approvals/') && url.pathname.endsWith('/decide')) { waiting = []; return json(200, { id: STEP.id, decision: JSON.parse(body).decision, status: 'allowed' }); }
      return json(404, { error: { type: 'not_found' } });
    });
  });
}

let out; let web; let core; let coreUrl; let webUrl; let browser;
const listen = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));

test.before(async () => {
  if (skip) return;
  // The bundled layout: code/ (built) next to shell/ and computer/ (the sidebar's logo), as in desktop/dist.
  out = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-code-app-'));
  execFileSync(process.execPath, [path.join(ED, 'scripts', 'build-code.mjs'), path.join(out, 'code')], { cwd: ED });
  fs.cpSync(path.join(ED, 'shell'), path.join(out, 'shell'), { recursive: true });
  fs.mkdirSync(path.join(out, 'computer')); fs.copyFileSync(path.join(ED, 'computer', 'logo.svg'), path.join(out, 'computer', 'logo.svg'));
  const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };
  web = http.createServer((req, res) => {
    const f = path.join(out, path.normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname)));
    if (!f.startsWith(out) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-type': types[path.extname(f)] || 'application/octet-stream' }); fs.createReadStream(f).pipe(res);
  });
  webUrl = `http://127.0.0.1:${await listen(web)}`;
  core = fakeCore(); coreUrl = `http://127.0.0.1:${await listen(core)}`;
  const { chromium } = require(PW);
  browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
});
test.after(async () => { if (browser) await browser.close(); if (web) web.close(); if (core) { core.closeAllConnections(); core.close(); } if (out) fs.rmSync(out, { recursive: true, force: true }); });

async function open(query, { init = withInit(DATA), before } = {}) {
  // A Windows user agent: the shim then uses the http://tauri.localhost form of the app's internal addresses.
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: SHOTS ? 2 : 1, colorScheme: 'dark', userAgent: WIN_UA });
  await ctx.addInitScript(init);
  // The internal addresses the sidebar and the AI panel ask for: recorded, answered with nothing.
  const nav = [];
  await ctx.route('http://tauri.localhost/**', (route) => { nav.push(new URL(route.request().url()).pathname + new URL(route.request().url()).search); return route.fulfill({ status: 204, body: '' }); });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  if (before) await page.addInitScript(before);
  await page.goto(`${webUrl}/code/index.html?${query}`);
  return { page, ctx, nav, errors };
}

test('signed in to a Teknik Core in the chat: Code collects its key, offers the same models and answers, no setup', { skip, timeout: 90000 }, async () => {
  const { page, ctx, nav, errors } = await open(`folder=%2Fdemo&ai=core&core=${encodeURIComponent(coreUrl)}&link=tkd_from_chat`);
  await page.waitForSelector('.tree-row[data-path="/demo/src"]');
  // The AI panel: the chat's models (old role ids hidden), no "Set up AI".
  await page.waitForFunction(() => { const s = document.querySelector('.ai-model'); return s && !s.hidden && s.options.length >= 2; }, null, { timeout: 15000 });
  assert.deepEqual(await page.locator('.ai-model option').allInnerTexts(), ['Main', 'Coder']);
  assert.equal(await page.locator('.ai-model').inputValue(), 'coder', 'the Code view starts on the Coder model');
  assert.equal(await page.locator('.ai-empty').count(), 0, 'no setup prompt');
  assert.match(await page.textContent('#st-ai'), /Teknik Core/);
  const token = seen.filter((r) => r.url === '/api/device/token');
  assert.equal(token.length, 1); assert.equal(token[0].body.device_code, 'tkd_from_chat');
  assert.doesNotMatch(page.url(), /link=/, 'the one-time code is gone from the address');
  assert.ok(!(await page.evaluate(() => Object.values(localStorage).some((v) => v.includes('tk_from_chat')))), 'no key in localStorage');
  // Pick Main (the chat's menu), then ask: the Core answers with that model and this view's own key.
  await page.selectOption('.ai-model', 'main');
  await page.click('.seg:has-text("Ask")');
  await page.fill('.ai-input', 'What does this project do?');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => /It starts the web server/.test(document.querySelector('.ai-msg.assistant:last-of-type')?.textContent || ''), null, { timeout: 15000 });
  const chat = seen.filter((r) => r.url === '/v1/chat/completions').at(-1);
  assert.equal(chat.auth, 'Bearer tk_from_chat'); assert.equal(chat.body.model, 'main');
  // The project sidebar (RD3): the Core's other chats under Other conversations, This computer, and a chat opens
  // back in the chat view.
  await page.waitForSelector('#ps-other:not([hidden]) #ps-other-list .ps-conv:has-text("Plan the launch")', { state: 'attached' });
  assert.equal(await page.locator('#ps-computer:not([hidden])', { hasText: 'This computer' }).count(), 1);
  if (SHOTS) { fs.mkdirSync(SHOTS, { recursive: true }); await page.screenshot({ path: path.join(SHOTS, 'code-in-main-window.png') }); }
  // Waiting for you (RD3): the Core's waiting step counts in the project sidebar and is answered in the sheet with
  // the one approval card, through the inbox route.
  await page.waitForSelector('#ps-waiting-count:not([hidden])');
  assert.equal(await page.textContent('#ps-waiting-count'), '1');
  await page.click('#ps-waiting');
  await page.waitForSelector('.waiting-sheet .ap-card[data-state="waiting"]');
  assert.match(await page.textContent('.waiting-sheet'), /Teknik wants to use pc_shell/);
  assert.equal(await page.textContent('.waiting-sheet .ap-code'), 'ls -la /srv');
  assert.equal(await page.locator('.waiting-sheet .ap-always').count(), 0, 'no Always allow when the Core leaves it out');
  await page.click('.waiting-sheet .ap-once');
  await page.waitForFunction(() => !document.querySelector('.waiting-sheet .ap-card[data-state="waiting"]'));
  const decided = seen.filter((r) => r.url.endsWith('/decide'));
  assert.equal(decided.length, 1);
  assert.equal(decodeURIComponent(decided[0].url), `/api/approvals/${STEP.id}/decide`);
  assert.deepEqual(decided[0].body, { decision: 'once' });
  assert.equal(decided[0].auth, 'Bearer tk_from_chat');
  await page.waitForSelector('#ps-waiting-count[hidden]', { state: 'attached' });
  await page.keyboard.press('Escape');
  await page.waitForSelector('.waiting-sheet', { state: 'detached' });
  await page.click('#mode-chat'); // the other conversations are listed in Chat
  await page.click('#ps-other summary');
  await page.click('#ps-other-list .ps-conv:has-text("Plan the launch")');
  for (let i = 0; i < 40 && !nav.length; i++) await page.waitForTimeout(50);
  assert.deepEqual(nav, ['/__native/chat?c=c1111111-1111-4111-8111-111111111111']);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('own AI in the chat: Code uses the chat app\'s providers and lists their models', { skip, timeout: 60000 }, async () => {
  const before = () => localStorage.setItem('teknik.local.v1', JSON.stringify({ providers: [{ id: 'p1', name: 'My llama', kind: 'openai', baseUrl: 'http://127.0.0.1:1/v1', models: ['qwen3-coder', 'gemma3'], model: 'qwen3-coder' }], activeProvider: 'p1', settings: {} }));
  const { page, ctx, errors } = await open('folder=%2Fdemo&ai=own', { before });
  await page.waitForFunction(() => { const s = document.querySelector('.ai-model'); return s && !s.hidden && s.options.length >= 2; }, null, { timeout: 15000 });
  assert.deepEqual(await page.locator('.ai-model option').allInnerTexts(), ['My llama, qwen3-coder', 'My llama, gemma3']);
  assert.equal(await page.locator('.ai-empty').count(), 0);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('nothing set up anywhere: one line points to the app, no second setup form', { skip, timeout: 60000 }, async () => {
  const { page, ctx, nav } = await open('folder=%2Fdemo&ai=own');
  await page.waitForSelector('.ai-empty[data-ai-empty="app"]');
  assert.match(await page.textContent('.ai-empty'), /No AI is set up in Teknik yet/);
  assert.equal(await page.locator('.ai-empty .btn.primary:has-text("Set up AI")').count(), 0);
  await page.click('.ai-empty button:has-text("Go to Teknik")');
  for (let i = 0; i < 40 && !nav.length; i++) await page.waitForTimeout(50);
  assert.deepEqual(nav, ['/__native/chat']);
  await ctx.close();
});
