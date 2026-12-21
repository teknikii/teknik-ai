'use strict';
// Phone link in the app (contracts section 46), in Chromium: the computer (a Core's web app, signed in) shows the
// code in Settings > Computers and picks a relay; the phone (the bundled app with the Android marker, no Core behind
// it) opens on "Link to your computer" with no address field, links with the code's link, and then runs the whole
// app through the encrypted link: status, conversations, its own Settings. A reload reconnects without asking.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
process.env.TEKNIK_DB = 'pglite'; process.env.TEKNIK_PGLITE_DIR = 'memory://'; process.env.NODE_ENV = 'test';
process.env.TEKNIK_FILES_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-files-plapp-'));
process.env.TEKNIK_SECRET_KEY = crypto.randomBytes(32).toString('base64');
process.env.TEKNIK_ENV_FILE = path.join(os.tmpdir(), `teknik-plapp-no-env-${process.pid}`);
process.env.TEKNIK_LINK_LAN = '1'; process.env.TEKNIK_LINK_PORT = '0'; process.env.TEKNIK_LINK_HOST = '127.0.0.1';
process.env.TEKNIK_COMPUTER_NAME = 'studio';
delete process.env.TEKNIK_PUBLIC_URL;

const PW_CORE = process.env.PLAYWRIGHT_CORE || '/home/ubuntu/.cache/teknik-testvendor/node_modules/playwright-core';
const CHROMIUM = process.env.CHROMIUM || '/usr/bin/chromium';
const skip = !fs.existsSync(PW_CORE) || !fs.existsSync(CHROMIUM) ? 'playwright-core or chromium missing' : false;
const SHOTS = process.env.SHOTS || '';
const PASSWORD = 'phone link test password';
const { serveBundle, shim } = require('./desktop-bundle-helper');

test('link a phone with the code, then use the computer from it', { skip, timeout: 180000 }, async () => {
  const db = require('../core/db');
  const auth = require('../core/auth');
  const phoneLink = require('../core/phone-link');
  const { createServer } = require('../core/server');
  const { createRelay } = require('../packages/phone-link/relay.cjs');
  await db.migrate();
  await auth.setPassword('owner', PASSWORD);
  const core = createServer();
  await new Promise((r) => core.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${core.address().port}`;
  await phoneLink.start(core);
  const relayLog = [];
  const relay = createRelay({ tap: (dir, id, ch, m) => relayLog.push(m) });
  const relaySrv = http.createServer((req, res) => {
    res.setHeader('access-control-allow-origin', '*'); res.setHeader('access-control-allow-headers', 'authorization, content-type'); res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
    if (!relay.handle(req, res, new URL(req.url, 'http://relay'))) { res.writeHead(404); res.end(); }
  });
  await new Promise((r) => relaySrv.listen(0, '127.0.0.1', r));
  const relayUrl = `http://127.0.0.1:${relaySrv.address().port}`;
  process.env.TEKNIK_LINK_RELAY = relayUrl; // this computer's default relay (the shipped one is cloud.teknik.sh)
  const bundle = serveBundle([]);
  await new Promise((r) => bundle.listen(0, '127.0.0.1', r));
  const phoneUrl = `http://127.0.0.1:${bundle.address().port}`;

  const { chromium } = require(PW_CORE);
  const browser = await chromium.launch({ executablePath: CHROMIUM, args: ['--no-sandbox'] });
  const errors = [];
  const shot = async (p, name) => { if (SHOTS) { fs.mkdirSync(SHOTS, { recursive: true }); await p.screenshot({ path: path.join(SHOTS, `${name}.png`) }); } };
  try {
    // ---- the computer: sign in, Settings > Computers, Link a phone ----
    const cctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: SHOTS ? 2 : 1 });
    const pc = await cctx.newPage();
    pc.on('pageerror', (e) => errors.push(`pc: ${e.message}`));
    await pc.goto(`${base}/settings/computers`);
    await pc.waitForSelector('#login:not([hidden])');
    await pc.fill('#login-password', PASSWORD);
    await pc.click('#login-form button[type=submit]');
    await pc.waitForSelector('#open-phone-link');
    await pc.click('#open-phone-link');
    await pc.waitForSelector('#phone-link-computer .pl-tile[data-state="waiting"] img.pl-qr');
    // Zero choices: the default relay is preselected (owner, 2026-12-21) and already in the code.
    assert.equal(await pc.locator('#pl-relay-0').isChecked(), true, 'the default relay is preselected');
    assert.equal(await pc.locator('#pl-relay-none').isChecked(), false);
    assert.ok(!/\bnull\b|undefined/.test(await pc.locator('#phone-link-computer').innerText()), 'no stray null text');
    await pc.waitForSelector('#pl-relay-state:has-text("Connected to")', { timeout: 15000 });
    await pc.waitForTimeout(2500); // two status polls later it is still connected
    assert.match(await pc.locator('#pl-relay-state').innerText(), /^Connected to/);
    await shot(pc, 'phone-link-computer-sheet');
    await pc.waitForFunction(() => { const t = document.querySelector('.pl-tile[data-state="waiting"]'); return t && /[?&]r=/.test(t.dataset.link); });
    const link = await pc.getAttribute('.pl-tile', 'data-link');
    assert.match(link, /^teknik:\/\/link\?v=1&/);
    await shot(pc, 'phone-link-computer-relay');

    // ---- the phone: the bundled app on Android, nothing linked ----
    const pctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: SHOTS ? 3 : 1, isMobile: true, hasTouch: true,
      userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36' });
    const phone = await pctx.newPage();
    phone.on('pageerror', (e) => errors.push(`phone: ${e.message}`));
    if (process.env.PL_DEBUG) phone.on('console', (m) => console.log('phone console:', m.text()));
    await phone.addInitScript(shim({ platform: 'android', features: { code: false, coreHere: false, coreHereOn: false } }));
    // The Android app's message channel, with the Keystore vault as MainActivity.kt answers it (kept here in a
    // storage key of its own, standing in for the Keystore-encrypted preferences).
    await phone.addInitScript(() => {
      const ls = []; const KEY = '__test_keystore';
      const box = () => JSON.parse(localStorage.getItem(KEY) || '{}');
      window.teknikAndroid = {
        addEventListener: (t, fn) => { if (t === 'message') ls.push(fn); },
        postMessage(data) {
          let m; try { m = JSON.parse(data); } catch { return; }
          const v = m && m.vault; if (!v) return;
          const b = box(); const out = { id: v.id, ok: true };
          if (v.op === 'put') b[v.name] = v.value; else if (v.op === 'get') { if (v.name in b) out.value = b[v.name]; } else if (v.op === 'delete') delete b[v.name];
          localStorage.setItem(KEY, JSON.stringify(b));
          setTimeout(() => ls.forEach((fn) => fn({ data: JSON.stringify({ vault: out }) })), 5);
        },
      };
    });
    await phone.goto(`${phoneUrl}/`);
    await phone.waitForSelector('#setup-sheet #choice-link');
    assert.equal(await phone.getAttribute('#choice-link', 'aria-checked'), 'true', 'on a phone, linking comes first');
    assert.equal(await phone.locator('#pl-scan').isVisible(), true);
    assert.equal(await phone.locator('#setup-url').isVisible(), false, 'no address field unless Advanced is opened');
    assert.equal(await phone.locator('#choice-core').count(), 0, 'no "type an address" choice on a phone');
    assert.ok(!/\bnull\b|undefined/.test(await phone.locator('#setup-sheet').innerText()), 'no stray null text');
    await shot(phone, 'phone-link-phone-first-run');
    // Scan: this Chromium has no BarcodeDetector, so the scanner says what to do instead and offers the paste box.
    await phone.click('#pl-scan');
    await phone.waitForSelector('#pl-paste');
    assert.match(await phone.locator('#pl-msg').innerText(), /camera app/);
    await shot(phone, 'phone-link-phone-no-scanner');
    await phone.fill('#pl-paste', link);
    await phone.click('#pl-paste-go');
    // Linked: the app opens on the computer's chats, through the relay (the code's home addresses are not reachable here).
    await phone.waitForSelector('#setup-sheet', { state: 'detached', timeout: 30000 });
    await phone.waitForFunction(() => document.body.classList.contains('linked-mode'));
    await phone.waitForSelector('#login', { state: 'hidden' });
    const choice = await phone.evaluate(() => localStorage.getItem('teknik.coreUrl'));
    assert.match(choice, /^link:/);
    const stored = await phone.evaluate(() => localStorage.getItem('teknik.phoneLink.v1'));
    assert.ok(!/tk_/.test(stored) && !stored.includes(PASSWORD), 'the phone keeps no API key and no password');
    // The private half of the link key moves into the Keystore; the app's storage keeps the public half only.
    await phone.waitForFunction(() => /"vault":true/.test(localStorage.getItem('teknik.phoneLink.v1') || ''), null, { timeout: 10000 });
    const kept = await phone.evaluate(() => ({ rec: JSON.parse(localStorage.getItem('teknik.phoneLink.v1')), box: JSON.parse(localStorage.getItem('__test_keystore') || '{}') }));
    const rec = Object.values(kept.rec.computers)[0];
    assert.equal(rec.key.jwk, undefined, 'no private key in the app\'s storage');
    assert.ok(rec.key.pub);
    const boxed = JSON.parse(kept.box[`phone-link-${rec.device_id}`]);
    assert.ok(boxed.d && boxed.kty === 'EC', 'the private key is in the Keystore');
    await shot(phone, 'phone-link-phone-linked');

    // The computer sees the phone.
    await pc.waitForSelector('.pl-tile[data-state="linked"]', { timeout: 10000 });
    await pc.waitForSelector('#phone-link-computer .pl-list li:has-text("Pixel 9")');
    await shot(pc, 'phone-link-computer-linked');

    // Work through the link: a conversation made on the phone lands on the computer's Core.
    const made = await phone.evaluate(async () => { const m = await import('/js/api.js'); return m.api.post('/api/conversations', { title: 'Made on the phone' }); });
    assert.ok(made.id);
    const rows = (await db.query('SELECT title FROM conversations WHERE id = $1', [made.id])).rows;
    assert.equal(rows[0].title, 'Made on the phone');
    const st = await phone.evaluate(async () => { const m = await import('/js/api.js'); const s = await m.api.status(); return { ok: !!s, linked: m.linked() }; });
    assert.deepEqual(st, { ok: true, linked: true });
    // Pictures from the computer (uploads, generated images, screenshots) load through the link as blob: URLs,
    // and the blob is let go when the picture leaves the page.
    const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP8z8Dwn4GBgYGJgYGBAQAk/wP9U0mJ7AAAAABJRU5ErkJggg==';
    const pic = await phone.evaluate(async (b64) => {
      const m = await import('/js/api.js'); const media = await import('/js/link-media.js'); media._setKeepMs(200);
      const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      const f = await m.api.uploadFile(new File([bytes], 'dot.png', { type: 'image/png' }));
      const img = document.createElement('img'); img.id = 'pl-test-pic'; img.src = f.url || `/api/files/${f.id}`;
      document.querySelector('#thread').append(img);
      for (let i = 0; i < 100 && !(img.complete && img.naturalWidth); i++) await new Promise((r) => setTimeout(r, 50));
      const out = { url: f.url, src: img.getAttribute('src'), w: img.naturalWidth, held: media._held() };
      img.remove();
      await new Promise((r) => setTimeout(r, 600));
      out.after = media._held();
      out.revoked = await fetch(out.src).then(() => false, () => true);
      return out;
    }, PNG);
    assert.match(pic.url, /^\/api\/files\//);
    assert.match(pic.src, /^blob:/, 'shown from a blob, not asked of the app origin');
    assert.equal(pic.w, 2);
    assert.equal(pic.held, 1); assert.equal(pic.after, 0); assert.equal(pic.revoked, true, 'the blob URL is revoked');
    // A link to a file on the computer downloads through the link too.
    const dl = phone.waitForEvent('download');
    await phone.evaluate((u) => { const a = document.createElement('a'); a.href = u; a.download = 'dot.png'; a.id = 'pl-test-dl'; a.textContent = 'dot'; document.querySelector('#thread').append(a); }, pic.url);
    await phone.click('#pl-test-dl');
    assert.equal((await dl).suggestedFilename(), 'dot.png');
    // Its Settings say which computer it uses.
    await phone.evaluate(() => { history.pushState({}, '', '/settings/computers'); dispatchEvent(new PopStateEvent('popstate')); });
    await phone.waitForSelector('[data-section-id="phone"]:has-text("Linked to studio")');
    assert.match(await phone.locator('[data-section-id="phone"]').innerText(), /Android's secure key storage/);
    await shot(phone, 'phone-link-phone-settings');
    for (const plain of ['Made on the phone', '/api/conversations', PASSWORD]) assert.ok(!relayLog.join('\n').includes(plain), `the relay never sees ${plain}`);

    // A new start reconnects by itself.
    await phone.goto(`${phoneUrl}/`);
    await phone.waitForFunction(() => document.body.classList.contains('linked-mode'), null, { timeout: 30000 });
    assert.equal(await phone.locator('#setup-sheet').count(), 0, 'no setup on the next start');
    // A phone whose Keystore lost the key (a restored backup, the app reinstalled) is told to link again.
    const saved = await phone.evaluate(() => localStorage.getItem('__test_keystore'));
    await phone.evaluate(() => localStorage.setItem('__test_keystore', '{}'));
    await phone.goto(`${phoneUrl}/`);
    await phone.waitForSelector('#setup-sheet #choice-link', { timeout: 30000 });
    assert.match(await phone.locator('#pl-msg').innerText(), /link key is gone/);
    await phone.evaluate((v) => localStorage.setItem('__test_keystore', v), saved);
    await phone.goto(`${phoneUrl}/`);
    await phone.waitForFunction(() => document.body.classList.contains('linked-mode'), null, { timeout: 30000 });

    // Unlink on the computer: the phone is told and asks to link again on its next start.
    const id = await phone.evaluate(() => localStorage.getItem('teknik.coreUrl').slice(5));
    pc.once('dialog', (d) => d.accept());
    await pc.click(`#phone-link-computer li[data-device="${id}"] button:has-text("Unlink")`);
    await pc.waitForSelector(`#phone-link-computer li[data-device="${id}"]`, { state: 'detached', timeout: 10000 });
    await phone.goto(`${phoneUrl}/`);
    await phone.waitForSelector('#setup-sheet #choice-link', { timeout: 30000 });
    assert.match(await phone.locator('#pl-msg').innerText(), /unlinked this phone/);
    // Unlink on the phone too: the key leaves the Keystore.
    await phone.evaluate(async () => { const t = await import('/js/link-transport.js'); for (const r of t.records()) t.forget(r.device_id); });
    await phone.waitForFunction(() => Object.keys(JSON.parse(localStorage.getItem('__test_keystore') || '{}')).length === 0);
    await shot(phone, 'phone-link-phone-unlinked');

    assert.deepEqual(errors, []);
  } catch (e) {
    if (process.env.PL_DEBUG) { for (const p of browser.contexts().flatMap((c) => c.pages())) { console.log('URL', p.url(), await p.evaluate(() => document.body.className + ' | ' + JSON.stringify(Object.fromEntries(Object.entries(localStorage))).slice(0, 800) + JSON.stringify(Object.fromEntries(Object.entries(sessionStorage)))).catch(() => '')); } }
    throw e;
  } finally {
    await browser.close();
    phoneLink.stop(); relay.close();
    for (const s of [relaySrv, bundle, core]) { s.closeAllConnections?.(); s.close(); }
    await auth.stopRevokeListener().catch(() => {});
    await db.pool.end();
  }
});
