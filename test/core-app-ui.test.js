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
const { serveBundle, shim: bundleShim } = require('./desktop-bundle-helper');

const PW = process.env.PLAYWRIGHT_CORE || '/tmp/claude-1001/-srv/3a895e85-f957-5a6e-a91d-0afd13916c91/scratchpad/appvendor/node_modules/playwright-core';
const CHROME = process.env.CHROMIUM || '/usr/bin/chromium';
const SHOTS = process.env.CORE_APP_SHOTS || '';
const skip = !fs.existsSync(PW) || !fs.existsSync(CHROME) ? 'playwright-core or chromium not found' : false;

const { App } = require(path.join(ROOT, 'packages/core-runtime/main.js'));
const { createControl } = require(path.join(ROOT, 'packages/core-runtime/control.js'));

let app; let ctl; let control; let files; let ui; let bundle; let browser; const bundleSeen = []; const calls = []; const hfCalls = []; let extraFolder;
process.env.TEKNIK_NO_SHARED_FOLDERS = '1'; // only the folders this test sets up

function serve(dir) {
  const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.woff2': 'font/woff2' };
  return http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    // The old tray app's page and what it links (RD2: inside Teknik, This computer is the app's own page; see below).
    const beside = { '/shell/rail.js': 'desktop/shell/rail.js', '/shell/rail.css': 'desktop/shell/rail.css',
      // RD1: the one look (app/tokens.css and its font) and the window frame, as copy-app.mjs lays them out.
      '/tokens.css': 'app/tokens.css', '/fonts/onest-latin.woff2': 'app/fonts/onest-latin.woff2', '/shell/frame.js': 'desktop/shell/frame.js', '/shell/frame.css': 'desktop/shell/frame.css' }[u.pathname];
    if (beside) { res.writeHead(200, { 'content-type': types[path.extname(beside)] || 'text/plain' }); return fs.createReadStream(path.join(ROOT, beside)).pipe(res); }
    // /index.html is how the old Teknik Core tray app loads it, /computer/index.html how Teknik's computer window does.
    const f = path.join(dir, decodeURIComponent(u.pathname).replace(/^\/+(computer\/)?/, '') || 'index.html');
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
    hfFile: async (repo, file) => { hfCalls.push(file); const b = blobs.get(file) || crypto.randomBytes(2 * 1024 * 1024); blobs.set(file, b); return { url: `http://127.0.0.1:${files.address().port}/${encodeURIComponent(file)}`, size: b.length, sha256: crypto.createHash('sha256').update(b).digest('hex') }; },
  };
  // A folder with gpt-oss 20B already in it (as the headless installer leaves it): a sparse file of the real size.
  extraFolder = fs.mkdtempSync(path.join(require('os').tmpdir(), 'tk-found-'));
  const f = path.join(extraFolder, 'gpt-oss-20b-MXFP4.gguf'); fs.closeSync(fs.openSync(f, 'w')); fs.truncateSync(f, 12110000000);
  app = new App({ data: await dataDir({ settings: { modelFolders: [extraFolder] } }), resources: ROOT, hw: HW, binDir: BIN, releases, workspace: workspace() });
  ctl = createControl(app);
  control = `http://127.0.0.1:${await ctl.listen(0)}`;
  await app.init();
  ui = serve(path.join(ROOT, 'desktop', 'computer'));
  await new Promise((r) => ui.listen(0, '127.0.0.1', r));
  // RD2: inside Teknik, This computer is a part of the one app (Computers and models), at the bundled origin.
  bundle = serveBundle(bundleSeen);
  await new Promise((r) => bundle.listen(0, '127.0.0.1', r));
  const { chromium } = require(PW);
  browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
});
test.after(async () => {
  if (skip) return;
  await browser.close(); ui.close(); bundle.close(); files.close(); ctl.server.close(); await app.shutdown();
  fs.rmSync(extraFolder, { recursive: true, force: true });
});

async function page(opts = {}) {
  const ctx = await browser.newContext({ viewport: opts.phone ? { width: 390, height: 844 } : { width: 1180, height: 820 }, deviceScaleFactor: SHOTS ? 2 : 1, isMobile: !!opts.phone, hasTouch: !!opts.phone, colorScheme: 'dark' });
  const c = opts.control || { control, token: ctl.token };
  // The old tray app's command names, and Teknik's (computer window, core_here_*).
  const normal = (cmd) => (cmd === 'runtime_info' || cmd === 'core_here_info' ? c : cmd === 'get_autostart' || cmd === 'core_here_get_autostart' ? false : null);
  await ctx.exposeFunction('__tauriInvoke', (cmd, args) => { calls.push([cmd, args]); return (opts.invoke || normal)(cmd, args, normal); });
  // Errors cross the exposeFunction bridge as rejected promises; the shell's Err(String) arrives the same way.
  await ctx.addInitScript(() => { window.__tauriWrap = (r) => (r && r.__error ? Promise.reject(r.__error) : r); });
  await ctx.addInitScript(() => { window.__TAURI__ = { core: { invoke: (cmd, args) => window.__tauriInvoke(cmd, args || null).then(window.__tauriWrap) } }; });
  if (opts.bundle) await ctx.addInitScript(bundleShim());
  const p = await ctx.newPage();
  const errors = []; p.on('pageerror', (e) => errors.push(e.message)); p.on('console', (m) => { if (m.type() === 'error' && !/status of 404/.test(m.text())) errors.push(m.text()); });
  await p.goto(`http://127.0.0.1:${(opts.bundle ? bundle : ui).address().port}${opts.path || '/index.html'}`);
  return { p, errors, ctx };
}
const shot = async (p, name) => { if (SHOTS) { fs.mkdirSync(SHOTS, { recursive: true }); await p.screenshot({ path: path.join(SHOTS, `${name}.png`) }); } };

test('first run: the same choices as the installer (found models, roles, folder, name), a review, nothing downloads before it, add-ons only after', { skip }, async () => {
  const { p, errors } = await page();
  await p.getByText('Use this computer as your Teknik Core').waitFor();
  await shot(p, '01-welcome');
  await p.getByText('Use this computer as your Teknik Core').click();
  await p.getByText('Choose your models').waitFor();
  const text = await p.locator('main').innerText();
  assert.match(text, /Radeon RX 6900 XT/);
  for (const step of ['roles', 'folder', 'name']) assert.equal(await p.locator(`[data-step="${step}"]`).count(), 1, `step ${step} is shown`);
  // Voice, spoken replies and images are not part of the first download (WP-U1): offered after the model works.
  assert.equal(await p.locator('[data-step="extras"]').count(), 0, 'no add-ons while choosing the models');
  // Every role has its own choice, from the same sources as the installer.
  const main = p.getByLabel('Main model'); const coder = p.getByLabel('Coder model'); const quick = p.getByLabel('Quick model');
  assert.match(await main.locator('option:checked').innerText(), /Qwen3 VL 8B.*Fits easily/, 'a Main model that fits easily, not the biggest (WP-U5)');
  assert.match(await quick.locator('option:checked').innerText(), /gpt-oss 20B.*on this computer, no download/, 'the copy already on disk is preselected for Quick');
  const groups = await quick.locator('optgroup').evaluateAll((g) => g.map((x) => x.label));
  assert.deepEqual(groups, ['Found on this computer', 'Recommended for you']);
  const opts = await coder.locator('option').allInnerTexts();
  assert.ok(opts.some((o) => /Search Hugging Face/.test(o)) && opts.some((o) => /Uncensored/.test(o)) && opts.some((o) => /None for this role/.test(o)));
  await coder.selectOption({ label: (await coder.locator('option').allInnerTexts()).find((o) => /Qwen3 Coder/.test(o)) || opts[0] });
  await coder.selectOption('none');
  assert.doesNotMatch(text, /Voice|Z-Image|Chroma/);
  assert.ok(Number(await p.locator('[data-total]').first().getAttribute('data-total')) > 0, 'a running total');
  await shot(p, '02-pick-models');
  assert.deepEqual(hfCalls, [], 'nothing downloaded while choosing');
  await p.getByRole('button', { name: 'Review' }).click();
  await p.locator('[data-step="review"]').waitFor();
  const review = await p.locator('[data-step="review"]').innerText();
  assert.match(review, /Main\s*Qwen3 VL 8B/); assert.match(review, /Coder\s*none/); assert.match(review, /Quick\s*gpt-oss 20B \(on this computer, no download\)/); assert.doesNotMatch(review, /Voice|Images/);
  await shot(p, '02b-review');
  assert.deepEqual(hfCalls, [], 'nothing downloaded before the review is confirmed');
  p.once('dialog', (d) => d.accept()); // this test machine may have less free disk than 19.6 GB: the app asks first
  await p.getByRole('button', { name: 'Download and set up' }).click();
  // While it downloads: plain names for each part, never a tool name or a raw id, and the status is not "Stopped".
  const seenNames = new Set(); const seenPill = new Set();
  for (let i = 0; i < 300 && !(await p.getByRole('button', { name: 'Start my AI' }).count()); i++) {
    for (const t of await p.locator('[data-download] .small').allInnerTexts()) seenNames.add(t);
    seenPill.add(await p.locator('#pill-text').innerText());
    await new Promise((r) => setTimeout(r, 50));
  }
  for (const t of seenNames) assert.match(t, /^(Downloading [A-Z]|Getting )/, `plain step name: ${t}`);
  assert.ok([...seenNames].every((t) => !/npm|engine:|extra:|\.gguf/.test(t)), [...seenNames].join(', '));
  assert.ok([...seenNames].some((t) => /^Downloading Qwen3 VL 8B/.test(t)), `the model by name: ${[...seenNames].join(', ')}`);
  assert.ok(!seenPill.has('Stopped'), `status while setting up: ${[...seenPill].join(', ')}`);
  await p.getByRole('button', { name: 'Start my AI' }).waitFor({ timeout: 30000 }).catch(async (e) => { throw new Error(`${e.message}\n${await p.locator('main').innerText()}\n${app.engine.logs.map((l) => l.line).join('\n')}\n${JSON.stringify(app.engine.store.roles())}`); });
  assert.ok(hfCalls.length > 0, 'Main downloaded');
  assert.ok(!hfCalls.includes('gpt-oss-20b-MXFP4.gguf'), 'gpt-oss was used from disk, not downloaded');
  const roles = app.engine.store.roles();
  assert.equal(roles.main, 'qwen3-vl-8b'); assert.equal(roles.fast, 'gpt-oss-20b'); assert.equal(roles.coder, null);
  assert.ok(!hfCalls.some((f) => /whisper|kokoro|z.image|chroma/i.test(f)), `no add-on downloaded: ${hfCalls.join(', ')}`);
  const auto = p.getByText(/Open Teknik Core when I sign in/);
  assert.ok(await auto.isVisible(), 'asks about starting at login on first run');
  assert.equal(await p.getByLabel(/Open Teknik Core when I sign in/).isChecked(), false, 'not ticked for the person');
  await p.getByLabel(/Open Teknik Core when I sign in/).check();
  // Add-ons now: each with its size, none ticked.
  const addOns = p.locator('[data-step="extras"]');
  assert.match(await addOns.innerText(), /Add-ons \(optional\)/);
  assert.deepEqual(await addOns.locator('input[data-addon]').evaluateAll((b) => b.map((x) => [x.dataset.addon, x.checked])), [['voice', false], ['speech', false], ['images', false]]);
  assert.match(await addOns.innerText(), /speech to text \(\d/i); assert.match(await addOns.innerText(), /Spoken replies \(\d/);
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

// ---------- the same pages inside Teknik (RD2: the one app, Computers and models > This computer) ----------
// The bundled app at index.html; old addresses (computer/index.html#section) redirect into it.
const current = (p) => p.locator('#nav button[aria-current="page"]').innerText();

test('in Teknik: titled This computer, opens at the asked section (#extras is part of Models)', { skip }, async () => {
  const { p, errors } = await page({ bundle: true, path: '/computer/index.html#connections' });
  await p.getByText('Local AI endpoint').waitFor();
  assert.equal(new URL(p.url()).pathname, '/models/this/connections', 'the old address lands in Computers and models');
  assert.equal(await p.locator('.hc-title h1 > span').first().innerText(), 'This computer');
  assert.equal(await p.locator('.cm-row[data-kind="this"]').getAttribute('aria-current'), 'page', 'one row of the list');
  assert.equal(await current(p), 'Connections');
  // Remote access with a custom address is there as before.
  await p.getByRole('heading', { name: 'Away from home' }).waitFor();
  await p.getByLabel('Your address from outside').waitFor();
  await p.evaluate(() => { location.hash = '/models/this/extras'; });
  await p.locator('#extras').waitFor();
  assert.equal(await current(p), 'Models');
  await p.waitForFunction(() => { const r = document.getElementById('extras').getBoundingClientRect(); return r.top < innerHeight && r.bottom > 0; });
  await p.evaluate(() => { location.hash = '/models/this/nonsense'; });
  await p.getByText(/Your AI is (running|stopped)/).waitFor();
  await shot(p, 'this-computer');
  assert.deepEqual(errors, []);
});

test('in Teknik: Start with my computer, and Turn off hands over to Teknik (which asks about the data)', { skip }, async () => {
  const before = calls.length;
  const { p, errors } = await page({ bundle: true, path: '/index.html#/models/this/settings' });
  await p.getByText('Start with my computer').first().waitFor();
  assert.equal(await p.getByText('Open Teknik Core when I sign in').count(), 0);
  await waitFor(() => calls.slice(before).some(([c]) => c === 'core_here_get_autostart')); // Teknik's command names
  await p.getByRole('button', { name: 'Stop Teknik Core here' }).click();
  await waitFor(() => calls.slice(before).some(([c]) => c === 'core_here_disable'));
  assert.ok(!calls.slice(before).some(([c]) => c === 'get_autostart'), 'no old command names in Teknik');
  // Not offered in the old tray app.
  const old = await page({ path: '/index.html#settings' });
  await old.p.getByText('Open Teknik Core when I sign in to this computer').waitFor();
  assert.equal(await old.p.getByRole('button', { name: 'Stop Teknik Core here' }).count(), 0);
  assert.deepEqual(errors, []);
});

test('in Teknik: Settings > Shared folders adds, labels, marks read only and removes; #folders opens it', { skip }, async () => {
  const { p, errors } = await page({ bundle: true, path: '/computer/index.html#folders' });
  const card = p.locator('#shared-folders');
  await card.getByText('No other folders yet.').waitFor();
  assert.equal(await current(p), 'Settings');
  await card.getByText('become visible to you from your phone and browser through your Teknik Core').waitFor();
  // The home folder is refused with the runtime's reason.
  await card.locator('[data-shared="path"]').fill(require('os').homedir());
  await card.locator('[data-shared="add"]').click();
  await p.locator('#toasts .toast.error').getByText(/home folder cannot be shared/).waitFor(); // the app's toasts
  const dir = workspace();
  await card.locator('[data-shared="path"]').fill(dir);
  await card.locator('[data-shared="label"]').fill('notes');
  await card.locator('[data-shared="read-only"]').check();
  await card.locator('[data-shared="add"]').click();
  const row = card.locator(`[data-shared-folder="${dir}"]`);
  await row.getByText('Read only').waitFor();
  assert.equal(await row.locator('strong').innerText(), 'notes');
  assert.deepEqual(app.settings.get().sharedFolders, [{ path: dir, label: 'notes', write: false }]);
  assert.equal(await card.locator('[data-shared="path"]').inputValue(), '', 'the form is cleared after adding');
  await card.scrollIntoViewIfNeeded(); await shot(p, 'shared-folders');
  // Remove asks first; cancelling keeps it.
  p.once('dialog', (d) => d.dismiss());
  await row.getByRole('button', { name: 'Remove' }).click();
  assert.equal((app.settings.get().sharedFolders || []).length, 1);
  p.once('dialog', (d) => d.accept());
  await row.getByRole('button', { name: 'Remove' }).click();
  await card.getByText('No other folders yet.').waitFor();
  assert.deepEqual(app.settings.get().sharedFolders, []);
  assert.deepEqual(errors.filter((e) => !/status of 400/.test(e)), []);
});

test('in Teknik: while the Core pack downloads the page shows its progress, then loads', { skip }, async () => {
  const t0 = Date.now();
  const { p, errors } = await page({ bundle: true, path: '/index.html#/models/this', invoke: (cmd, args, normal) => {
    const downloading = Date.now() - t0 < 1500;
    if (cmd === 'core_here_status') return { supported: true, on: true, phase: downloading ? 'downloading' : 'starting', progress: downloading ? { done: 30e6, total: 60e6 } : null };
    if (cmd === 'core_here_info' && downloading) return { __error: 'starting' };
    return normal(cmd, args);
  } });
  await p.getByText('Downloading Teknik Core...').waitFor({ timeout: 1400 });
  assert.match(await p.locator('.cm-detail').innerText(), /30 MB of 60 MB/);
  await p.getByText(/Your AI is (running|stopped)/).waitFor({ timeout: 15000 });
  assert.deepEqual(errors, []);
});

test('in Teknik: #/setup/here (the sheet already asked) skips the first question and goes to choosing models', { skip }, async () => {
  const app2 = new App({ data: await dataDir(), resources: ROOT, hw: HW, binDir: BIN, releases: { llamaCpp: () => { throw new Error('preinstalled'); }, llamaSwap: () => { throw new Error('preinstalled'); } }, workspace: workspace() });
  const ctl2 = createControl(app2);
  const control2 = `http://127.0.0.1:${await ctl2.listen(0)}`;
  await app2.init();
  // One process runs one local Core (the first test's); this one only needs the mode switch.
  app2.setupLocal = async () => { app2.settings.patch({ mode: 'local' }); app2.emit('changed'); return app2.snapshot(); };
  try {
    const { p, errors } = await page({ bundle: true, path: '/index.html#/setup/here', control: { control: control2, token: ctl2.token } });
    await p.getByText('Choose your models').waitFor({ timeout: 60000 });
    assert.equal(await p.locator('#setup-sheet .setup-steps li.on').innerText(), '2\nModels');
    assert.equal(await p.locator('#choice-here').count(), 0, 'no second question');
    assert.equal(app2.settings.get().mode, 'local');
    assert.deepEqual(errors, []);
    app2.settings.patch({ mode: null });
    const a = await page({ bundle: true, path: '/index.html#/setup/lend', control: { control: control2, token: ctl2.token } });
    await a.p.getByText("Use this computer's GPU for another Teknik Core").waitFor();
    await a.p.getByText('Pairing code', { exact: true }).waitFor();
    assert.equal(await a.p.getByText('Choose your models').count(), 0);
    await a.p.getByRole('button', { name: 'Keep my conversations on this computer instead' }).click();
    await a.p.getByText('Choose your models').waitFor({ timeout: 30000 });
    assert.deepEqual(a.errors, []);
  } finally { ctl2.server.close(); await app2.shutdown(); }
});

test('one window: first run, Run Teknik Core here, its download, then the models, all in the same page', { skip }, async () => {
  const app3 = new App({ data: await dataDir({ settings: { modelFolders: [extraFolder] } }), resources: ROOT, hw: HW, binDir: BIN, releases: { llamaCpp: () => { throw new Error('preinstalled'); }, llamaSwap: () => { throw new Error('preinstalled'); } }, workspace: workspace() });
  const ctl3 = createControl(app3);
  const control3 = `http://127.0.0.1:${await ctl3.listen(0)}`;
  await app3.init();
  app3.setupLocal = async () => { app3.settings.patch({ mode: 'local' }); app3.emit('changed'); return app3.snapshot(); };
  let on = false; let t0 = 0; const before = calls.length;
  try {
    const { p, errors, ctx } = await page({ bundle: true, path: '/connect.html', control: { control: control3, token: ctl3.token }, invoke: (cmd, args, normal) => {
      const downloading = on && Date.now() - t0 < 1500;
      if (cmd === 'core_here_status') return { supported: true, on, phase: !on ? 'off' : downloading ? 'downloading' : 'running', progress: downloading ? { done: 20e6, total: 60e6 } : null };
      if (cmd === 'core_here_enable') { on = true; t0 = Date.now(); return { supported: true, on, phase: 'downloading' }; }
      if (cmd === 'core_here_info' && (!on || downloading)) return { __error: 'starting' };
      return normal(cmd, args);
    } });
    const pages = () => ctx.pages().length;
    // The old start page address lands on the first-run sheet; nothing is picked or turned on by itself.
    await p.locator('#setup-sheet #choice-here').waitFor();
    assert.equal(new URL(p.url()).pathname, '/index.html');
    assert.equal(await p.locator('#setup-sheet [role="radio"][aria-checked="true"]').count(), 0);
    assert.ok(!calls.slice(before).some(([c]) => c === 'core_here_enable'));
    await p.click('#choice-here');
    await p.locator('#here-local').check();
    await p.click('#setup-next');
    // Same page: the Core pack download, then the models step, with the pill never saying Stopped.
    await p.getByText('Downloading Teknik Core...').waitFor({ timeout: 5000 });
    assert.equal(await p.locator('#pill-text').innerText(), 'Setting up');
    await p.getByText('Choose your models').waitFor({ timeout: 30000 });
    assert.equal(await p.locator('#pill-text').innerText(), 'Setting up');
    assert.equal(await p.evaluate(() => localStorage.getItem('teknik.coreUrl')), 'here');
    // Every role has its own choice, from the same sources as the installer; the copy on disk is never downloaded again.
    const quick = p.getByLabel('Quick model');
    assert.match(await quick.locator('option:checked').innerText(), /gpt-oss 20B.*on this computer, no download/);
    assert.deepEqual(await quick.locator('optgroup').evaluateAll((g) => g.map((x) => x.label)), ['Found on this computer', 'Recommended for you']);
    assert.equal(await p.locator('[data-step="extras"]').count(), 0, 'no add-ons while choosing the models');
    await shot(p, '10-one-window-setup');
    assert.equal(pages(), 1, 'no second window or tab');
    assert.equal(app3.settings.get().mode, 'local');
    // Shortcuts: Quick ask and Start with my computer are both off unless ticked.
    await p.click('#setup-next'); await p.locator('[data-step="folder"]').waitFor();
    await p.click('#setup-next'); await p.locator('[data-step="review"]').waitFor();
    assert.equal(await p.locator('[data-autostart]').isChecked(), false, 'autostart is not ticked');
    assert.equal(await p.locator('#setup-next').innerText(), 'Download and set up');
    assert.deepEqual(errors, []);
  } finally { ctl3.server.close(); await app3.shutdown(); }
});

test('in Teknik: when Teknik Core is off the page offers Turn on; the first-run sheet turns it on by itself', { skip }, async () => {
  for (const auto of [false, true]) {
    let on = false; const seen = [];
    const { p, errors } = await page({ bundle: true, path: auto ? '/index.html#/setup/lend' : '/index.html#/models/this/models', invoke: (cmd, args, normal) => {
      seen.push(cmd);
      if (cmd === 'core_here_status') return { supported: true, on, phase: on ? 'running' : 'off' };
      if (cmd === 'core_here_enable') { on = true; return { supported: true, on, phase: 'starting' }; }
      if (cmd === 'core_here_info' && !on) return { __error: 'off' };
      return normal(cmd, args);
    } });
    if (!auto) {
      await p.getByRole('heading', { name: 'Run Teknik Core on this computer' }).waitFor();
      await new Promise((r) => setTimeout(r, 1200));
      assert.ok(!seen.includes('core_here_enable'), 'nothing turns on without the owner');
      await p.getByRole('button', { name: 'Turn on' }).click();
      await p.locator('#nav').waitFor({ timeout: 15000 });
    } else {
      // Lending (not paired yet) or, as this computer already runs its own Core, straight to its models.
      await p.getByText(/Use this computer's GPU for another Teknik Core|Choose your models/).first().waitFor({ timeout: 15000 });
    }
    assert.ok(seen.includes('core_here_enable'));
    assert.deepEqual(errors, []);
  }
});

// Desktop control (contracts section 44): the switch on This computer, what it shows on each system. The runtime's
// /computer-use answers are played by a fake here (the real setup has its own tests in computer-use-setup.test.js).
test('in Teknik: Desktop control turns on here; installing, cancelled with the command, Install, Ready; macOS panes and focus; Wayland', { skip }, async () => {
  const { p, errors } = await page({ bundle: true, path: '/computer/index.html' });
  const posts = []; let getState = { on: false, platform: 'linux', state: 'off', message: null }; const gets = [];
  const fake = async (route) => {
    const req = route.request();
    if (req.method() === 'POST') {
      const b = JSON.parse(req.postData() || '{}'); posts.push(b);
      if (b.on === true) getState = { on: true, platform: 'linux', state: 'installing', message: 'Installing xdotool, ImageMagick and xinput. Linux may ask for your password.' };
      if (b.action === 'install') getState = { on: true, platform: 'linux', state: 'ready', hotkey: 'Ctrl+Alt+Shift+Esc', message: null };
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(getState) });
    }
    gets.push(req.url());
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(getState) });
  };
  await p.route(/\/computer-use(\?.*)?$/, fake);
  let card = p.locator('[data-section="desktop-control"]');
  await card.getByText('Let the AI use this computer').waitFor({ timeout: 20000 });
  assert.equal(await card.locator('[data-cu="switch"]').isChecked(), false);
  await card.scrollIntoViewIfNeeded(); await shot(p, 'desktop-control-off');
  await card.locator('.switch').click();
  await card.getByText('Installing xdotool, ImageMagick and xinput. Linux may ask for your password.').waitFor();
  assert.deepEqual(posts[0], { on: true });
  assert.equal(await card.locator('[data-cu="badge"]').innerText(), 'Installing');
  await shot(p, 'desktop-control-installing');
  // The password prompt was cancelled: the poll picks it up and shows the exact command.
  getState = { on: true, platform: 'linux', state: 'needs_permission', action: 'install', command: 'sudo apt-get install -y xdotool imagemagick xinput', message: 'The install was cancelled. Press Install to try again, or run this in a terminal to install xdotool, ImageMagick and xinput yourself:' };
  await card.locator('[data-cu="command"]').waitFor({ timeout: 5000 });
  assert.equal(await card.locator('[data-cu="command"]').innerText(), 'sudo apt-get install -y xdotool imagemagick xinput');
  assert.equal(await card.locator('[data-cu="badge"]').innerText(), 'Needs you');
  await shot(p, 'desktop-control-cancelled');
  // The page wraps its text (the "this computer" badge's nowrap once reached the whole pane through .cm-here).
  assert.equal(await card.evaluate((c) => c.scrollWidth <= c.clientWidth + 1), true, 'nothing runs out of the card');
  if (SHOTS) await card.screenshot({ path: path.join(SHOTS, 'desktop-control-card.png') });
  await card.locator('[data-cu="install"]').click();
  await card.getByText(/To stop it at any time, press Ctrl\+Alt\+Shift\+Esc/).waitFor();
  assert.deepEqual(posts[1], { action: 'install' });
  assert.equal(await card.locator('[data-cu="badge"]').innerText(), 'Ready');
  await shot(p, 'desktop-control-ready');
  // macOS: one button per missing pane, and coming back to the window checks again.
  getState = { on: true, platform: 'darwin', state: 'needs_permission', action: 'open_settings', panes: [{ id: 'accessibility', label: 'Accessibility', url: 'x' }, { id: 'screen', label: 'Screen Recording', url: 'y' }], message: 'In System Settings, switch on Teknik under Accessibility and Screen Recording. If it still shows as off afterwards, quit and reopen Teknik.' };
  const mac = await page({ bundle: true, path: '/computer/index.html' });
  await mac.p.route(/\/computer-use(\?.*)?$/, fake);
  card = mac.p.locator('[data-section="desktop-control"]');
  await card.getByRole('button', { name: 'Open Accessibility settings' }).waitFor({ timeout: 20000 });
  await card.scrollIntoViewIfNeeded();
  await card.getByRole('button', { name: 'Open Screen Recording settings' }).click();
  await waitFor(() => posts.some((b) => b.action === 'pane' && b.pane === 'screen'));
  const n = gets.filter((u) => u.includes('recheck=1')).length;
  await mac.p.evaluate(() => window.dispatchEvent(new Event('focus')));
  await waitFor(() => gets.filter((u) => u.includes('recheck=1')).length > n);
  await shot(mac.p, 'desktop-control-macos');
  // Wayland: why, and how to pick Xorg.
  getState = { on: true, platform: 'linux', state: 'unsupported', reason: 'wayland', message: 'Desktop control needs an X11 session (Xorg). This computer is signed in with Wayland.' };
  await card.getByRole('button', { name: 'Check again' }).click();
  await card.getByText(/needs an X11 session \(Xorg\)/).waitFor();
  assert.equal(await card.locator('[data-cu="badge"]').innerText(), 'Not available here');
  await shot(mac.p, 'desktop-control-wayland');
  // Off again from here.
  await card.locator('.switch').click();
  await waitFor(() => posts.some((b) => b.on === false));
  assert.deepEqual(errors, []);
  assert.deepEqual(mac.errors, []);
});
