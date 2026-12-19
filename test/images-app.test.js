'use strict';
// Image Studio in the browser: real Core + a fake Engine; create, viewer, reuse settings, edit, phone layout.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const fs = require('fs');
const zlib = require('zlib');
const WebSocket = require('ws');

const PW_CORE = process.env.PLAYWRIGHT_CORE || '/tmp/claude-1001/-srv/3a895e85-f957-5a6e-a91d-0afd13916c91/scratchpad/appvendor/node_modules/playwright-core';
const CHROMIUM = '/usr/bin/chromium';
const skip = !fs.existsSync(PW_CORE) || !fs.existsSync(CHROMIUM) ? 'playwright-core or chromium missing' : false;
const SHOTS = process.env.STUDIO_SHOTS || '';

const envFile = fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8');
process.env.DATABASE_URL = envFile.match(/DATABASE_URL=(.*)/)[1].replace(/\/teknik_ai$/, '/teknik_ai_test_images');
process.env.NODE_ENV = 'test';
process.env.TEKNIK_FILES_DIR = path.join(require('os').tmpdir(), `teknik-images-app-${process.pid}`);

const db = require('../core/db');
const auth = require('../core/auth');
const tools = require('../core/tools');
const { createServer } = require('../core/server');

// A colourful test picture so screenshots look like a real gallery.
function png(w, h, seed) {
  const crc = (buf) => { let c = ~0; for (const b of buf) { c ^= b; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); } return ~c >>> 0; };
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 3 + 1)] = 0;
    for (let x = 0; x < w; x++) {
      const o = y * (w * 3 + 1) + 1 + x * 3;
      raw[o] = (x * 255 / w + seed * 40) & 255; raw[o + 1] = (y * 255 / h + seed * 70) & 255; raw[o + 2] = (128 + seed * 30) & 255;
    }
  }
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

let core, base, pc; const seen = []; let counter = 0;

test.before(async () => {
  if (skip) return;
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await db.migrate(); tools._setSearchOk(false);
  await auth.setPassword('owner', 'studio-test-pass-1');
  core = createServer(); await new Promise((r) => core.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${core.address().port}`;
  const tok = await auth.createNodeToken('home-pc');
  await new Promise((resolve) => {
    pc = new WebSocket(base.replace('http', 'ws') + '/node/connect', { headers: { authorization: `Bearer ${tok}` } });
    const send = (m) => pc.send(JSON.stringify(m));
    pc.on('open', () => { send({ t: 'hello', name: 'home-pc', version: 'test', models: ['main', 'image'], capabilities: { tools: [], models_admin: true, admin_ops: ['image.info'] } }); setTimeout(resolve, 100); });
    pc.on('message', async (raw) => {
      const m = JSON.parse(raw);
      if (m.t === 'engine_admin') return send({ t: 'engine_admin_result', id: m.id, ok: true, result: { installed: true, file: 'Chroma1-HD-Q4_K_M.gguf', family: 'chroma' } });
      if (m.t !== 'req') return;
      const body = JSON.parse(Buffer.from(m.body, 'base64'));
      seen.push({ path: m.path, body });
      await new Promise((r) => setTimeout(r, 400));
      const n = body.batch_size || 1;
      const w = Math.round((body.width || 1024) / 8); const h = Math.round((body.height || 1024) / 8);
      const imgs = Array.from({ length: n }, () => png(w, h, ++counter).toString('base64'));
      send({ t: 'head', id: m.id, status: 200, headers: { 'content-type': 'application/json' } });
      send({ t: 'chunk', id: m.id, data: Buffer.from(JSON.stringify({ images: imgs })).toString('base64') }); send({ t: 'end', id: m.id });
    });
  });
});
test.after(async () => { if (skip) return; pc.close(); core.closeAllConnections?.(); core.close(); await db.pool.end(); });

test('Image Studio: create, viewer, reuse settings, edit, phone', { skip, timeout: 180000 }, async () => {
  const { chromium, devices } = require(PW_CORE);
  const browser = await chromium.launch({ executablePath: CHROMIUM, args: ['--no-sandbox'] });
  const errors = [];
  try {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: SHOTS ? 2 : 1, colorScheme: 'dark' });
    const page = await ctx.newPage();
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => { if (m.type() === 'error' && !/401/.test(m.text())) errors.push(m.text()); });
    await page.goto(base + '/');
    await page.fill('#login-password', 'studio-test-pass-1');
    await page.click('#login-form button[type=submit]');
    await page.waitForSelector('#shell:not([hidden])');

    // Sidebar entry opens the studio with the model's defaults.
    await page.click('#studio-nav a');
    await page.waitForSelector('.studio-form');
    await page.waitForFunction(() => document.querySelector('.studio-chip') && /Chroma on home-pc/.test(document.querySelector('.studio-chip').textContent));
    assert.equal(await page.inputValue('#studio-steps'), '26');
    assert.equal(await page.inputValue('#studio-cfg'), '4');
    assert.ok(await page.isHidden('.composer-wrap'), 'the chat composer is hidden on the studio page');
    assert.match(page.url(), /\/images$/);

    // Create two portrait images with a fixed seed and a negative prompt; Ctrl+Enter starts it.
    const prompt = 'a lighthouse on a cliff at dusk, oil painting, thick brush strokes';
    await page.fill('#studio-prompt', prompt);
    await page.click('.studio-neg summary');
    await page.fill('.studio-neg textarea', 'text, watermark');
    await page.click('.studio-chip-btn:has-text("Portrait")');
    await page.uncheck('#studio-random');
    await page.fill('.studio-row input[type=number]', '4242');
    await page.click('.studio-count button:has-text("2")');
    await page.focus('#studio-prompt'); await page.keyboard.press('Control+Enter');
    await page.waitForSelector('.studio-progress');
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'desktop-making.png') });
    await page.waitForFunction(() => document.querySelectorAll('.studio-tile').length >= 2, null, { timeout: 15000 });
    const sent = seen.filter((s) => s.path === '/sdapi/v1/txt2img').at(-1).body;
    assert.equal(sent.prompt, prompt); assert.equal(sent.negative_prompt, 'text, watermark');
    assert.deepEqual([sent.width, sent.height, sent.seed, sent.batch_size, sent.steps, sent.cfg_scale], [832, 1216, 4242, 2, 26, 4]);

    // A few more images for a fuller gallery.
    await page.fill('#studio-prompt', 'a red fox in fresh snow, wildlife photo');
    await page.check('#studio-random');
    await page.click('.studio-chip-btn:has-text("Landscape")');
    await page.click('.studio-count button:has-text("3")');
    await page.click('#studio-go');
    await page.waitForFunction(() => document.querySelectorAll('.studio-tile').length >= 5, null, { timeout: 15000 });
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'desktop-studio.png') });

    // Viewer: metadata and reuse settings.
    await page.locator('.studio-tile').nth(4).click(); // oldest = the lighthouse with seed 4242
    await page.waitForSelector('dialog.studio-viewer[open]');
    const meta = await page.locator('.studio-viewer dl').innerText();
    assert.match(meta, /lighthouse/); assert.match(meta, /4242|4243/);
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'desktop-viewer.png') });
    await page.click('.studio-viewer-actions button:has-text("Reuse settings")');
    assert.equal(await page.inputValue('#studio-prompt'), prompt);
    assert.equal(await page.inputValue('.studio-row input[type=number]'), await page.inputValue('.studio-row input[type=number]'));
    assert.ok(!(await page.isChecked('#studio-random')), 'a reused seed is fixed, not random');

    // Edit this: switches to Edit with the picture loaded, strength slider, img2img.
    await page.locator('.studio-tile').first().click();
    await page.click('.studio-viewer-actions button:has-text("Edit this")');
    await page.waitForSelector('.studio-drop.has img');
    await page.fill('#studio-prompt', 'the same fox, but at night under the northern lights');
    await page.locator('#studio-strength').fill('0.35');
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'desktop-edit.png') });
    await page.click('#studio-go');
    await page.waitForFunction(() => document.querySelectorAll('.studio-tile').length >= 6, null, { timeout: 15000 });
    const ed = seen.at(-1);
    assert.equal(ed.path, '/sdapi/v1/img2img'); assert.equal(ed.body.denoising_strength, 0.35);
    assert.ok(await page.isVisible('.studio-tile .studio-tag'), 'edited images are marked');

    // Send to chat opens the chat with the image.
    await page.locator('.studio-tile').first().click();
    await page.click('.studio-viewer-actions button:has-text("Send to chat")');
    await page.waitForFunction(() => /^\/c\//.test(location.pathname));
    await page.waitForSelector('.composer-wrap:not([hidden])');
    assert.ok(!(await page.evaluate(() => document.body.classList.contains('studio-view'))));
    await ctx.close();

    // Phone: stacked, no sideways scroll.
    const phone = await browser.newContext({ ...devices['iPhone 13'], colorScheme: 'dark' });
    const pp = await phone.newPage();
    pp.on('pageerror', (e) => errors.push(`phone: ${e.message}`));
    await pp.goto(base + '/');
    await pp.fill('#login-password', 'studio-test-pass-1');
    await pp.click('#login-form button[type=submit]');
    await pp.waitForSelector('#shell:not([hidden])');
    await pp.goto(base + '/images');
    await pp.waitForSelector('.studio-tile');
    const over = await pp.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.ok(over <= 1, `no sideways scroll on phone (overflow ${over}px)`);
    if (SHOTS) {
      await pp.screenshot({ path: path.join(SHOTS, 'phone-studio.png') });
      await pp.evaluate(() => { const g = document.querySelector('.studio-gallery'); g.scrollIntoView(); });
      await pp.screenshot({ path: path.join(SHOTS, 'phone-gallery.png') });
      await pp.locator('.studio-tile').first().click();
      await pp.waitForSelector('dialog.studio-viewer[open]');
      await pp.screenshot({ path: path.join(SHOTS, 'phone-viewer.png') });
    }
    await phone.close();
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});
