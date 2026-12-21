'use strict';
// Teknik Crew in the browser: hire from a template, chat with a member, approve an action from the chat
// card and from the task board, talk in the crew room, routines tab, phone layout. Real core + a
// scriptable mock model. Screenshots go to $CREW_SHOTS when set.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const fs = require('fs');
const http = require('http');
const crypto = require('crypto');

const PWC = process.env.PLAYWRIGHT_CORE || '/tmp/claude-1001/-srv/3a895e85-f957-5a6e-a91d-0afd13916c91/scratchpad/appvendor/node_modules/playwright-core';
const CHROME = '/usr/bin/chromium';
const skip = !fs.existsSync(PWC) || !fs.existsSync(CHROME);

const envFile = fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8');
process.env.DATABASE_URL = envFile.match(/DATABASE_URL=(.*)/)[1].replace(/\/teknik_ai$/, '/teknik_ai_test_crew');
process.env.NODE_ENV = 'test';
process.env.TEKNIK_SECRET_KEY = crypto.randomBytes(32).toString('base64');
process.env.TEKNIK_FILES_DIR = path.join(require('os').tmpdir(), `teknik-files-crewapp-${process.pid}`);
const SHOTS = process.env.CREW_SHOTS || '';

const db = require('../core/db');
const auth = require('../core/auth');
const tools = require('../core/tools');
const { createServer } = require('../core/server');

let core, base, mock, mockBase, browser, key;
function reply(body) {
  const msgs = body.messages;
  const me = (String(msgs[0].content).match(/In this conversation you are ([^,.\n]+)/) || [])[1] || 'Teknik';
  const last = msgs.at(-1);
  if (last.role === 'tool') return { text: `Done. The command finished: ${String(last.content).slice(0, 60)}` };
  const u = [...msgs].reverse().find((m) => m.role === 'user');
  const t = typeof u.content === 'string' ? u.content : u.content.map((p) => p.text || '').join(' ');
  const m = t.match(/#shell (.+)$/m);
  if (m) return { tool: { name: 'pc_shell', args: { command: m[1] } } };
  return { text: `Hi, I am **${me}**. You said: ${t.replace(/^\[[^\]]*\]\s*/, '').slice(0, 120)}` };
}
function sse(r) {
  const ev = [];
  if (r.tool) ev.push({ choices: [{ delta: { tool_calls: [{ index: 0, id: `call_${crypto.randomUUID().slice(0, 8)}`, type: 'function', function: { name: r.tool.name, arguments: JSON.stringify(r.tool.args) } }] } }] });
  else for (const w of r.text.match(/[\s\S]{1,10}/g)) ev.push({ choices: [{ delta: { content: w } }] });
  return ev.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('') + 'data: [DONE]\n\n';
}

test.before(async () => {
  if (skip) return;
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await db.migrate();
  tools._setSearchOk(false);
  await auth.setPassword('owner', 'crew-browser-pass');
  key = await auth.createApiKey('owner', 'test');
  // Permission modes: new chats default to Auto; these checks are about approvals as Ask mode (today's behaviour) makes them.
  await require('../core/settings').patch((await db.query("SELECT id FROM users WHERE name = 'owner'")).rows[0].id, { permissions: { default_mode: 'ask' } });
  mock = http.createServer((req, res) => {
    if (req.url.endsWith('/models')) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{"data":[{"id":"crew-model"}]}'); }
    let b = ''; req.on('data', (c) => { b += c; });
    req.on('end', () => {
      const body = JSON.parse(b || '{}');
      if (!body.stream) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'Ava' } }] })); }
      res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end(sse(reply(body)));
    });
  });
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));
  mockBase = `http://127.0.0.1:${mock.address().port}`;
  core = createServer();
  await new Promise((r) => core.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${core.address().port}`;
  const p = await fetch(`${base}/api/providers`, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Mock', kind: 'openai', base_url: `${mockBase}/v1`, default_model: 'crew-model', models: ['crew-model'] }) });
  assert.equal(p.status, 201);
  const { chromium } = require(PWC);
  browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
});
test.after(async () => { if (skip) return; await browser.close(); mock.close(); core.closeAllConnections?.(); core.close(); await db.pool.end(); });

async function newPage(opts) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: SHOTS ? 2 : 1, colorScheme: 'dark', ...opts });
  const page = await ctx.newPage();
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error' && !/status of 40[14]/.test(m.text())) errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(e.message));
  return { ctx, page, errors };
}
async function login(page) {
  await page.goto(base + '/');
  await page.waitForSelector('#login:not([hidden])');
  await page.fill('#login-password', 'crew-browser-pass');
  await page.click('#login-form button[type=submit]');
  await page.waitForSelector('#shell:not([hidden])');
}
const shot = (page, name, full = false) => (SHOTS ? page.screenshot({ path: path.join(SHOTS, `${name}.png`), fullPage: full }) : null);

test('hire, chat, approve from the card and the board, crew room, routines, phone', { skip }, async () => {
  const { ctx, page, errors } = await newPage();
  await login(page);
  // sidebar entry -> empty crew
  await page.click('#crew-nav a');
  await page.waitForSelector('text=Hire your first crew member');
  assert.equal(await page.locator('.composer-wrap').isVisible(), false, 'main composer hidden on crew pages');
  await shot(page, 'desktop-empty');
  // hire Ava from the Researcher template
  await page.click('.crew-tpl:has-text("Ava, Researcher")');
  await page.waitForSelector('.crew-member-head h1:has-text("Ava")');
  await page.fill('.crew-input', 'hello there');
  await page.keyboard.press('Enter');
  await page.waitForSelector('.msg-assistant .turn:has-text("You said: hello there")');
  assert.ok(await page.locator('.msg-assistant .crew-avatar svg.crew-face').count() >= 1, 'member face as the avatar');
  await shot(page, 'desktop-member-chat');
  // hire Rio from the hire page (template fills the form)
  await page.goto(base + '/crew/new');
  await page.waitForSelector('.crew-form');
  await page.click('.crew-tpl:has-text("Rio, Coder")');
  assert.equal(await page.inputValue('.crew-form input[aria-label="Name"]'), 'Rio');
  await shot(page, 'desktop-hire');
  await page.click('.crew-form button[type=submit]');
  await page.waitForSelector('.crew-member-head h1:has-text("Rio")');
  // approval from the chat card: Allow once
  await page.fill('.crew-input', '#shell ls -la');
  await page.keyboard.press('Enter');
  await page.waitForSelector('.tool-approve button:has-text("Always allow")');
  assert.match(await page.locator('.tool-approve p').innerText(), /^Rio wants to run this command on your computer\./);
  await shot(page, 'desktop-approval-card');
  await page.click('.tool-approve button:has-text("Allow")');
  await page.waitForSelector('.msg-assistant .turn:has-text("Done. The command finished")');
  // approval from the board while the chat waits
  await page.fill('.crew-input', '#shell du -sh .');
  await page.keyboard.press('Enter');
  await page.waitForSelector('.tool-approve');
  const b = await ctx.newPage();
  await b.goto(base + '/crew/tasks');
  await b.waitForSelector('.crew-task.approval');
  assert.match(await b.locator('.crew-task.approval').first().innerText(), /Rio wants to run this command on your computer/);
  await b.screenshot(SHOTS ? { path: path.join(SHOTS, 'desktop-task-board.png') } : undefined);
  await b.click('.crew-task.approval button:has-text("Always allow")');
  await page.waitForSelector('.msg-assistant .turn:has-text("Done. The command finished") >> nth=1');
  await b.waitForSelector('text=Nothing needs your OK right now.');
  // third command runs without asking
  await page.fill('.crew-input', '#shell pwd');
  await page.keyboard.press('Enter');
  await page.waitForSelector('.msg-assistant .turn:has-text("Done. The command finished") >> nth=2');
  assert.equal(await page.locator('.tool-approve').count(), 0, 'always allowed: no card');
  // crew room
  await page.goto(base + '/crew/room');
  await page.waitForSelector('.crew-input');
  await page.fill('.crew-input', 'Ava and Rio, say hi');
  await page.keyboard.press('Enter');
  await page.waitForSelector('.crew-speaker:has-text("Rio")');
  await page.waitForFunction(() => document.querySelectorAll('.crew-chat-list .msg-assistant').length === 2 && !document.querySelector('.crew-composer.streaming'));
  assert.deepEqual(await page.locator('.crew-speaker').allInnerTexts(), ['Ava', 'Rio']);
  assert.equal(await page.locator('.crew-chat-list .turn-actions').count(), 2, 'each reply keeps its copy/read aloud actions');
  await shot(page, 'desktop-room');
  await page.reload();
  await page.waitForSelector('.crew-speaker:has-text("Rio")');
  assert.deepEqual(await page.locator('.crew-speaker').allInnerTexts(), ['Ava', 'Rio'], 'history splits turns by speaker');
  // routines tab: add a Morning brief
  const rio = (await db.query(`SELECT id FROM crew_members WHERE name = 'Ava'`)).rows[0].id;
  await page.goto(`${base}/crew/${rio}?tab=routines`);
  await page.waitForSelector('.crew-form');
  await page.selectOption('.crew-form select[aria-label="Start from"]', 'morning_brief');
  assert.equal(await page.inputValue('.crew-form input[aria-label="When"]'), 'every day at 8am');
  await page.fill('.crew-form input[aria-label="News topics"]', 'AMD GPUs, llama.cpp');
  await page.click('.crew-form button[type=submit]');
  await page.waitForSelector('.crew-task b:has-text("Morning brief")');
  await shot(page, 'desktop-routines');
  // home with cards
  await page.goto(base + '/crew');
  await page.waitForSelector('.crew-card');
  assert.equal(await page.locator('.crew-card').count(), 2);
  await shot(page, 'desktop-home');
  // leaving the crew view brings the composer back
  await page.click('#new-chat');
  assert.equal(await page.locator('.composer-wrap').isVisible(), true);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('phone: crew pages fit, no horizontal scroll', { skip }, async () => {
  const { ctx, page, errors } = await newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: SHOTS ? 3 : 1 });
  await login(page);
  for (const [p, name] of [['/crew', 'phone-home'], ['/crew/room', 'phone-room'], ['/crew/tasks', 'phone-board']]) {
    await page.goto(base + p);
    await page.waitForSelector('.crew-page');
    await page.waitForTimeout(300);
    const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.ok(over <= 0, `${p} scrolls sideways by ${over}px`);
    await shot(page, name);
  }
  const ava = (await db.query(`SELECT id FROM crew_members WHERE name = 'Ava'`)).rows[0].id;
  await page.goto(`${base}/crew/${ava}`);
  await page.waitForSelector('.crew-input');
  await shot(page, 'phone-member');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('faces read at 24px and 96px in every state', { skip }, async () => {
  if (!SHOTS) return;
  const { ctx, page } = await newPage({ viewport: { width: 900, height: 420 } });
  await login(page);
  await page.evaluate(async () => {
    const { faceSvg, FACE_IDS } = await import('/js/crew-faces.js');
    const wrap = document.createElement('div');
    wrap.style.cssText = 'position:fixed;inset:0;z-index:99;background:var(--bg);padding:20px;display:grid;grid-template-columns:repeat(8,1fr);gap:14px;align-items:center;justify-items:center;color:var(--text);font:13px system-ui';
    for (const st of ['idle', 'thinking', 'talking']) for (const id of FACE_IDS) wrap.insertAdjacentHTML('beforeend', `<div style="display:flex;flex-direction:column;align-items:center;gap:6px">${faceSvg(id, { size: st === 'idle' ? 96 : 48, state: st })}${faceSvg(id, { size: 24, state: st })}<span>${id} ${st}</span></div>`);
    document.body.append(wrap);
  });
  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(SHOTS, 'faces.png') });
  await ctx.close();
});
