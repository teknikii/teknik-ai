'use strict';
// Teknik Core desktop Models page: your models (roles, edit, delete), recommended, and Hugging Face search
// (plain + Uncensored, badges, quant sheet, download for a role). Offline: fake Hugging Face from fixtures.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const zlib = require('zlib');
const crypto = require('crypto');

const FX = path.join(__dirname, 'fixtures', 'hf');
const HEADER = zlib.gunzipSync(fs.readFileSync(path.join(FX, 'qwen3-0.6b-header.gguf.gz')));
// Fake Hugging Face (must exist before hf-models is loaded: it reads HF_ENDPOINT once).
const blobs = new Map();
const hub = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/api/models') {
    const s = u.searchParams.get('search') || '';
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(fs.readFileSync(path.join(FX, /abliterat|uncensor|heretic|hermes|dolphin/.test(s) ? 'search-adult.json' : 'search-qwen3.json')));
  }
  if (/\/tree\/main$/.test(u.pathname)) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(fs.readFileSync(path.join(FX, 'tree-ggml-org_Qwen3-0.6B-GGUF.json'))); }
  if (u.pathname.startsWith('/blob/')) { const b = blobs.get(u.pathname.slice(6)); res.writeHead(200, { 'content-length': b.length }); return res.end(b); }
  if (/\/resolve\/main\//.test(u.pathname)) {
    const m = String(req.headers.range || '').match(/bytes=(\d+)-(\d+)?/);
    const a = m ? Number(m[1]) : 0; const b = m && m[2] ? Number(m[2]) + 1 : HEADER.length;
    res.writeHead(m ? 206 : 200); return res.end(HEADER.subarray(a, Math.min(b, HEADER.length)));
  }
  res.writeHead(404); res.end('{}');
});
const ready = new Promise((r) => hub.listen(0, '127.0.0.1', () => { process.env.HF_ENDPOINT = `http://127.0.0.1:${hub.address().port}`; r(); }));

const PW = process.env.PLAYWRIGHT_CORE || '/tmp/claude-1001/-srv/3a895e85-f957-5a6e-a91d-0afd13916c91/scratchpad/appvendor/node_modules/playwright-core';
const CHROME = process.env.CHROMIUM || '/usr/bin/chromium';
const SHOTS = process.env.HF_SHOTS || '';
const skip = !fs.existsSync(PW) || !fs.existsSync(CHROME) ? 'playwright-core or chromium not found' : false;
let app; let ctl; let control; let ui; let browser;

test.before(async () => {
  if (skip) return;
  await ready;
  const { ROOT, BIN, HW, dataDir, workspace } = require('./core-app-helpers');
  const { App } = require(path.join(ROOT, 'packages/core-runtime/main.js'));
  const { createControl } = require(path.join(ROOT, 'packages/core-runtime/control.js'));
  const releases = {
    llamaCpp: () => { throw new Error('preinstalled'); }, llamaSwap: () => { throw new Error('preinstalled'); },
    hfFile: async (repo, file) => { const b = blobs.get(file) || crypto.randomBytes(256 * 1024); blobs.set(file, b); return { url: `${process.env.HF_ENDPOINT}/blob/${file}`, size: b.length, sha256: crypto.createHash('sha256').update(b).digest('hex') }; },
  };
  const data = await dataDir({ models: ['qwen3-4b'], settings: { mode: 'attach', attach: { core: 'http://127.0.0.1:9', token: 'tn_test', name: 'test-pc' } } });
  app = new App({ data, resources: ROOT, hw: HW, binDir: BIN, releases, workspace: workspace() });
  ctl = createControl(app); control = `http://127.0.0.1:${await ctl.listen(0)}`;
  await app.init();
  ui = http.createServer((req, res) => {
    const u = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    // RD1: the one look (app/tokens.css, its font) and the window frame sit next to computer/ in the app bundle.
    const beside = { '/tokens.css': 'app/tokens.css', '/fonts/onest-latin.woff2': 'app/fonts/onest-latin.woff2', '/shell/frame.js': 'desktop/shell/frame.js', '/shell/frame.css': 'desktop/shell/frame.css' }[u];
    const f = beside ? path.join(ROOT, beside) : path.join(ROOT, 'desktop', 'computer', u.replace(/^\/+/, '') || 'index.html');
    if (!fs.existsSync(f)) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-type': { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' }[path.extname(f)] || 'application/octet-stream' }); fs.createReadStream(f).pipe(res);
  });
  await new Promise((r) => ui.listen(0, '127.0.0.1', r));
  browser = await require(PW).chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
});
test.after(async () => { if (skip) return; await browser.close(); ui.close(); hub.close(); ctl.server.close(); await app.shutdown(); });

async function open(phone = false) {
  const ctx = await browser.newContext({ viewport: phone ? { width: 390, height: 844 } : { width: 1180, height: 860 }, deviceScaleFactor: SHOTS ? 2 : 1, isMobile: phone, hasTouch: phone, colorScheme: 'dark' });
  await ctx.exposeFunction('__tauriInvoke', (cmd) => (cmd === 'runtime_info' ? { control, token: ctl.token } : null));
  await ctx.addInitScript(() => { window.__TAURI__ = { core: { invoke: (cmd, args) => window.__tauriInvoke(cmd, args || null) } }; });
  const p = await ctx.newPage(); const errors = [];
  p.on('pageerror', (e) => errors.push(e.message)); p.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  await p.goto(`http://127.0.0.1:${ui.address().port}/index.html`);
  await p.locator('#nav button[data-page="models"]').click();
  await p.getByText('Your models').waitFor();
  return { p, errors, ctx };
}
const shot = async (p, name) => { if (SHOTS) { fs.mkdirSync(SHOTS, { recursive: true }); await p.screenshot({ path: path.join(SHOTS, `${name}.png`), fullPage: true }); } };
const roles = async () => (await (await fetch(`${control}/models`, { headers: { 'x-teknik-control': ctl.token } })).json()).roles;

test('your models show roles; search Hugging Face, open a repo, download a quant as Coder', { skip }, async () => {
  const { p, errors } = await open();
  const mine = p.locator('.card.model', { hasText: 'Qwen3 4B' }).first();
  assert.ok((await mine.locator('.chip.on').allInnerTexts()).includes('Main'), 'the only model is Main');
  await p.getByPlaceholder(/Search Hugging Face/).fill('qwen3 0.6b');
  await p.getByRole('button', { name: 'Search', exact: true }).click();
  await p.getByText('unsloth/Qwen3-0.6B-GGUF').waitFor();
  await shot(p, 'models-search');
  await p.getByText('unsloth/Qwen3-0.6B-GGUF').click();
  await p.locator('.sheet .quant').first().waitFor();
  assert.match(await p.locator('.sheet').innerText(), /qwen3, 28 layers/);
  assert.match(await p.locator('.sheet .quant', { hasText: 'Recommended' }).innerText(), /Q8_0/);
  await shot(p, 'models-detail');
  await p.locator('.sheet select').selectOption('coder');
  await p.locator('.sheet').getByRole('button', { name: 'Download' }).click();
  const r = await (async () => { for (let i = 0; i < 100; i++) { const x = await roles(); if (x.coder && x.coder !== x.main) return x; await new Promise((res) => setTimeout(res, 100)); } return roles(); })();
  assert.match(r.coder, /qwen3-0\.6b-gguf-q8-0/);
  await p.locator('.card.model', { hasText: 'Qwen3-0.6B (Q8_0)' }).waitFor();
  assert.deepEqual(errors, []);
});

test('Uncensored quick search shows 18+ and Uncensored badges and hides nothing', { skip }, async () => {
  const { p, errors } = await open();
  await p.getByRole('button', { name: 'Uncensored', exact: true }).click();
  await p.locator('.hf-row').first().waitFor();
  const raw = JSON.parse(fs.readFileSync(path.join(FX, 'search-adult.json'), 'utf8'));
  assert.equal(await p.locator('.hf-row').count(), raw.length);
  assert.ok(await p.locator('.hf-row .badge.bad', { hasText: '18+' }).count() >= raw.length);
  assert.ok(await p.locator('.hf-row .badge', { hasText: 'Uncensored' }).count() >= 1);
  await shot(p, 'models-uncensored');
  assert.deepEqual(errors, []);
});

test('edit tuning, swap a role, and the phone layout has no sideways scroll', { skip }, async () => {
  const { p, errors } = await open();
  const card = p.locator('.card.model', { hasText: 'Qwen3 4B' }).first();
  await card.getByRole('button', { name: 'Edit' }).click();
  await p.locator('.sheet input[type=number]').first().fill('8192');
  await shot(p, 'models-edit');
  await p.locator('.sheet').getByRole('button', { name: 'Save' }).click();
  for (let i = 0; i < 50 && !(await p.locator('.sheet').count() === 0); i++) await p.waitForTimeout(100);
  const tun = (await (await fetch(`${control}/models`, { headers: { 'x-teknik-control': ctl.token } })).json()).tuning['qwen3-4b'];
  assert.equal(tun.ctx, 8192); assert.equal(tun.auto, false);
  const before = (await (await fetch(`${control}/models`, { headers: { 'x-teknik-control': ctl.token } })).json()).assigned;
  const target = before.coder === 'qwen3-4b' ? 'Quick' : 'Coder'; const key = target === 'Quick' ? 'fast' : 'coder';
  await card.getByRole('button', { name: target }).click();
  for (let i = 0; i < 50 && (await (await fetch(`${control}/models`, { headers: { 'x-teknik-control': ctl.token } })).json()).assigned[key] !== 'qwen3-4b'; i++) await p.waitForTimeout(100);
  assert.equal((await (await fetch(`${control}/models`, { headers: { 'x-teknik-control': ctl.token } })).json()).assigned[key], 'qwen3-4b');
  const phone = await open(true);
  const sw = await phone.p.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert.ok(sw <= 0, `no sideways scroll (${sw}px)`);
  await shot(phone.p, 'models-phone');
  assert.deepEqual([...errors, ...phone.errors], []);
});

test('paste a Hugging Face link: the linked quant is preselected with fit, a bad link explains itself, download as Quick', { skip }, async () => {
  const { p, errors } = await open();
  const card = p.locator('[data-action="models.link"]');
  await card.getByPlaceholder(/huggingface\.co/).fill('https://evil.example/owner/repo');
  await card.getByRole('button', { name: 'Check' }).click();
  await card.getByText('only huggingface.co links are supported').waitFor();
  await card.getByPlaceholder(/huggingface\.co/).fill('https://huggingface.co/ggml-org/Qwen3-0.6B-GGUF/blob/main/Qwen3-0.6B-Q4_0.gguf');
  await card.getByRole('button', { name: 'Check' }).click();
  await card.locator('.quant').first().waitFor();
  assert.match(await card.innerText(), /ggml-org\/Qwen3-0\.6B-GGUF\s+qwen3, 28 layers/);
  assert.equal(await card.locator('.quant input:checked').getAttribute('value'), 'Q4_0', 'the linked file is preselected');
  assert.ok(await card.locator('.quant .badge', { hasText: 'Fits easily' }).count() >= 1, 'quant badges use the fit rule');
  await shot(p, 'models-link');
  await card.locator('select').selectOption('fast');
  await card.getByRole('button', { name: 'Download' }).click();
  const r = await (async () => { for (let i = 0; i < 100; i++) { const x = await roles(); if (x.fast && /q4-0/.test(x.fast)) return x; await new Promise((res) => setTimeout(res, 100)); } return roles(); })();
  assert.match(r.fast, /qwen3-0\.6b-gguf-q4-0/);
  assert.deepEqual(errors.filter((e) => !/status of 400/.test(e)), [], 'only the bad link answered 400');
});

test('M2 screens: Voice and Images says why a part is not available, Away from home shows Tailscale and the joined Core, GPU says not available instead of 0', { skip }, async () => {
  const hw = app.engine.o.hw;
  app.engine.o.hw = { ...hw, arch: 'arm64' }; // an ARM Linux computer: no image server build
  app.o.tailscale = async () => ({ installed: true, running: true, state: 'Running', dnsName: 'desk.tail1.ts.net', ip: '100.64.0.1', serving: [{ url: 'https://desk.tail1.ts.net', target: `http://127.0.0.1:${app.settings.get().core.port}` }] });
  try {
    const { p, errors } = await open();
    const extras = p.locator('.card', { hasText: 'Voice: talk and listen' });
    await extras.getByText('Images: not available on this computer').waitFor();
    assert.match(await extras.locator('[data-unavailable]').allInnerTexts().then((x) => x.join(' ')), /no Linux build for ARM computers/);
    assert.equal(await extras.locator('input[type=checkbox]').nth(1).isDisabled(), true);
    await p.locator('#nav button[data-page="connections"]').click();
    const card = p.locator('[data-action="remote.status"]');
    await card.getByText('Tailscale connected').waitFor();
    // This app joined a server Core: the phone uses that Core; Tailscale on this computer is shown too.
    assert.match(await card.innerText(), /desk\.tail1\.ts\.net/);
    assert.match(await card.innerText(), /Your phone uses the Teknik Core this computer joined: open http:\/\/127\.0\.0\.1:9/);
    await shot(p, 'connections-away');
    await p.locator('#nav button[data-page="home"]').click();
    const gpu = p.locator('[data-gpu]');
    await gpu.waitFor();
    assert.match(await gpu.innerText(), /use not available|in use|of /);
    assert.doesNotMatch(await gpu.innerText(), /^0 MB/m);
    assert.deepEqual(errors, []);
  } finally { app.engine.o.hw = hw; delete app.o.tailscale; }
});
