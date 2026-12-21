'use strict';
// Teknik in a browser lays out by window width, not by device, and respects a foldable's hinge (WP-W1, owner:
// "proper foldable support"). A real Core and linked computer "vps", Chromium:
//   1. Code in the browser at 412px wide (a phone): one pane, the sidebar is a drawer. A draft in the message box, an
//      open file scrolled down. Resized mid-session to 884px (an unfolded foldable): two panes, and the draft, the
//      open file and its scroll position are all still there. Back to 412px: still there.
//   2. The same 884px window with a vertical hinge (Viewport Segments API, emulated with a display feature): the
//      sidebar fills the left segment and the page the right one; nothing sits under the hinge. A horizontal fold
//      keeps the conversation in the top segment and the editor in the bottom one.
//   3. The app's pages (a conversation, Waiting for you, Computers and models) at 412 and 720: a drawer, then two
//      panes; the composer's draft survives the resize; with a hinge the sidebar and the page sit either side of it.
// Skips without Chromium or desktop/node_modules.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const H = require('./fixtures/code-web-harness');

H.env('cw-fold');

const box = (page, sel) => page.locator(sel).first().evaluate((n) => { const r = n.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }; });
// Playwright's own screenshot resets the device metrics (and so the hinge); take it through the same CDP session.
async function hingeShot(s, name) {
  if (!process.env.SHOTS) return;
  const { data } = await s.send('Page.captureScreenshot', { format: 'png' });
  fs.mkdirSync(process.env.SHOTS, { recursive: true });
  fs.writeFileSync(path.join(process.env.SHOTS, `${name}.png`), Buffer.from(data, 'base64'));
}
async function hinge(page, { width, height, orientation, offset, mask }) {
  const s = await page.context().newCDPSession(page);
  await s.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 2, mobile: false, displayFeature: { orientation, offset, maskLength: mask } });
  return s;
}

test('resizing from 412 to 884 wide keeps the draft, the open file and its scroll; hinges are respected', { skip: H.skip, timeout: 240000 }, async () => {
  const h = await H.setup({ sessionsMode: 'agent' });
  fs.writeFileSync(path.join(h.ws, 'site', 'long.txt'), Array.from({ length: 400 }, (_, i) => `line ${i + 1}`).join('\n') + '\n');
  try {
    const page = await h.newPage({ viewport: { width: 412, height: 915 }, hasTouch: true });
    await h.login(page);
    await page.goto(h.base + '/code/?computer=vps&root=workspace&path=site');
    await page.waitForSelector('#btn-side', { state: 'visible' });
    // One pane: the sidebar is off screen until the title bar's button opens it.
    assert.ok((await box(page, '#psidebar')).right <= 0, 'a drawer at 412px');
    await page.fill('#ai .ai-input', 'a draft I have not sent yet');
    await page.click('#btn-side');
    await page.click('.tree-row[data-path="/workspace/site/long.txt"]');
    await page.waitForFunction(() => window.__teknik.editor.text().startsWith('line 1\n'));
    await page.evaluate(() => { document.querySelector('.cm-scroller').scrollTop = 2000; });
    await page.waitForTimeout(200);
    const scrolled = await page.evaluate(() => document.querySelector('.cm-scroller').scrollTop);
    assert.ok(scrolled > 1000, `scrolled the file (${scrolled})`);
    await h.shot(page, 'w1-fold-412');

    // Unfold: 884px wide, mid-session.
    await page.setViewportSize({ width: 884, height: 915 });
    await page.waitForTimeout(300);
    const side = await box(page, '#psidebar');
    const main = await box(page, '.pmain');
    assert.ok(side.left >= 0 && side.width >= 180, `the sidebar is a pane at 884px (${JSON.stringify(side)})`);
    assert.ok(main.left >= side.right - 1, 'the page beside it');
    assert.ok(!(await page.isVisible('#btn-side')), 'no drawer button with two panes');
    assert.strictEqual(await page.inputValue('#ai .ai-input'), 'a draft I have not sent yet', 'the draft survives');
    assert.ok(await page.evaluate(() => window.__teknik.editor.text().startsWith('line 1\n')), 'the open file survives');
    assert.strictEqual(await page.locator('.tab').count(), 1);
    const after = await page.evaluate(() => document.querySelector('.cm-scroller').scrollTop);
    assert.ok(Math.abs(after - scrolled) < 40, `the scroll position survives (${scrolled} -> ${after})`);
    await h.shot(page, 'w1-fold-884');
    // Close the editor: the conversation with its draft is back.
    await page.click('#mode-chat'); // back to Chat: the conversation with its draft
    assert.ok(await page.isVisible('#ai .ai-input'));
    assert.strictEqual(await page.inputValue('#ai .ai-input'), 'a draft I have not sent yet');
    // Fold again: one pane, still the same draft.
    await page.setViewportSize({ width: 412, height: 915 });
    await page.waitForTimeout(300);
    assert.ok((await box(page, '#psidebar')).right <= 0, 'a drawer again');
    assert.strictEqual(await page.inputValue('#ai .ai-input'), 'a draft I have not sent yet');

    // A vertical hinge at 430px (24px wide) in an 884px window: nothing under it.
    const hp = await h.newPage({ viewport: null });
    const hs1 = await hinge(hp, { width: 884, height: 900, orientation: 'vertical', offset: 430, mask: 24 });
    await h.login(hp);
    await hp.goto(h.base + '/code/?computer=vps&root=workspace&path=site');
    await hp.waitForSelector('.tree-row[data-path="/workspace/site/README.md"]');
    assert.ok(await hp.evaluate(() => matchMedia('(horizontal-viewport-segments: 2)').matches), 'two segments');
    const s1 = await box(hp, '#psidebar'); const m1 = await box(hp, '.pmain');
    assert.ok(s1.left >= 0 && s1.right <= 430.5, `the sidebar fills the left segment (${JSON.stringify(s1)})`);
    assert.ok(m1.left >= 453.5 && m1.right <= 884.5, `the page fills the right segment (${JSON.stringify(m1)})`);
    await hp.fill('#ai .ai-input', 'beside the hinge');
    await hingeShot(hs1, 'w1-fold-hinge-code');
    // A horizontal fold (a half-open laptop or phone): the conversation above, the editor below.
    const vp = await h.newPage({ viewport: null });
    const hs2 = await hinge(vp, { width: 884, height: 1000, orientation: 'horizontal', offset: 480, mask: 20 });
    await h.login(vp);
    await vp.goto(h.base + '/code/?computer=vps&root=workspace&path=site');
    await vp.waitForSelector('.tree-row[data-path="/workspace/site/README.md"]');
    assert.ok(await vp.evaluate(() => matchMedia('(vertical-viewport-segments: 2)').matches), 'two segments, one above the other');
    await vp.click('.tree-row[data-path="/workspace/site/README.md"]');
    await vp.waitForFunction(() => window.__teknik.editor.text().startsWith('# Site'));
    const c = await box(vp, '.convo'); const e = await box(vp, '#editor-pane');
    assert.ok(c.height > 100 && c.bottom <= 480.5, `the conversation in the top segment (${JSON.stringify(c)})`);
    assert.ok(e.top >= 499.5, `the editor in the bottom segment (${JSON.stringify(e)})`);
    await hingeShot(hs2, 'w1-fold-hinge-code-horizontal');

    // The app's pages, by width: a conversation, Waiting for you, Computers and models.
    const app = await h.newPage({ viewport: { width: 412, height: 915 }, hasTouch: true });
    await h.login(app);
    assert.ok((await box(app, '#sidebar')).right <= 0, 'the app\'s sidebar is a drawer at 412px');
    await app.fill('#input', 'an app draft');
    // 720px: an unfolded foldable, below the phone layout's 820px line.
    await app.setViewportSize({ width: 720, height: 915 });
    await app.waitForTimeout(300);
    const as = await box(app, '#sidebar');
    assert.ok(as.left >= 0 && as.width >= 180, `the app's sidebar is a pane at 720px (${JSON.stringify(as)})`);
    assert.strictEqual(await app.inputValue('#input'), 'an app draft', 'the composer draft survives');
    for (const p of ['/waiting', '/models']) {
      await app.goto(h.base + p);
      await app.waitForSelector('#shell:not([hidden])');
      await app.waitForTimeout(300);
      const sb = await box(app, '#sidebar'); const mn = await box(app, 'main.main');
      assert.ok(sb.left >= 0 && mn.left >= sb.right - 1, `${p}: two panes at 720px`);
      await h.shot(app, `w1-fold-app-720${p.replace('/', '-')}`);
    }
    await app.setViewportSize({ width: 412, height: 915 });
    await app.waitForTimeout(300);
    assert.ok((await box(app, '#sidebar')).right <= 0, 'one pane again');
    const happ = await h.newPage({ viewport: null });
    const hs3 = await hinge(happ, { width: 884, height: 900, orientation: 'vertical', offset: 430, mask: 24 });
    await h.login(happ);
    const hs = await box(happ, '#sidebar'); const hm = await box(happ, 'main.main');
    assert.ok(hs.right <= 430.5 && hm.left >= 453.5, `the app either side of the hinge (${JSON.stringify([hs, hm])})`);
    await hingeShot(hs3, 'w1-fold-hinge-app');
    assert.deepStrictEqual(h.errors, []);
  } finally {
    await h.close();
  }
});
