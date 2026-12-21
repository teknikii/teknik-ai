'use strict';
// First run of the desktop app (desktop/connect, plan section 4.6): three equal choices with nothing preselected,
// each one leading where it should, the choice remembered for the next start, and the same page changing it later
// (Teknik menu > Change server, ?change=1). "Run Teknik Core on this computer" hands over to Rust through the
// internal addresses __native/core-here?use=local|attach and ?open=1 (Rust cancels them; here a stand-in server
// records them). Also packages/connect on its own: address rules and the device link client.
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const path = require('path');
const TC = require('../packages/connect');

const CHROME = process.env.CHROME || '/usr/lib/chromium/chromium';
const PUPPETEER = process.env.PUPPETEER_CORE || '/srv/apps/luna/node_modules/puppeteer-core';
let puppeteer = null;
try { puppeteer = require(PUPPETEER); } catch { /* skip */ }
const skip = !(puppeteer && fs.existsSync(CHROME)) && 'no chromium/puppeteer-core';
const ROOT = path.join(__dirname, '..');
const CONNECT = path.join(ROOT, 'desktop', 'connect');
const FORM = path.join(ROOT, 'packages', 'connect', 'index.js');

const listen = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));

// Stand-in for the bundled origin: the start page, a stub chat app (index.html) and the __native addresses.
function bundle(seen) {
  return http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const name = u.pathname.replace(/^\//, '') || 'connect.html';
    if (name.startsWith('__native/')) { seen.push(name + u.search); res.writeHead(204); return res.end(); }
    if (name === 'index.html') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end('<!doctype html><title>chat</title><h1 id="chat">own AI chat</h1>'); }
    const file = name === 'connect-form.js' ? FORM : path.join(CONNECT, path.basename(name));
    if (!fs.existsSync(file)) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-type': name.endsWith('.js') ? 'text/javascript' : name.endsWith('.svg') ? 'image/svg+xml' : 'text/html' });
    fs.createReadStream(file).pipe(res);
  });
}

// The v2 marker (docs/contracts.md section 28) as the desktop app injects it; coreHere false is a phone.
const shim = (coreHere) => `Object.defineProperty(window, 'teknikNative', { value: Object.freeze({ app: 'teknik', apiVersion: 2, version: '0.8.0', platform: 'linux',
  features: Object.freeze({ code: ${coreHere}, coreHere: ${coreHere}, coreHereOn: false }), recentFolders: [], changeServer() {}, openCode() {}, openRecent() {}, openComputer() {} }) });`;

let browser; let srv; let port; const seen = [];
test.before(async () => {
  if (skip) return;
  srv = bundle(seen); port = await listen(srv);
  browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox'] });
});
test.after(async () => { if (browser) await browser.close(); if (srv) srv.close(); });

async function fresh(opts = {}) {
  const ctx = await browser.createBrowserContext(); // own localStorage: a first launch
  const page = await ctx.newPage();
  await page.evaluateOnNewDocument(shim(opts.coreHere !== false));
  const errors = []; page.on('pageerror', (e) => errors.push(e.message));
  const asked = []; page.on('request', (r) => { if (r.url().includes('/__native/')) asked.push(r.url()); }); // with #fragment
  return { page, errors, ctx, asked };
}
const base = () => `http://127.0.0.1:${port}`;
const pressed = (page) => page.$$eval('.choice', (bs) => bs.map((b) => b.getAttribute('aria-pressed')));
const panelsShown = (page) => page.$$eval('.panel', (ps) => ps.filter((p) => !p.hidden).map((p) => p.id));
const waitSeen = async (want) => { for (let i = 0; i < 100 && !seen.includes(want); i++) await new Promise((r) => setTimeout(r, 30)); assert.ok(seen.includes(want), `${want} in ${JSON.stringify(seen)}`); };

test('first run: three equal choices, nothing preselected, no panel open, nothing happens on its own', { skip }, async () => {
  const { page, errors, ctx } = await fresh();
  await page.goto(`${base()}/connect.html`);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(new URL(page.url()).pathname, '/connect.html', 'stays on the start page');
  const titles = await page.$$eval('.choice strong', (s) => s.map((x) => x.textContent));
  assert.deepEqual(titles, ['Just chat', 'Connect to a Teknik Core', 'Run Teknik Core on this computer']);
  assert.deepEqual(titles, TC.CHOICES.map((c) => c.title), 'titles match the shared list');
  assert.deepEqual(await pressed(page), ['false', 'false', 'false'], 'no choice is preselected');
  assert.deepEqual(await panelsShown(page), [], 'no choice is opened');
  assert.equal(await page.$$eval('.choice', (bs) => bs.filter((b) => b.disabled).length), 0, 'all three can be picked');
  const blurbs = await page.$$eval('.choice .blurb', (s) => s.map((x) => x.textContent));
  assert.ok(blurbs.every(Boolean), 'each choice explains itself');
  assert.equal(await page.$('.now'), null, 'no "Now" badge on a first run');
  assert.deepEqual(seen, [], 'nothing native was asked');
  assert.equal(await page.evaluate(() => localStorage.getItem('teknik.coreUrl')), null, 'nothing saved');
  // Picking one opens only its panel; picking another moves the selection.
  await page.click('#choice-here');
  assert.deepEqual(await pressed(page), ['false', 'false', 'true']);
  assert.deepEqual(await panelsShown(page), ['panel-here']);
  await page.click('#choice-chat');
  assert.deepEqual(await pressed(page), ['true', 'false', 'false']);
  assert.deepEqual(await panelsShown(page), ['panel-chat']);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('Just chat opens the bundled app in own-AI mode and is remembered', { skip }, async () => {
  const { page, errors, ctx } = await fresh();
  await page.goto(`${base()}/connect.html`);
  await page.click('#choice-chat');
  await Promise.all([page.waitForNavigation(), page.click('#local')]);
  assert.equal(new URL(page.url()).pathname, '/index.html');
  assert.equal(await page.evaluate(() => localStorage.getItem('teknik.coreUrl')), 'local');
  await Promise.all([page.waitForNavigation(), page.goto(`${base()}/connect.html`)]).catch(() => {});
  if (new URL(page.url()).pathname !== '/index.html') await page.waitForNavigation();
  assert.equal(new URL(page.url()).pathname, '/index.html', 'next start goes straight to chat');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('Run Teknik Core on this computer hands over to Rust (local or attach), and next start opens it', { skip }, async () => {
  for (const [btn, use] of [['#here-local', 'local'], ['#here-attach', 'attach']]) {
    const { page, ctx } = await fresh();
    await page.goto(`${base()}/connect.html`);
    await page.click('#choice-here');
    const text = await page.$eval('#panel-here', (el) => el.innerText);
    assert.match(text, /about 60 MB/); assert.match(text, /only the models you pick/); assert.match(text, /only if you tick/);
    await page.click(btn);
    await waitSeen(`__native/core-here?use=${use}`);
    assert.equal(await page.evaluate(() => localStorage.getItem('teknik.coreUrl')), 'here');
    seen.length = 0;
    await page.goto(`${base()}/connect.html`).catch(() => {});
    await waitSeen('__native/core-here?open=1');
    seen.length = 0;
    await ctx.close();
  }
});

test('where Teknik Core cannot run here (phone build), that choice says why and cannot start', { skip }, async () => {
  const { page, errors, ctx } = await fresh({ coreHere: false });
  await page.goto(`${base()}/connect.html`);
  assert.deepEqual(await pressed(page), ['false', 'false', 'false']);
  await page.click('#choice-here');
  assert.equal(await page.$eval('#here-ok', (el) => el.hidden), true);
  assert.match(await page.$eval('#here-no', (el) => el.textContent), /Windows, macOS or Linux/);
  assert.deepEqual(seen, []);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('changing later: same three choices, none pressed, the current one marked, keep what I have', { skip }, async () => {
  const { page, errors, ctx, asked } = await fresh();
  await page.goto(`${base()}/connect.html?change=1`);
  await page.evaluate(() => localStorage.setItem('teknik.coreUrl', 'here'));
  await page.goto(`${base()}/connect.html?change=1`);
  await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual(seen, [], 'change=1 does not open anything by itself');
  assert.deepEqual(await pressed(page), ['false', 'false', 'false'], 'still nothing preselected');
  assert.equal(await page.$eval('#choice-here .now', (el) => el.textContent), 'Current');
  // Moving away from Core here says it keeps running and links to its settings.
  await page.click('#choice-chat');
  assert.equal(await page.$eval('#here-still', (el) => el.hidden), false);
  await page.click('#open-computer');
  await waitSeen('__native/computer');
  assert.ok(asked.some((u) => u.endsWith('/__native/computer#settings')), JSON.stringify(asked));
  seen.length = 0;
  // Opened for one choice on purpose (Teknik menu > This computer... while it is off).
  await page.goto(`${base()}/connect.html?change=1&choice=here`);
  assert.deepEqual(await panelsShown(page), ['panel-here']);
  // Keep what I have: back to the normal start, which opens Core here again.
  await page.click('#keep-link');
  await waitSeen('__native/core-here?open=1');
  seen.length = 0;
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('signed in to a Teknik Core: lending this GPU to it comes first, names it, and keeps the chat on it', { skip }, async () => {
  const { page, errors, ctx, asked } = await fresh();
  await page.goto(`${base()}/connect.html?change=1`);
  await page.evaluate(() => localStorage.setItem('teknik.coreUrl', 'https://core.example.com'));
  await page.goto(`${base()}/connect.html?change=1&choice=here`);
  const order = await page.$$eval('#here-ok button', (bs) => bs.map((b) => [b.id, b.className, b.textContent]));
  assert.deepEqual(order[0], ['here-attach', 'go', "Use this computer's GPU for core.example.com"]);
  assert.equal(order[1][0], 'here-local');
  assert.match(order[1][1], /secondary/);
  await page.click('#here-attach');
  await waitSeen('__native/core-here?use=attach');
  assert.equal(await page.evaluate(() => localStorage.getItem('teknik.coreUrl')), 'https://core.example.com', 'the chat stays on that Core');
  assert.ok(asked.some((u) => u.endsWith('/__native/core-here?use=attach')), JSON.stringify(asked));
  seen.length = 0;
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
