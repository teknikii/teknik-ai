'use strict';
// Settings > Engines in the Teknik app (Chromium): list Engines, manage models on a real teknik-engine process
// (temp home, fake services and health), swap a role with a chip, edit tuning, phone layout.
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const envFile = fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8');
process.env.DATABASE_URL = envFile.match(/DATABASE_URL=(.*)/)[1].replace(/\/teknik_ai$/, `/${process.env.TEKNIK_TEST_DB || 'teknik_ai_test_hf'}`);
process.env.NODE_ENV = 'test';
const PW = process.env.PLAYWRIGHT_CORE || '/tmp/claude-1001/-srv/3a895e85-f957-5a6e-a91d-0afd13916c91/scratchpad/appvendor/node_modules/playwright-core';
const CHROME = process.env.CHROMIUM || '/usr/bin/chromium';
const SHOTS = process.env.HF_SHOTS || '';
const skip = !fs.existsSync(PW) || !fs.existsSync(CHROME) ? 'playwright-core or chromium not found' : false;
const db = require('../core/db');
const auth = require('../core/auth');
const { createServer } = require('../core/server');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const listen = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));
let core; let base; let engine; let tmp; let backend; let browser;

test.before(async () => {
  if (skip) return;
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await db.migrate();
  await auth.setPassword('owner', 'engines-test-pass');
  const nodeToken = await auth.createNodeToken('home-pc');
  core = createServer(); base = `http://127.0.0.1:${await listen(core)}`;
  backend = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(req.url === '/running' ? '{"running":[]}' : '{"data":[]}'); });
  const bport = await listen(backend);
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-engapp-'));
  const cfg = path.join(tmp, 'cfg'); fs.mkdirSync(cfg); fs.mkdirSync(path.join(tmp, 'models'));
  for (const f of ['Qwen3-VL-30B-A3B-Instruct-Q4_K_M.gguf', 'mmproj-F16.gguf', 'gpt-oss-20b-MXFP4.gguf']) fs.writeFileSync(path.join(tmp, 'models', f), 'GGUF');
  fs.writeFileSync(path.join(cfg, 'engine.json'), JSON.stringify({ core: base, token: nodeToken, backend: `http://127.0.0.1:${bport}`, name: 'home-pc', workspace: path.join(tmp, 'ws'), llamaServer: '/opt/llama-server', modelsDir: path.join(tmp, 'models') }));
  const env = { ...process.env, TEKNIK_HOME: path.join(tmp, 'home'), TEKNIK_CONFIG_DIR: cfg, TEKNIK_ENGINE_CONFIG: path.join(cfg, 'engine.json'), TEKNIK_FAKE_SERVICES: path.join(tmp, 'svc.log'), TEKNIK_FAKE_VRAM_GB: '16', TEKNIK_HEALTH_TIMEOUT_MS: '3000' };
  execFileSync(process.execPath, [path.join(__dirname, '..', 'node', 'teknik-engine.js'), 'models', 'rescan'], { env });
  engine = spawn(process.execPath, [path.join(__dirname, '..', 'node', 'teknik-engine.js'), 'run'], { env, stdio: 'ignore' });
  for (let i = 0; i < 100; i++) { const r = await fetch(`${base}/health`).then((x) => x.json()); if (r.nodes_online) break; await sleep(100); }
  browser = await require(PW).chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
});
test.after(async () => { if (skip) return; await browser.close(); engine.kill(); core.closeAllConnections?.(); core.close(); backend.close(); await db.pool.end(); fs.rmSync(tmp, { recursive: true, force: true }); });

async function open(phone = false) {
  const ctx = await browser.newContext({ viewport: phone ? { width: 390, height: 844 } : { width: 1200, height: 860 }, deviceScaleFactor: SHOTS ? 2 : 1, isMobile: phone, hasTouch: phone, colorScheme: 'dark' });
  const p = await ctx.newPage(); const errors = [];
  p.on('pageerror', (e) => errors.push(e.message)); p.on('console', (m) => { if (m.type() === 'error' && !/401/.test(m.text())) errors.push(m.text()); });
  await p.goto(base);
  await p.locator('#login-password').fill('engines-test-pass'); await p.locator('#login-password').press('Enter');
  // RD2: Computers and models is its own page (the "where your AI runs" strip, or Settings > Computers).
  await p.locator('#open-settings').waitFor({ state: 'attached' });
  await p.evaluate(() => document.querySelector('#open-settings').click());
  await p.locator('#settings-nav .sn-item[data-group="computers"]').evaluate((a) => a.click());
  await p.locator('[data-action="open-computers"]').click();
  await p.locator('.cm-row[data-kind="pc"][data-id="home-pc"]').click();
  await p.locator('.eng-tabs').waitFor();
  return { p, errors };
}
const shot = async (p, n) => { if (SHOTS) { fs.mkdirSync(SHOTS, { recursive: true }); await p.screenshot({ path: path.join(SHOTS, `${n}.png`) }); } };

test('Computers and models: manage models on home-pc, swap Quick with a chip, edit tuning', { skip }, async () => {
  const { p, errors } = await open();
  await shot(p, 'app-engines');
  await p.getByRole('tab', { name: 'Models' }).click();
  await p.locator('.eng-card', { hasText: 'gpt-oss 20B' }).waitFor();
  await shot(p, 'app-engine-models');
  assert.doesNotMatch(await p.locator('.cm-detail').innerText(), /\bnull\b/, 'no stray null text');
  const vl = p.locator('.eng-card', { hasText: 'Qwen3 VL 30B' });
  await vl.getByRole('button', { name: 'Quick' }).click();
  await p.getByText('Main: qwen3-vl-30b, Coder: none, Quick: qwen3-vl-30b').waitFor();
  const gpt = p.locator('.eng-card', { hasText: 'gpt-oss 20B' });
  await gpt.getByRole('button', { name: 'Edit' }).click();
  await gpt.locator('input[type=number]').first().fill('8192');
  await gpt.getByRole('button', { name: 'Save' }).click();
  await p.locator('.eng-card', { hasText: 'gpt-oss 20B' }).getByText('context 8192').waitFor();
  const conf = fs.readFileSync(path.join(tmp, 'cfg', 'llama-swap.yaml'), 'utf8');
  assert.match(conf, /"fast":[\s\S]*Qwen3-VL-30B/);
  assert.deepEqual(errors, []);
});

test('phone: Computers and models fits without sideways scroll', { skip }, async () => {
  const { p, errors } = await open(true);
  await p.getByRole('tab', { name: 'Models' }).click();
  await p.locator('.eng-card').first().waitFor();
  const sw = await p.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert.ok(sw <= 0, `sideways scroll ${sw}px`);
  await shot(p, 'app-engine-phone');
  assert.deepEqual(errors, []);
});
