'use strict';
// Teknik Core dashboard in Chromium with a mock Tauri bridge: first-run wizard (local Core, recommended
// model download with progress, autostart question, start), then every page on desktop and phone.
// Model downloads come from a local stand-in for Hugging Face, so this runs offline.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { ROOT, BIN, HW, dataDir, waitFor, workspace } = require('./core-app-helpers');

const PW = process.env.PLAYWRIGHT_CORE || '/tmp/claude-1001/-srv/3a895e85-f957-5a6e-a91d-0afd13916c91/scratchpad/appvendor/node_modules/playwright-core';
const CHROME = process.env.CHROMIUM || '/usr/bin/chromium';
const SHOTS = process.env.CORE_APP_SHOTS || '';
const skip = !fs.existsSync(PW) || !fs.existsSync(CHROME) ? 'playwright-core or chromium not found' : false;

const { App } = require(path.join(ROOT, 'core-app/runtime/main.js'));
const { createControl } = require(path.join(ROOT, 'core-app/runtime/control.js'));

let app; let ctl; let control; let files; let ui; let browser; const calls = [];

function serve(dir) {
  const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };
  return http.createServer((req, res) => {
    const f = path.join(dir, decodeURIComponent(new URL(req.url, 'http://x').pathname).replace(/^\/+/, '') || 'index.html');
    if (!f.startsWith(dir) || !fs.existsSync(f)) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-type': types[path.extname(f)] || 'application/octet-stream' }); fs.createReadStream(f).pipe(res);
  });
}

test.before(async () => {
  if (skip) return;
  // Stand-in for Hugging Face: every model file is 2 MB of random bytes with its real sha256 given.
  const blobs = new Map();
  files = http.createServer((req, res) => {
    const name = decodeURIComponent(req.url.slice(1));
    const b = blobs.get(name); if (!b) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-length': b.length });
    let i = 0; const step = () => { if (i >= b.length) return res.end(); res.write(b.subarray(i, i + 65536)); i += 65536; setTimeout(step, 15); }; step();
  });
  await new Promise((r) => files.listen(0, '127.0.0.1', r));
  const releases = {
    llamaCpp: () => { throw new Error('preinstalled'); }, llamaSwap: () => { throw new Error('preinstalled'); },
    hfFile: async (repo, file) => { const b = blobs.get(file) || crypto.randomBytes(2 * 1024 * 1024); blobs.set(file, b); return { url: `http://127.0.0.1:${files.address().port}/${encodeURIComponent(file)}`, size: b.length, sha256: crypto.createHash('sha256').update(b).digest('hex') }; },
  };
  app = new App({ data: await dataDir(), resources: ROOT, hw: HW, binDir: BIN, releases, workspace: workspace() });
  ctl = createControl(app);
  control = `http://127.0.0.1:${await ctl.listen(0)}`;
  await app.init();
  ui = serve(path.join(ROOT, 'core-app', 'ui'));
  await new Promise((r) => ui.listen(0, '127.0.0.1', r));
  const { chromium } = require(PW);
  browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
});
test.after(async () => {
  if (skip) return;
  await browser.close(); ui.close(); files.close(); ctl.server.close(); await app.shutdown();
});

async function page(opts = {}) {
  const ctx = await browser.newContext({ viewport: opts.phone ? { width: 390, height: 844 } : { width: 1180, height: 820 }, deviceScaleFactor: SHOTS ? 2 : 1, isMobile: !!opts.phone, hasTouch: !!opts.phone, colorScheme: 'dark' });
  const normal = (cmd) => (cmd === 'runtime_info' ? { control, token: ctl.token } : cmd === 'get_autostart' ? false : null);
  await ctx.exposeFunction('__tauriInvoke', (cmd, args) => { calls.push([cmd, args]); return (opts.invoke || normal)(cmd, args, normal); });
  // Errors cross the exposeFunction bridge as rejected promises; the shell's Err(String) arrives the same way.
  await ctx.addInitScript(() => { window.__tauriWrap = (r) => (r && r.__error ? Promise.reject(r.__error) : r); });
  await ctx.addInitScript(() => { window.__TAURI__ = { core: { invoke: (cmd, args) => window.__tauriInvoke(cmd, args || null).then(window.__tauriWrap) } }; });
  const p = await ctx.newPage();
  const errors = []; p.on('pageerror', (e) => errors.push(e.message)); p.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  await p.goto(`http://127.0.0.1:${ui.address().port}/index.html`);
  return { p, errors, ctx };
}
const shot = async (p, name) => { if (SHOTS) { fs.mkdirSync(SHOTS, { recursive: true }); await p.screenshot({ path: path.join(SHOTS, `${name}.png`) }); } };

test('first run: wizard sets up this computer, downloads the recommended model, asks about autostart, starts the AI', { skip }, async () => {
  const { p, errors } = await page();
  await p.getByText('Use this computer as your Teknik Core').waitFor();
  await shot(p, '01-welcome');
  await p.getByText('Use this computer as your Teknik Core').click();
  await p.getByText('Recommended: Qwen3 VL 30B').waitFor();
  assert.match(await p.locator('main').innerText(), /Radeon RX 6900 XT/);
  await shot(p, '02-pick-model');
  await p.getByRole('button', { name: /Download Qwen3 VL 30B/ }).click();
  await p.locator('.progress').first().waitFor();
  await shot(p, '03-downloading');
  await p.getByRole('button', { name: 'Start my AI' }).waitFor({ timeout: 30000 });
  const auto = p.getByText(/Open Teknik Core when I sign in/);
  assert.ok(await auto.isVisible(), 'asks about starting at login on first run');
  await shot(p, '04-all-set');
  await p.getByRole('button', { name: 'Start my AI' }).click();
  await p.getByText('Your AI is running').waitFor({ timeout: 15000 });
  assert.ok(calls.some(([c, a]) => c === 'set_autostart' && a && a.enabled === true), 'autostart turned on');
  assert.deepEqual(errors, []);
});

test('home: running status, speed after an answer, Open Teknik asks the shell', { skip }, async () => {
  await fetch(`${app.snapshot().endpoint.url}/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'teknik', messages: [{ role: 'user', content: 'hi' }] }) });
  const { p, errors } = await page();
  await p.getByText('Your AI is running').waitFor();
  await p.getByText('42.4 tok/s').waitFor();
  assert.match(await p.locator('main').innerText(), /GPU \(Vulkan\)/);
  await shot(p, '05-home');
  await p.getByRole('button', { name: 'Open Teknik' }).click();
  await waitFor(() => calls.some(([c]) => c === 'open_teknik'));
  assert.deepEqual(errors, []);
});

test('models, connections, logs, settings pages work on desktop and phone without sideways scroll', { skip }, async () => {
  for (const phone of [false, true]) {
    const { p, errors } = await page({ phone });
    await p.getByText('Your AI is running').waitFor();
    const nav = async (name) => { await p.locator('#nav').getByRole('button', { name }).click(); };
    await nav('Models'); await p.getByText('gpt-oss 20B').waitFor();
    const models = await p.locator('main').innerText();
    assert.match(models, /Your models/); assert.match(models, /Recommended for you/); assert.match(models, /Find on Hugging Face/);
    assert.ok((await p.locator('.card.model .chip.on').allInnerTexts()).includes('Main'), 'one installed model holds Main');
    await shot(p, `${phone ? 'phone' : '06'}-models`);
    await nav('Connections'); await p.getByText('Local AI endpoint').waitFor();
    assert.match(await p.locator('main').innerText(), /http:\/\/127\.0\.0\.1:\d+\/v1/);
    await shot(p, `${phone ? 'phone' : '07'}-connections`);
    await nav('Logs'); await p.getByRole('button', { name: 'Copy logs' }).waitFor();
    await shot(p, `${phone ? 'phone' : '08'}-logs`);
    await nav('Settings'); await p.getByText('Start the AI when Teknik Core starts').waitFor();
    await shot(p, `${phone ? 'phone' : '09'}-settings`);
    const overflow = await p.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.ok(overflow <= 0, `no sideways scroll (${overflow}px)`);
    assert.deepEqual(errors, []);
  }
});

test('stop from the dashboard reaches the engine and the tray status', { skip }, async () => {
  const { p } = await page();
  await p.getByText('Your AI is running').waitFor();
  await p.getByRole('button', { name: 'Stop', exact: true }).click();
  await p.getByText('Your AI is stopped').waitFor();
  assert.equal(app.engine.state.status, 'stopped');
  assert.equal(app.statusText(), 'AI is stopped');
});

test('start: the runtime is not ready for about 2 s, the window waits and then loads', { skip }, async () => {
  const t0 = Date.now(); let asked = 0;
  const { p, errors } = await page({ invoke: (cmd, args, normal) => {
    if (cmd === 'runtime_info') { asked++; if (Date.now() - t0 < 2000) return { __error: 'starting' }; }
    return normal(cmd, args);
  } });
  await p.getByText('Starting Teknik Core...').waitFor({ timeout: 1500 });
  await p.locator('#nav').waitFor();
  await p.getByText(/Your AI is (running|stopped)|Use this computer as your Teknik Core/).first().waitFor({ timeout: 15000 });
  assert.ok(asked >= 3, `kept asking (${asked})`);
  assert.equal(await p.getByText('could not start').count(), 0);
  assert.deepEqual(errors, []);
});

test('start: a fatal runtime error shows the reason, Try again, Copy details and the log', { skip }, async () => {
  const log = ['teknik-core-runtime: starting', 'Error: listen EADDRINUSE: address already in use 127.0.0.1:5432'];
  const { p, ctx, errors } = await page({ invoke: (cmd, args, normal) => {
    if (cmd === 'runtime_info') return { __error: 'fatal: the database did not start (port 5432 is in use)' };
    if (cmd === 'runtime_log') return log;
    return normal(cmd, args);
  } });
  await p.getByText('Teknik Core could not start').waitFor();
  const text = await p.locator('main').innerText();
  assert.match(text, /port 5432 is in use/);
  assert.match(text, /EADDRINUSE/);
  assert.ok(await p.getByRole('button', { name: 'Try again' }).isVisible());
  await ctx.grantPermissions(['clipboard-read', 'clipboard-write']);
  await p.getByRole('button', { name: 'Copy details' }).click();
  await p.getByRole('button', { name: 'Copied' }).waitFor();
  const copied = await p.evaluate(() => navigator.clipboard.readText());
  assert.match(copied, /Reason: the database did not start/); assert.match(copied, /EADDRINUSE/);
  await shot(p, '10-start-error');
  assert.deepEqual(errors, []);
});
