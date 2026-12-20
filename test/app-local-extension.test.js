'use strict';
// Teknik for Chrome in "Your own AI" mode: the side panel talks straight to a mock
// OpenAI-compatible server, then a mock Anthropic API. Page context and screenshots still work.
// Skips itself when Chromium or puppeteer-core is not available.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');

const CHROME = process.env.CHROME || '/usr/lib/chromium/chromium';
const PUPPETEER = process.env.PUPPETEER_CORE || '/srv/apps/luna/node_modules/puppeteer-core';
const SHOTS = process.env.EXT_SHOTS || process.env.SHOTS || '';
let puppeteer = null;
try { puppeteer = require(PUPPETEER); } catch { /* skip */ }
const canRun = puppeteer && fs.existsSync(CHROME);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const EXT_SRC = path.join(__dirname, '..', 'extension');

function stageExtension() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-ext-local-'));
  fs.cpSync(EXT_SRC, dir, { recursive: true, filter: (src) => !src.includes(`${path.sep}dev`) });
  const mf = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  mf.host_permissions = [...(mf.host_permissions || []), '<all_urls>']; // headless cannot click permission prompts
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(mf, null, 2));
  return dir;
}

test('extension own-AI mode end to end', { skip: !canRun && 'no Chromium/puppeteer-core', timeout: 150000 }, async () => {
  const P = 20000 + Math.floor(Math.random() * 20000);
  const prov = spawn(process.execPath, [path.join(__dirname, '..', 'app', 'dev', 'mock-providers.js'), String(P)], { stdio: ['ignore', 'pipe', 'pipe'] });
  await new Promise((r) => prov.stdout.on('data', (d) => { if (String(d).includes('http://')) r(); }));
  const page = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<title>Garden Notes</title><h1>Tomatoes</h1><p id="p1">Tomatoes need six hours of sun.</p>'); });
  await new Promise((r) => page.listen(0, '127.0.0.1', r));
  const pageUrl = `http://127.0.0.1:${page.address().port}/garden`;
  const reqs = async () => (await fetch(`http://127.0.0.1:${P}/_requests`)).json();

  const extDir = stageExtension();
  const browser = await puppeteer.launch({
    executablePath: CHROME, headless: true, userDataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-prof-')), pipe: true, enableExtensions: [extDir],
    args: ['--no-sandbox', `--disable-extensions-except=${extDir}`, `--load-extension=${extDir}`],
  });
  const errors = [];
  const watch = (p, n) => { p.on('console', (m) => { if (m.type() === 'error' && !/status of 400/.test(m.text())) errors.push(`${n}: ${m.text()}`); }); p.on('pageerror', (e) => errors.push(`${n}: ${e.message}`)); };
  const shot = async (p, n) => { if (SHOTS) { fs.mkdirSync(SHOTS, { recursive: true }); await p.screenshot({ path: path.join(SHOTS, `${n}.png`) }); } };
  const lastText = (p) => p.$eval('.msg.assistant:last-child', (n) => n.textContent);
  const idle = (p) => p.waitForFunction(() => !document.querySelector('#btn-send').classList.contains('hidden'), { timeout: 15000 });

  try {
    const swT = await browser.waitForTarget((t) => t.type() === 'service_worker' && t.url().endsWith('/background.js'), { timeout: 15000 });
    const extId = new URL(swT.url()).host;
    const sw = async (fn, ...args) => (await (await browser.waitForTarget((x) => x.type() === 'service_worker' && x.url().endsWith('/background.js'))).worker()).evaluate(fn, ...args);

    // 1. Options: pick "Just chat" (own AI), an OpenAI-compatible server.
    const opts = await browser.newPage(); watch(opts, 'options');
    await opts.setViewport({ width: 760, height: 760, deviceScaleFactor: 2 });
    await opts.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'dark' }]);
    await opts.goto(`chrome-extension://${extId}/options.html`);
    await opts.waitForSelector('#choice-chat');
    await opts.click('#choice-chat');
    await opts.waitForSelector('#loc-preset');
    assert.match(await opts.$eval('#loc-help', (n) => n.textContent), /OLLAMA_ORIGINS="chrome-extension:\/\/\*"/);
    await opts.select('#loc-preset', 'custom');
    await opts.evaluate((u) => { document.querySelector('#loc-url').value = u; document.querySelector('#loc-url').dispatchEvent(new Event('input')); }, `http://127.0.0.1:${P}/v1`);
    await opts.click('#loc-save');
    await opts.waitForFunction(() => /Saved\. Using mock-llama/.test(document.querySelector('#loc-msg').textContent), { timeout: 10000 });
    await shot(opts, 'ext-options-own-ai');
    const stored = await sw(() => chrome.storage.local.get(['mode', 'local']));
    assert.equal(stored.mode, 'local');
    assert.equal(stored.local.model, 'mock-llama');

    // 2. Side panel pinned to a normal web page.
    const web = await browser.newPage();
    await web.goto(pageUrl);
    const tabId = await sw(async (u) => (await chrome.tabs.query({ url: u }))[0].id, pageUrl);
    await sw((id, u) => chrome.windows.create({ url: `${u}?tab=${id}`, type: 'popup', width: 420, height: 820 }), tabId, `chrome-extension://${extId}/sidepanel.html`);
    const panel = await (await browser.waitForTarget((t) => t.url().includes('/sidepanel.html'))).page();
    watch(panel, 'panel');
    await panel.setViewport({ width: 400, height: 760, deviceScaleFactor: 2 });
    await panel.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'dark' }]);
    await panel.waitForFunction(() => document.querySelector('#status-dot').classList.contains('online'), { timeout: 10000 });
    assert.deepEqual(await panel.$$eval('#model option', (o) => o.map((x) => x.textContent)), ['mock-llama']);

    // 3. Plain chat, streamed with reasoning.
    await panel.type('#input', 'Hello ext');
    await panel.keyboard.press('Enter');
    await panel.waitForFunction(() => /Local reply from mock-llama\. You said: Hello ext/.test(document.querySelector('.msg.assistant:last-child').textContent), { timeout: 10000 });
    await idle(panel);

    // 4. remember tool round trip in the extension.
    await panel.type('#input', 'remember that I like teal');
    await panel.keyboard.press('Enter');
    await panel.waitForFunction(() => /Done\. Saved to memory: The user likes teal\./.test(document.querySelector('.msg.assistant:last-child').textContent), { timeout: 10000 });
    await idle(panel);
    const toolChat = (await reqs()).filter((r) => r.path === '/v1/chat/completions').at(-1);
    assert.equal(toolChat.body.messages.at(-1).role, 'tool');

    // 5. Use this page.
    await panel.click('#btn-page');
    await panel.waitForSelector('#attach-row .chip');
    await panel.type('#input', 'What should I know?');
    await panel.click('#btn-send');
    await panel.waitForFunction(() => /You said: \[Page context\]/.test(document.querySelector('.msg.assistant:last-child').textContent), { timeout: 10000 });
    await idle(panel);
    const pageChat = (await reqs()).filter((r) => r.path === '/v1/chat/completions').at(-1);
    const sent = pageChat.body.messages.at(-1).content;
    assert.match(sent, /^\[Page context\]\nTitle: Garden Notes/);
    assert.match(sent, /Tomatoes need six hours of sun\./);
    assert.match(pageChat.body.messages[0].content, /The user likes teal/, 'memory reaches the system prompt');
    await shot(panel, 'ext-own-ai-chat');

    // 6. Screenshot as an image part.
    await panel.click('#btn-shot');
    await panel.waitForSelector('#attach-row .chip img', { timeout: 10000 });
    await panel.type('#input', 'what is this');
    await panel.click('#btn-send');
    await panel.waitForFunction(() => /I see 1 image/.test(document.querySelector('.msg.assistant:last-child').textContent), { timeout: 10000 });
    await idle(panel);
    const imgChat = (await reqs()).filter((r) => r.path === '/v1/chat/completions').at(-1);
    assert.ok(imgChat.body.messages.at(-1).content.some((p) => p.type === 'image_url' && p.image_url.url.startsWith('data:image/png;base64,')));

    // 7. Recent chats come back from IndexedDB.
    await panel.click('#btn-history');
    await panel.waitForSelector('#recent .item');
    assert.ok((await panel.$$('#recent .item')).length >= 1);
    await panel.click('#recent .item');
    await panel.waitForFunction(() => /Hello ext/.test(document.querySelector('#messages').textContent), { timeout: 5000 });

    // 8. Switch to Anthropic: thinking + tool_use round trip with the browser-access header.
    await opts.bringToFront();
    await opts.reload(); await opts.waitForSelector('#loc-preset');
    await opts.select('#loc-preset', 'anthropic');
    await opts.evaluate((u) => { const i = document.querySelector('#loc-url'); i.value = u; i.dispatchEvent(new Event('input')); }, `http://127.0.0.1:${P}/anthropic/v1`);
    await opts.type('#loc-key', 'sk-ant-test');
    await opts.click('#loc-save');
    await opts.waitForFunction(() => /Saved\. Using claude-mock/.test(document.querySelector('#loc-msg').textContent), { timeout: 10000 });
    await panel.bringToFront();
    await panel.waitForFunction(() => [...document.querySelectorAll('#model option')].map((o) => o.textContent).join() === 'claude-mock', { timeout: 10000 });
    await panel.click('#btn-new');
    await panel.type('#input', 'please remember my dog');
    await panel.keyboard.press('Enter');
    await panel.waitForFunction(() => /Saved it\. I will remember\./.test(document.querySelector('.msg.assistant:last-child').textContent), { timeout: 10000 });
    await idle(panel);
    const ant = (await reqs()).filter((r) => r.path === '/anthropic/v1/messages').at(-1);
    assert.equal(ant.headers['anthropic-dangerous-direct-browser-access'], 'true');
    assert.equal(ant.headers['x-api-key'], 'sk-ant-test');
    assert.equal(ant.body.messages.at(-1).content[0].type, 'tool_result');
    assert.match(await lastText(panel), /Saved it/);

    assert.deepEqual(errors, []);
  } finally {
    await browser.close(); prov.kill(); page.close();
  }
});
