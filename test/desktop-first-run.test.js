'use strict';
// First run of the desktop app (plan section 4.6; RD2: a four-step sheet in the main window, app/js/setup-sheet.js,
// replacing desktop/connect): equal choices with nothing preselected, each one leading where it should, the choice
// remembered for the next start, and the same sheet changing it later (Teknik menu > Change server: the old
// connect.html?change=1 redirects to index.html#/setup/change). "On this computer" turns Teknik Core on through
// core_here_enable (the bundled page alone may call it); opening it on a later start goes through the internal
// address __native/core-here?open=1 (Rust cancels it; here a stand-in server records it). Also packages/connect on
// its own: address rules and the device link client.
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const path = require('path');
const TC = require('../packages/connect');
const { serveBundle, shim } = require('./desktop-bundle-helper');

const CHROME = process.env.CHROME || '/usr/lib/chromium/chromium';
const PUPPETEER = process.env.PUPPETEER_CORE || '/srv/apps/luna/node_modules/puppeteer-core';
let puppeteer = null;
try { puppeteer = require(PUPPETEER); } catch { /* skip */ }
const skip = !(puppeteer && fs.existsSync(CHROME)) && 'no chromium/puppeteer-core';
const ROOT = path.join(__dirname, '..');
const FORM = path.join(ROOT, 'packages', 'connect', 'index.js');

const listen = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));

// The desktop app's bridge as the bundled page sees it, recording the commands asked for. Teknik Core here is off.
const bridge = (coreHere) => `window.__calls = []; window.__TAURI__ = { core: { invoke: async (cmd, args) => { window.__calls.push(cmd);
  if (cmd === 'core_here_status') return { supported: ${coreHere}, on: false, phase: 'off' };
  if (cmd === 'core_here_info') throw 'off';
  if (cmd === 'core_here_get_autostart') return false;
  return null; } } };`;
// A model server for "With a provider": an OpenAI-compatible /v1/models.
function modelServer() {
  return http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' });
    res.end(req.method === 'OPTIONS' ? '' : JSON.stringify({ object: 'list', data: [{ id: 'mock-llama', object: 'model' }] }));
  });
}

let browser; let srv; let port; let models; let mPort; const seen = [];
test.before(async () => {
  if (skip) return;
  srv = serveBundle(seen); port = await listen(srv);
  models = modelServer(); mPort = await listen(models);
  browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox'] });
});
test.after(async () => { if (browser) await browser.close(); if (srv) srv.close(); if (models) models.close(); });

async function fresh(opts = {}) {
  const ctx = await browser.createBrowserContext(); // own localStorage: a first launch
  const open = async () => {
    const page = await ctx.newPage(); // a new page is a new start of the app (its own sessionStorage)
    const coreHere = opts.coreHere !== false;
    await page.evaluateOnNewDocument(shim({ features: { code: coreHere, coreHere, coreHereOn: false } }));
    await page.evaluateOnNewDocument(bridge(coreHere));
    page.on('pageerror', (e) => errors.push(e.message));
    return page;
  };
  const errors = [];
  const page = await open();
  return { page, errors, ctx, open };
}
const base = () => `http://127.0.0.1:${port}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pressed = (page) => page.$$eval('#setup-sheet .setup-radio', (bs) => bs.map((b) => b.getAttribute('aria-checked')));
const calls = (page) => page.evaluate(() => window.__calls.slice());
const waitSeen = async (want) => { for (let i = 0; i < 100 && !seen.includes(want); i++) await sleep(30); assert.ok(seen.includes(want), `${want} in ${JSON.stringify(seen)}`); };
const sheet = (page) => page.waitForSelector('#setup-sheet .setup-sheet');

test('first run: equal choices, nothing preselected, no part open, nothing happens on its own', { skip }, async () => {
  const { page, errors, ctx } = await fresh();
  await page.goto(`${base()}/connect.html`); // the old start page address lands in the app
  await sheet(page);
  await sleep(300);
  assert.equal(new URL(page.url()).pathname, '/index.html');
  const titles = await page.$$eval('#setup-sheet .setup-choice-t strong', (s) => s.map((x) => x.textContent));
  assert.deepEqual(titles, ['On this computer', 'On another computer that runs Teknik Core', 'With a provider or model server you already use']);
  assert.deepEqual(await pressed(page), ['false', 'false', 'false'], 'no choice is preselected');
  assert.equal(await page.$('#here-ok'), null, 'no choice is opened');
  assert.equal(await page.$('#setup-url'), null);
  assert.equal(await page.$eval('#setup-next', (b) => b.disabled), true, 'Continue waits for a choice');
  const blurbs = await page.$$eval('#setup-sheet .blurb', (s) => s.map((x) => x.textContent));
  assert.equal(blurbs.length, 3); assert.ok(blurbs.every(Boolean), 'each choice explains itself');
  assert.equal(await page.$('#setup-sheet .now'), null, 'no "Current" badge on a first run');
  assert.deepEqual(await page.$$eval('#setup-sheet .setup-steps li', (l) => l.map((x) => x.textContent.replace(/^\d/, ''))), ['Where your AI runs', 'Models', 'Your folders', 'Shortcuts']);
  assert.equal(await page.$eval('#setup-sheet .setup-count', (x) => x.textContent), 'Step 1 of 4');
  assert.deepEqual(seen, [], 'nothing native was asked');
  assert.ok(!(await calls(page)).includes('core_here_enable'), 'Teknik Core is not turned on');
  assert.equal(await page.evaluate(() => localStorage.getItem('teknik.coreUrl')), null, 'nothing saved');
  // Picking one opens only its part; picking another moves the selection.
  await page.click('#choice-here');
  assert.deepEqual(await pressed(page), ['true', 'false', 'false']);
  assert.ok(await page.$('#here-ok'));
  await page.click('#choice-core');
  assert.deepEqual(await pressed(page), ['false', 'true', 'false']);
  assert.equal(await page.$('#here-ok'), null);
  assert.equal(await page.$eval('#setup-url', (el) => el.value), '', 'no address is filled in for the user');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('With a provider: its form, then folders and shortcuts, then the app in own-AI mode, remembered', { skip }, async () => {
  const { page, errors, ctx, open } = await fresh();
  await page.goto(`${base()}/`);
  await sheet(page);
  await page.click('#choice-provider');
  await page.click('#setup-next');
  await page.waitForSelector('#setup-form select');
  await page.select('#setup-form select', 'custom');
  await page.$eval('#setup-form input[placeholder^="https://example"]', (el, v) => { el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); }, `http://127.0.0.1:${mPort}/v1`);
  const button = async (text) => { const h = await page.evaluateHandle((t) => [...document.querySelectorAll('#setup-sheet button')].find((b) => b.textContent.trim() === t), text); await h.asElement().click(); };
  await button('Load models');
  await page.waitForSelector('.form-msg.ok');
  await button('Continue');
  await page.waitForSelector('[data-step-index="2"]');
  await page.click('#setup-next');
  await page.waitForSelector('[data-step-index="3"]');
  assert.equal(await page.$eval('#setup-next', (b) => b.textContent), 'Finish');
  await page.click('#setup-next');
  await page.waitForSelector('#setup-sheet', { hidden: true });
  assert.equal(await page.evaluate(() => localStorage.getItem('teknik.coreUrl')), 'local');
  assert.ok(!(await calls(page)).includes('core_here_enable'));
  // Next start goes straight to the conversations.
  const next = await open();
  await next.goto(`${base()}/connect.html`);
  await next.waitForSelector('#shell:not([hidden])');
  await sleep(300);
  assert.equal(await next.$('#setup-sheet'), null, 'no sheet on the next start');
  assert.deepEqual(seen, []);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('On this computer: says what downloads, turns Teknik Core on (only now), and the next start opens it', { skip }, async () => {
  for (const sub of ['local', 'attach']) {
    const { page, ctx, open } = await fresh();
    await page.goto(`${base()}/`);
    await sheet(page);
    assert.match(await page.$eval('#choice-here', (el) => el.innerText), /About 60 MB/);
    await page.click('#choice-here');
    const text = await page.$eval('#here-ok', (el) => el.innerText);
    assert.match(text, /Nothing downloads until you finish/); assert.match(text, /Only the models you pick/); assert.match(text, /only if you tick/);
    assert.equal(await page.$eval('#here-local', (r) => r.checked), true, 'keeping the conversations here is the plain case');
    await page.click(`#here-${sub}`);
    assert.ok(!(await calls(page)).includes('core_here_enable'));
    await page.click('#setup-next');
    for (let i = 0; i < 100 && !(await calls(page)).includes('core_here_enable'); i++) await sleep(30);
    assert.ok((await calls(page)).includes('core_here_enable'), 'turned on after Continue');
    assert.equal(await page.$eval('#pill-text', (x) => x.textContent), 'Setting up');
    assert.equal(await page.evaluate(() => localStorage.getItem('teknik.coreUrl')), 'here');
    seen.length = 0;
    const next = await open();
    await next.goto(`${base()}/connect.html`).catch(() => {});
    await waitSeen('__native/core-here?open=1');
    seen.length = 0;
    await ctx.close();
  }
});

test('where Teknik Core cannot run here (phone build), that choice is last, says why and cannot be picked', { skip }, async () => {
  const { page, errors, ctx } = await fresh({ coreHere: false });
  await page.goto(`${base()}/`);
  await sheet(page);
  assert.deepEqual(await page.$$eval('[data-choice]', (els) => els.map((e) => e.dataset.choice)), ['core', 'provider', 'here'], 'the one that cannot run here is last');
  assert.deepEqual(await pressed(page), ['false', 'true', 'false'], 'a choice that works is preselected');
  assert.match(await page.$eval('#here-no', (el) => el.textContent), /Windows, macOS or Linux/);
  assert.equal(await page.$('#here-download'), null, 'no download link inside the app');
  const pad = await page.$eval('#here-no', (el) => parseFloat(getComputedStyle(el).paddingLeft));
  assert.ok(pad >= 40, `the reason lines up with the card text (padding ${pad})`);
  await page.click('#choice-here');
  assert.deepEqual(await pressed(page), ['false', 'true', 'false'], 'tapping it changes nothing');
  assert.equal(await page.$('#here-ok'), null);
  assert.equal(await page.$eval('#setup-next', (b) => b.disabled), false, 'Continue goes on with the provider');
  assert.deepEqual(seen, []);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('changing later: same choices, none pressed, the current one marked, keep what I have', { skip }, async () => {
  const { page, errors, ctx } = await fresh();
  await page.goto(`${base()}/index.html#/setup/change`);
  await page.evaluate(() => localStorage.setItem('teknik.coreUrl', 'here'));
  await page.goto(`${base()}/connect.html?change=1`); // Teknik menu > Change server (older builds) lands here too
  await sheet(page);
  await sleep(200);
  assert.deepEqual(seen, [], 'changing does not open anything by itself');
  assert.deepEqual(await pressed(page), ['false', 'false', 'false'], 'still nothing preselected');
  assert.equal(await page.$eval('#choice-here .now', (el) => el.textContent), 'Current');
  // Moving away from Core here says it keeps running and links to where it is turned off.
  await page.click('#choice-provider');
  assert.ok(await page.$('#here-still'));
  await page.click('#open-computer');
  await page.waitForSelector('#setup-sheet', { hidden: true });
  await page.waitForFunction(() => location.pathname === '/models/this/settings');
  // Keep what I have: back to the normal start, which opens Core here again.
  await page.goto(`${base()}/index.html#/setup/change`);
  await sheet(page);
  await page.click('#keep-link');
  await waitSeen('__native/core-here?open=1');
  seen.length = 0;
  // Opened for This computer on purpose (Teknik menu > This computer... in older builds): its page.
  await page.goto(`${base()}/connect.html?change=1&choice=here`);
  await page.waitForFunction(() => location.pathname === '/models/this');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('signed in to a Teknik Core: lending this GPU to it comes first, names it, and keeps the chat on it', { skip }, async () => {
  const { page: first, errors, ctx, open } = await fresh();
  await first.goto(`${base()}/index.html#/setup/change`);
  await first.evaluate(() => localStorage.setItem('teknik.coreUrl', 'https://core.example.com'));
  const page = await open();
  await page.goto(`${base()}/index.html#/setup/change`);
  await sheet(page);
  assert.equal(await page.$eval('#choice-core .now', (el) => el.textContent), 'Current');
  await page.click('#choice-here');
  const order = await page.$$eval('#here-ok .setup-subopt', (ls) => ls.map((l) => [l.querySelector('input').id, l.querySelector('b').textContent]));
  assert.deepEqual(order[0], ['here-attach', "Use this computer's GPU for core.example.com"]);
  assert.equal(order[1][0], 'here-local');
  assert.equal(await page.$eval('#here-attach', (r) => r.checked), true);
  await page.click('#setup-next');
  for (let i = 0; i < 100 && !(await calls(page)).includes('core_here_enable'); i++) await sleep(30);
  assert.ok((await calls(page)).includes('core_here_enable'));
  assert.equal(await page.evaluate(() => localStorage.getItem('teknik.coreUrl')), 'https://core.example.com', 'the chat stays on that Core');
  assert.deepEqual(errors, []);
  await ctx.close();
});

// ---------- packages/connect on its own ----------

test('address rules: https anywhere, http only on your own network, no default address', () => {
  assert.equal(TC.normalizeAddress(''), null);
  assert.deepEqual(TC.normalizeAddress('core.example.com/path'), { url: 'https://core.example.com' });
  assert.deepEqual(TC.normalizeAddress('http://192.168.1.20:3000'), { url: 'http://192.168.1.20:3000' });
  assert.deepEqual(TC.normalizeAddress('http://100.101.2.3'), { url: 'http://100.101.2.3' });
  assert.deepEqual(TC.normalizeAddress('http://box.tail1234.ts.net'), { url: 'http://box.tail1234.ts.net' });
  assert.match(TC.normalizeAddress('http://example.com').error, /https/);
  assert.match(TC.normalizeAddress('ftp://example.com').error, /https/);
  assert.match(TC.normalizeAddress('https://exa mple.com').error, /not a valid/);
  // The shared list (the Code view and the extension use it; the app's sheet words its own choices).
  assert.deepEqual(TC.choices({ desktop: false }).map((c) => c.id), ['chat', 'core'], 'only desktop offers Core here');
  assert.deepEqual(TC.choices({ desktop: true }).map((c) => c.id), ['chat', 'core', 'here']);
  assert.doesNotMatch(fs.readFileSync(FORM, 'utf8'), /teknik\.sh/, 'no hosted address');
});

test('checkCore: a Teknik Core, something else, and nothing', async () => {
  const fake = (body, fail) => async () => { if (fail) throw new Error('down'); return { json: async () => body }; };
  assert.equal((await TC.checkCore('https://a', { fetch: fake({ service: 'teknik-core', ok: true }) })).service, 'teknik-core');
  await assert.rejects(TC.checkCore('https://a', { fetch: fake({ service: 'other' }) }), (e) => e.code === 'not_core');
  await assert.rejects(TC.checkCore('https://a', { fetch: fake(null, true) }), (e) => e.code === 'unreachable');
  assert.match(TC.checkMessage({ code: 'not_core' }, 'https://a'), /not a Teknik Core/);
  assert.match(TC.checkMessage({ code: 'unreachable' }, 'https://a'), /Could not reach https:\/\/a/);
});

// A scripted Core for the device link: answers in turn, recording each request.
function scripted(answers) {
  const calls = [];
  const f = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    const [status, json] = answers.shift();
    return { status, ok: status >= 200 && status < 300, json: async () => json };
  };
  return { f, calls };
}
const START = [201, { device_code: 'tkd_x', user_code: 'ABCD-EFGH', verify_url: 'https://c/link', verify_url_complete: 'https://c/link?code=ABCD-EFGH', interval: 5, expires_in: 600 }];

test('device link: start, show the code, keep polling while pending, slow down, then the key', async () => {
  const { f, calls } = scripted([START, [400, { error: { type: 'authorization_pending' } }], [429, { error: { type: 'slow_down' } }],
    [200, { api_key: 'tk_123', key_id: 'k', name: 'Teknik Code view (pc)', scopes: ['chat'], core: 'https://other', user: { name: 'me' } }]]);
  const sleeps = []; let shown = null;
  const r = await TC.deviceLink({ core: 'https://c/', name: 'Teknik Code view (pc)', client: 'code', host: 'pc', fetch: f, sleep: async (ms) => { sleeps.push(ms); }, onCode: (c) => { shown = c; } });
  assert.equal(r.api_key, 'tk_123');
  assert.equal(shown.user_code, 'ABCD-EFGH'); assert.equal(shown.verify_url_complete, 'https://c/link?code=ABCD-EFGH');
  assert.equal(calls[0].url, 'https://c/api/device/start');
  assert.deepEqual(calls[0].body, { name: 'Teknik Code view (pc)', client: 'code', host: 'pc', scopes: ['chat', 'conversations', 'files', 'tools'] });
  assert.ok(calls.slice(1).every((c) => c.url === 'https://c/api/device/token' && c.body.device_code === 'tkd_x'));
  assert.deepEqual(sleeps, [5000, 5000, 10000], 'adds 5 s after slow_down');
});

test('device link: full access when asked, and every final answer stops with its own message', async () => {
  const { f, calls } = scripted([START, [200, { api_key: 'tk_1' }]]);
  await TC.deviceLink({ core: 'https://c', name: 'teknik CLI', client: 'cli', scopes: null, fetch: f, sleep: async () => {} });
  assert.equal(calls[0].body.scopes, null);
  for (const [status, type, re] of [[403, 'access_denied', /turned down/], [410, 'expired_token', /expired/], [400, 'invalid_grant', /./], [429, 'rate_limited', /Too many/]]) {
    const s = scripted([START, [status, { error: { type, message: 'm' } }]]);
    const err = await TC.deviceLink({ core: 'https://c', name: 'x', fetch: s.f, sleep: async () => {} }).then(() => null, (e) => e);
    assert.equal(err.code, type); assert.match(TC.deviceLinkMessage(err), re);
  }
  const old = scripted([[404, {}]]);
  const err = await TC.deviceLink({ core: 'https://c', name: 'x', fetch: old.f }).then(() => null, (e) => e);
  assert.equal(err.code, 'not_supported'); assert.match(TC.deviceLinkMessage(err), /too old/);
});
