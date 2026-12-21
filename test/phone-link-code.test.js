'use strict';
// The Code view on a linked phone (contracts section 46.7). A real Core with the owner's computer "vps" sharing a
// Workspace folder (test/fixtures/code-web-harness.js), a relay, and the phone: the app's bundle with the Android
// marker and the bundle's own Code view (desktop/scripts/build-code.mjs, the desktop target, as the phone app ships
// it). The phone links with the code, then opens code/index.html?link=1&computer=vps&root=workspace&path=site at
// phone width: the files, a file, an edit saved on the computer, and a terminal line run there, all through the
// encrypted link (the relay sees none of it). Skips without Chromium or desktop/node_modules.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const H = require('./fixtures/code-web-harness');

H.env('pl-code');
process.env.TEKNIK_COMPUTER_NAME = 'studio';
const { serveBundle, shim } = require('./desktop-bundle-helper');
const ROOT = path.join(__dirname, '..');

test('a linked phone opens a folder on the computer in the Code view, edits a file and runs a line', { skip: H.skip, timeout: 240000 }, async () => {
  const codeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-pl-code-'));
  const { buildCode } = await import(path.join(ROOT, 'desktop', 'scripts', 'build-code.mjs'));
  await buildCode({ target: 'desktop', outDir: codeDir });
  const { createRelay } = require('../packages/phone-link/relay.cjs');
  const relayLog = [];
  const relay = createRelay({ tap: (dir, id, ch, m) => relayLog.push(m) });
  const relaySrv = http.createServer((req, res) => {
    res.setHeader('access-control-allow-origin', '*'); res.setHeader('access-control-allow-headers', 'authorization, content-type'); res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
    if (!relay.handle(req, res, new URL(req.url, 'http://relay'))) { res.writeHead(404); res.end(); }
  });
  await new Promise((r) => relaySrv.listen(0, '127.0.0.1', r));
  process.env.TEKNIK_LINK_RELAY = `http://127.0.0.1:${relaySrv.address().port}`;
  const h = await H.setup({ sessionsMode: 'agent' });
  const bundle = serveBundle([], { mounts: { '/code/': codeDir } });
  await new Promise((r) => bundle.listen(0, '127.0.0.1', r));
  const phoneUrl = `http://127.0.0.1:${bundle.address().port}`;
  try {
    // The Core's phone link, started on this Core (as core/server.js does when it listens).
    const port = Number(new URL(h.base).port);
    await require('../core/phone-link').start({ address: () => ({ address: '127.0.0.1', port }) });
    // The computer shows a code (the owner, signed in with the password).
    const owner = await h.auth.ensureUser('owner');
    const cookie = (await h.auth.createSession(owner.id, 'test-browser')).secret;
    const o = await (await fetch(`${h.base}/api/phone-link/offers`, { method: 'POST', headers: { cookie: `tk_session=${cookie}`, 'x-teknik-app': '1' } })).json();
    assert.ok(o.link, JSON.stringify(o));

    const page = await h.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: process.env.SHOTS ? 3 : 1, isMobile: true, hasTouch: true,
      userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36' });
    await page.addInitScript(shim({ platform: 'android', features: { code: false, coreHere: false, coreHereOn: false } }));
    await page.goto(`${phoneUrl}/`);
    await page.waitForSelector('#setup-sheet #choice-link');
    await page.click('#pl-paste-open');
    await page.fill('#pl-paste', o.link);
    await page.click('#pl-paste-go');
    await page.waitForFunction(() => document.body.classList.contains('linked-mode'), null, { timeout: 30000 });
    // "Open as a project" on a linked phone points at the app's own Code view, through the link.
    const href = await page.evaluate(async () => (await import('/js/web-projects.js')).projectUrl({ kind: 'computer', computer: 'vps', root: 'workspace', path: 'site' }));
    assert.equal(href, '/code/index.html?link=1&computer=vps&root=workspace&path=site');

    await page.goto(phoneUrl + href);
    await page.waitForSelector('.tree-row[data-path="/workspace/site/README.md"]', { timeout: 30000 });
    assert.equal(await page.evaluate(() => document.documentElement.dataset.link), '1');
    assert.equal((await page.textContent('#folder-name')).trim(), 'site');
    await h.shot(page, 'phone-link-code-tree');
    // Open a file, change it, save: the change lands on the computer.
    await page.click('#btn-side'); // one pane at phone width: the files are in a drawer
    await page.click('.tree-row[data-path="/workspace/site/README.md"]');
    await page.waitForFunction(() => window.__teknik.editor.text().startsWith('# Site'));
    await page.click('.cm-content'); await page.keyboard.press('Control+End'); await page.keyboard.type('From the phone.\n');
    await page.keyboard.press('Control+s');
    await h.until(() => fs.readFileSync(path.join(h.ws, 'site', 'README.md'), 'utf8').includes('From the phone.'), 15000);
    await h.shot(page, 'phone-link-code-edit');
    // The terminal: a line runs on the computer, in the project's folder.
    if (!(await page.isVisible('#btn-terminal'))) await page.click('#mode-code');
    await page.click('#btn-terminal');
    await page.waitForFunction(() => /vps:Workspace\/site \$/.test(document.querySelector('#terminal-panel').innerText), null, { timeout: 20000 });
    await page.keyboard.type('ls src\r');
    await page.waitForFunction(() => /app\.js/.test(document.querySelector('#terminal-panel').innerText), null, { timeout: 20000 });
    await h.shot(page, 'phone-link-code-terminal');
    // Through the link only: the relay carried it and saw none of it.
    const traffic = relayLog.join('\n');
    assert.ok(relayLog.length > 5, 'the relay carried the Code view');
    for (const plain of ['From the phone', '/api/computers', 'README.md', 'app.js']) assert.ok(!traffic.includes(plain), `the relay never sees ${plain}`);
    // Leaving goes back to the app, still linked.
    await page.goto(`${phoneUrl}/index.html#/models`);
    await page.waitForFunction(() => document.body.classList.contains('linked-mode'), null, { timeout: 30000 });
    assert.deepEqual(h.errors, []);
  } finally {
    bundle.close(); relay.close(); relaySrv.closeAllConnections?.(); relaySrv.close();
    require('../core/phone-link').stop();
    await h.close();
    fs.rmSync(codeDir, { recursive: true, force: true });
  }
});
