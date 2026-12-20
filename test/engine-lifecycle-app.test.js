'use strict';
// Settings > Engines lifecycle screens in the Teknik app (Chromium) against a real Core and two real Engines:
// home-pc (0.0.1, current code) and old-pc (from before engine.update: the "too old" banner). Overview with
// status + Update Engine (a real update with restart and reconnect through the systemctl shim), Health, Logs,
// Speed, the bug report download, and the phone layout.
// Database teknik_ai_test_life by default (wiped at start); TEKNIK_TEST_DB names another spare test database.
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, execFileSync } = require('child_process');
const { buildTree, writeShim, shimEnv, stopEngine, repo } = require('./engine-lifecycle-helpers');

const envFile = fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8');
process.env.DATABASE_URL = envFile.match(/DATABASE_URL=(.*)/)[1].replace(/\/teknik_ai$/, `/${process.env.TEKNIK_TEST_DB || 'teknik_ai_test_life'}`);
process.env.NODE_ENV = 'test';
const PW = process.env.PLAYWRIGHT_CORE || '/tmp/claude-1001/-srv/3a895e85-f957-5a6e-a91d-0afd13916c91/scratchpad/appvendor/node_modules/playwright-core';
const CHROME = process.env.CHROMIUM || '/usr/bin/chromium';
const SHOTS = process.env.LIFE_SHOTS || '';
const skip = !fs.existsSync(PW) || !fs.existsSync(CHROME) ? 'playwright-core or chromium not found' : false;
const db = require('../core/db');
const auth = require('../core/auth');
const { createServer } = require('../core/server');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const listen = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));
const LATEST = JSON.parse(fs.readFileSync(path.join(repo, 'node', 'package.json'), 'utf8')).version;
let core; let base; let tmp; let backend; let browser; let key; const tokens = {};

async function startEngine(name, { old = false } = {}) {
  const dir = path.join(tmp, name); const home = path.join(dir, 'home'); const cfg = path.join(dir, 'cfg'); const journal = path.join(dir, 'journal');
  for (const d of [home, cfg, journal, path.join(dir, 'models')]) fs.mkdirSync(d, { recursive: true });
  const tree = buildTree(path.join(home, 'teknik-engine'), old ? '0.3.0' : '0.0.1', { old });
  const shimDir = path.join(dir, 'shim');
  writeShim(shimDir, { vulkan: ['llvmpipe (LLVM 17.0.6, 256 bits)'], bwrapError: 'bwrap: setting up uid map: Permission denied' });
  for (const f of ['Qwen3-VL-30B-A3B-Instruct-Q4_K_M.gguf', 'mmproj-F16.gguf', 'gpt-oss-20b-MXFP4.gguf']) fs.writeFileSync(path.join(dir, 'models', f), 'GGUF');
  tokens[name] = await auth.createNodeToken(name);
  fs.writeFileSync(path.join(cfg, 'engine.json'), JSON.stringify({ core: base, token: tokens[name], backend: `http://127.0.0.1:${backend.address().port}`, name, workspace: path.join(dir, 'ws'), llamaServer: '/opt/llama-server', modelsDir: path.join(dir, 'models') }));
  fs.writeFileSync(path.join(journal, 'engine.log'), `teknik-engine: connected to ${base} with token ${tokens[name]}\nteknik-engine: serving main, fast\n`);
  fs.writeFileSync(path.join(journal, 'swap.log'), 'llama-swap: listening on :8080\nllama-swap: loaded main\n');
  const env = { ...process.env, ...shimEnv({ shimDir, tree, tmp: dir }), TEKNIK_HOME: home, TEKNIK_CONFIG_DIR: cfg, TEKNIK_ENGINE_CONFIG: path.join(cfg, 'engine.json'),
    TEKNIK_FAKE_SERVICES: path.join(dir, 'svc.log'), TEKNIK_FAKE_VRAM_GB: '16', TEKNIK_HEALTH_TIMEOUT_MS: '3000', TEKNIK_FAKE_JOURNAL_DIR: journal,
    TEKNIK_UPDATE_DETACHED: '1', TEKNIK_UPDATE_TIMEOUT_S: '25', TEKNIK_UPDATE_DELAY_MS: '300', TEKNIK_GH_API: `http://127.0.0.1:${backend.address().port}/gh` };
  execFileSync(process.execPath, [path.join(tree, 'teknik-engine.js'), 'models', 'rescan'], { env });
  spawnSync('systemctl', ['--user', 'start', 'teknik-engine.service'], { env });
  return dir;
}

test.before(async () => {
  if (skip) return;
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await db.migrate();
  await auth.setPassword('owner', 'lifecycle-test-pass');
  key = await auth.createApiKey('owner', 'test');
  core = createServer(); base = `http://127.0.0.1:${await listen(core)}`;
  backend = http.createServer((req, res) => {
    if (req.url === '/v1/chat/completions') { req.resume(); return req.on('end', () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ choices: [{ message: { content: 'Salt.' } }], usage: { completion_tokens: 128 }, timings: { predicted_per_second: 47.3, prompt_per_second: 812 } })); }); }
    res.writeHead(200, { 'content-type': 'application/json' }); res.end(req.url === '/running' ? '{"running":[]}' : '{"data":[]}');
  });
  await listen(backend);
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-lifeapp-'));
  await startEngine('home-pc'); await startEngine('old-pc', { old: true });
  for (let i = 0; i < 150; i++) { const r = await fetch(`${base}/health`).then((x) => x.json()); if (r.nodes_online >= 2) break; await sleep(100); }
  browser = await require(PW).chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
});
test.after(async () => {
  if (skip) return;
  await browser.close(); stopEngine(path.join(tmp, 'home-pc')); stopEngine(path.join(tmp, 'old-pc'));
  core.closeAllConnections?.(); core.close(); backend.close(); await db.pool.end(); await sleep(200); fs.rmSync(tmp, { recursive: true, force: true });
});

async function open(phone = false) {
  const ctx = await browser.newContext({ viewport: phone ? { width: 390, height: 844 } : { width: 1200, height: 900 }, deviceScaleFactor: SHOTS ? 2 : 1, isMobile: phone, hasTouch: phone, colorScheme: 'dark', acceptDownloads: true });
  await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base });
  const p = await ctx.newPage(); const errors = [];
  p.on('pageerror', (e) => errors.push(e.message)); p.on('console', (m) => { if (m.type() === 'error' && !/401|409/.test(m.text())) errors.push(m.text()); });
  p.on('dialog', (d) => d.accept());
  await p.goto(base);
  await p.locator('#login-password').fill('lifecycle-test-pass'); await p.locator('#login-password').press('Enter');
  await p.locator('#open-settings').waitFor({ state: 'attached' });
  await p.evaluate(() => document.querySelector('#open-settings').click());
  await p.locator('[role="tab"][data-tab="engines"]').click();
  await p.locator('.eng-card', { hasText: 'old-pc' }).waitFor();
  return { p, errors };
}
const shot = async (p, n) => { if (SHOTS) { fs.mkdirSync(SHOTS, { recursive: true }); await p.screenshot({ path: path.join(SHOTS, `${n}.png`) }); } };
const card = (p, name) => p.locator('.eng-card', { has: p.locator('h4', { hasText: name }) });

test('an Engine from before engine.update shows the run-once banner with the install command', { skip }, async () => {
  const { p, errors } = await open();
  await card(p, 'home-pc').getByText(`Update available: ${LATEST}`).waitFor();
  await shot(p, 'engines-list');
  await card(p, 'old-pc').getByRole('button', { name: 'Open', exact: true }).click();
  await p.getByText('Teknik Core on old-pc is too old to update from here: run this once on that computer').waitFor();
  const cmd = await p.locator('.eng-banner code').innerText();
  assert.equal(cmd, `curl -fsSL ${base}/install/core.sh | bash`);
  assert.ok(!cmd.includes(tokens['old-pc']), 'no token in the command');
  await p.locator('.eng-banner').getByRole('button', { name: 'Copy' }).click();
  await p.locator('.eng-banner').getByRole('button', { name: 'Copied' }).waitFor();
  assert.equal(await p.evaluate(() => navigator.clipboard.readText()), cmd);
  await shot(p, 'too-old-banner');
  const r = await fetch(`${base}/api/engines/old-pc/update`, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', 'x-teknik-app': '1' }, body: '{"confirm":true}' });
  assert.equal(r.status, 409); assert.equal((await r.json()).error.type, 'too_old');
  assert.doesNotMatch(await p.locator('.panel').first().innerText(), /\bnull\b|\bundefined\b/);
  assert.deepEqual(errors, []);
});

test('Overview, Health, Logs, Speed and the bug report on home-pc', { skip }, async () => {
  const { p, errors } = await open();
  await card(p, 'home-pc').getByRole('button', { name: 'Open', exact: true }).click();
  await p.getByRole('button', { name: `Update Teknik Core to ${LATEST}` }).waitFor();
  await p.getByText('Starts with the computer').waitFor();
  await p.getByText('answering').waitFor();
  assert.doesNotMatch(await p.locator('.panel').first().innerText(), /\bnull\b|\bundefined\b|too old/);
  await shot(p, 'overview');
  const [dl] = await Promise.all([p.waitForEvent('download'), p.getByRole('button', { name: 'Bug report' }).click()]);
  assert.match(dl.suggestedFilename(), /^teknik-bugreport-.*\.tar\.gz$/);
  const saved = path.join(tmp, dl.suggestedFilename()); await dl.saveAs(saved);
  assert.ok(!execFileSync('sh', ['-c', `tar -xzOf "${saved}"`], { encoding: 'utf8' }).includes(tokens['home-pc'].slice(4)), 'token in the bug report');

  await p.getByRole('button', { name: 'Health' }).click();
  await p.getByText('Something needs fixing').waitFor();
  await p.locator('.eng-check', { hasText: 'Graphics card' }).getByText('software device', { exact: false }).waitFor();
  await p.locator('.eng-check', { hasText: 'Sandbox for Hands-on mode' }).getByText('Problem').waitFor();
  await shot(p, 'health');

  await p.getByRole('button', { name: 'Logs' }).click();
  await p.locator('.eng-log', { hasText: 'serving main' }).waitFor();
  assert.ok(!(await p.locator('.eng-log').innerText()).includes(tokens['home-pc'].slice(4)));
  await p.getByRole('button', { name: 'Model server' }).click();
  await p.locator('.eng-log', { hasText: 'loaded main' }).waitFor();
  await shot(p, 'logs');

  await p.getByRole('button', { name: 'Speed' }).click();
  await p.getByRole('button', { name: 'Run speed test' }).click();
  await p.getByText('47.3 tok/s').first().waitFor({ timeout: 20000 });
  await shot(p, 'speed');
  assert.deepEqual(errors, []);
});

test('Update Engine from the app: restarting, then updated and healthy', { skip }, async () => {
  const { p, errors } = await open();
  await card(p, 'home-pc').getByRole('button', { name: 'Open', exact: true }).click();
  await p.getByRole('button', { name: `Update Teknik Core to ${LATEST}` }).click();
  await p.getByText(`Updating 0.0.1 to ${LATEST}: restarting...`).first().waitFor();
  await shot(p, 'update-restarting');
  await p.getByText(`Last update: Updated 0.0.1 to ${LATEST}.`).waitFor({ timeout: 60000 });
  await p.getByText(`Installed ${LATEST}, newest ${LATEST} (up to date)`).waitFor();
  await shot(p, 'update-done');
  assert.equal(JSON.parse(fs.readFileSync(path.join(tmp, 'home-pc', 'home', 'teknik-engine', 'package.json'), 'utf8')).version, LATEST);
  assert.deepEqual(errors, []);
});

test('phone: the Engine overview fits without sideways scroll', { skip }, async () => {
  const { p, errors } = await open(true);
  await card(p, 'home-pc').getByRole('button', { name: 'Open', exact: true }).click();
  await p.getByText('Starts with the computer').waitFor();
  const sw = await p.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert.ok(sw <= 0, `sideways scroll ${sw}px`);
  await shot(p, 'phone-overview');
  await p.getByRole('button', { name: 'Health' }).click();
  await p.getByText('Something needs fixing').waitFor();
  assert.ok(await p.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth) <= 0);
  await shot(p, 'phone-health');
  assert.deepEqual(errors, []);
});
