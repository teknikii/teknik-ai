'use strict';
// Shared setup for the Code in the browser tests (WP-W1, docs/contracts.md section 42): a real Core on in-memory
// PGlite serving a fresh web build of the Code view (desktop/scripts/build-code.mjs --web) at /code/, a real engine
// "vps" linked as the owner's computer with a shared Workspace folder, running a fake `teknik`
// (test/fixtures/fake-teknik.js) for coding sessions, and Chromium. Set the env before requiring this file's setup().
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..', '..');
const PW = process.env.PLAYWRIGHT_CORE || '/tmp/claude-1001/-srv/3a895e85-f957-5a6e-a91d-0afd13916c91/scratchpad/appvendor/node_modules/playwright-core';
const CHROME = process.env.CHROMIUM || '/usr/bin/chromium';
const ESBUILD = path.join(ROOT, 'desktop', 'node_modules', 'esbuild');
const have = fs.existsSync(PW) && fs.existsSync(CHROME) && fs.existsSync(ESBUILD);
const skip = !have && 'playwright-core, chromium or desktop/node_modules (esbuild) missing';
const FAKE = path.join(__dirname, 'fake-teknik.js');
const PASSWORD = 'code web pass 123';

function env(tag) {
  process.env.TEKNIK_DB = 'pglite'; process.env.TEKNIK_PGLITE_DIR = 'memory://'; process.env.NODE_ENV = 'test';
  process.env.TEKNIK_FILES_DIR = fs.mkdtempSync(path.join(os.tmpdir(), `teknik-files-${tag}-`));
  process.env.TEKNIK_SECRET_KEY = crypto.randomBytes(32).toString('base64');
  process.env.TEKNIK_ENV_FILE = path.join(os.tmpdir(), `teknik-${tag}-no-env-${process.pid}`);
  process.env.TEKNIK_SESSION_WATCH_MS = '200';
  process.env.TEKNIK_CODE_WEB_DIR = fs.mkdtempSync(path.join(os.tmpdir(), `teknik-code-web-${tag}-`));
  delete process.env.TEKNIK_OWNER; delete process.env.TEKNIK_PUBLIC_URL;
}

const until = async (fn, ms = 10000) => {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error('timed out waiting'); await new Promise((r) => setTimeout(r, 25)); }
};

async function setup({ sessionsMode = 'agent', engine = true, git = false } = {}) {
  fs.chmodSync(FAKE, 0o755);
  const { buildCode } = await import(path.join(ROOT, 'desktop', 'scripts', 'build-code.mjs'));
  await buildCode({ target: 'web', outDir: process.env.TEKNIK_CODE_WEB_DIR });
  const db = require('../../core/db');
  const auth = require('../../core/auth');
  const nodes = require('../../core/nodes');
  const { createServer } = require('../../core/server');
  const { startNode } = require('../../node/teknik-engine');
  const { chromium } = require(PW);

  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-code-web-pc-')));
  const ws = path.join(tmp, 'TeknikWork');
  fs.mkdirSync(path.join(ws, 'site', 'src'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'site', 'index.html'), '<h1>Hello</h1>\n');
  fs.writeFileSync(path.join(ws, 'site', 'src', 'app.js'), 'export const greeting = "hello";\n');
  fs.writeFileSync(path.join(ws, 'site', 'README.md'), '# Site\n\nA small site.\n');
  if (git) {
    const { execFileSync } = require('child_process');
    const g = (...a) => execFileSync('git', a, { cwd: path.join(ws, 'site'), stdio: 'ignore' });
    g('init', '-q', '-b', 'main'); g('config', 'user.name', 'Test'); g('config', 'user.email', 'test@example.invalid'); g('config', 'commit.gpgsign', 'false');
    g('add', '-A'); g('commit', '-q', '-m', 'First');
  }
  const LOG = path.join(tmp, 'fake.log'); const CTL = path.join(tmp, 'fake.ctl');
  fs.writeFileSync(CTL, sessionsMode);

  await db.migrate();
  await auth.setPassword('owner', PASSWORD);
  const ownerKey = await auth.createApiKey('owner', 'checks');
  const core = createServer();
  await new Promise((r) => core.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${core.address().port}`;
  let pc = null;
  if (engine) {
    const e = { ...process.env, FAKE_TEKNIK_LOG: LOG, FAKE_TEKNIK_CTL: CTL };
    pc = startNode({ core: base, token: await auth.createNodeToken('vps'), backend: 'http://127.0.0.1:9', name: 'vps', workspace: ws, tools: true, sandbox: 'none', mcp: false, admin: false, sessions: true },
      { sessions: { teknikBin: FAKE, env: e } });
    await until(() => nodes.list().some((n) => n.name === 'vps' && n.capabilities.sessions), 20000);
  }
  const api = async (method, p, body, key = ownerKey) => {
    const r = await fetch(base + p, { method, headers: { authorization: `Bearer ${key}`, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const text = await r.text();
    let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
    return { status: r.status, body: json, text };
  };
  const browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
  const errors = [];
  const shots = process.env.SHOTS;
  async function newPage(opts = {}) {
    const o = { viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2, ...opts };
    if (o.viewport === null) delete o.deviceScaleFactor; // the page sets its own metrics (a hinge, code-web-fold.test.js)
    const ctx = await browser.newContext(o);
    const page = await ctx.newPage();
    page.on('pageerror', (e) => errors.push(e.message));
    return page;
  }
  async function login(page) {
    await page.goto(base + '/');
    await page.fill('#login-password', PASSWORD);
    await page.click('#login-form button[type=submit]');
    await page.waitForSelector('#shell:not([hidden])');
  }
  const shot = async (page, name) => { if (shots) { fs.mkdirSync(shots, { recursive: true }); await page.screenshot({ path: path.join(shots, `${name}.png`) }); } };
  async function close() {
    await browser.close().catch(() => {});
    if (pc) pc.stop();
    nodes.closeAll(); core.closeAllConnections?.(); core.close();
    await auth.stopRevokeListener().catch(() => {}); await db.pool.end();
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(process.env.TEKNIK_CODE_WEB_DIR, { recursive: true, force: true });
  }
  return { base, db, auth, nodes, api, ownerKey, browser, newPage, login, shot, errors, ws, tmp, LOG, CTL, close, until };
}

module.exports = { env, setup, skip, until, PASSWORD };
