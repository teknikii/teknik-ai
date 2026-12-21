'use strict';
// Code in the browser never lets one person reach another's computer (WP-W1, docs/contracts.md section 42). A real
// Core with the owner's computer "vps" linked and a coding session running there, and a second person, "guest", signed
// in on the same Core with their own cookie session. In Chromium, /code/?computer=vps as the guest shows the same
// plain refusal as for a computer that does not exist, with no files, no terminal and no agent; every API the page uses
// refuses the guest (403 or 404, never the owner's data); the owner's session and its approval cannot be read,
// steered or decided by the guest. Signed out, /code/ says to sign in. The owner asking for a computer or folder that
// is not theirs gets the same refusal. Skips without Chromium or desktop/node_modules.
const test = require('node:test');
const assert = require('node:assert');
const H = require('./fixtures/code-web-harness');

H.env('cw-sec');

test('a second user cannot open the owner\'s project or computer from /code/', { skip: H.skip, timeout: 180000 }, async () => {
  const h = await H.setup({ sessionsMode: 'agent' });
  try {
    // The owner's coding session on vps, with a permission request waiting.
    const started = await h.api('POST', '/api/computers/vps/sessions', { root: 'workspace', path: 'site', mode: 'full', confirm: true });
    assert.strictEqual(started.status, 201, started.text);
    const liveId = started.body.live_id;
    assert.strictEqual(started.body.root, 'workspace'); assert.strictEqual(started.body.path, 'site');
    await h.api('POST', `/api/live/${liveId}/input`, { type: 'message', text: 'write it' });
    const item = await h.until(async () => ((await h.api('GET', '/api/approvals?kind=live')).body.data || [])[0]);

    // The guest: a person on the same Core, signed in with their own cookie.
    const guest = await h.auth.ensureUser('guest');
    const cookie = (await h.auth.createSession(guest.id, 'test-browser')).secret;
    const asGuest = async (method, p, body) => {
      const r = await fetch(h.base + p, { method, headers: { cookie: `tk_session=${cookie}`, 'x-teknik-app': '1', ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
      return { status: r.status, text: await r.text() };
    };
    // Every API the browser's Code view uses on a computer refuses the guest.
    const calls = [
      ['GET', '/api/computers'],
      ['GET', '/api/computers/vps/roots'],
      ['GET', '/api/computers/vps/files?root=workspace&path=site'],
      ['GET', '/api/computers/vps/file?root=workspace&path=site/README.md'],
      ['PUT', '/api/computers/vps/file', { root: 'workspace', path: 'site/README.md', text: 'x', confirm: true }],
      ['POST', '/api/computers/vps/search', { root: 'workspace', path: 'site', query: 'Hello' }],
      ['GET', '/api/computers/vps/git?root=workspace&path=site'],
      ['POST', '/api/computers/vps/run', { root: 'workspace', cwd: 'site', command: 'id', confirm: true }],
      ['GET', '/api/computers/vps/sessions'],
      ['POST', '/api/computers/vps/sessions', { root: 'workspace', path: 'site', mode: 'full', confirm: true }],
      ['GET', `/api/live/${liveId}`],
      ['GET', `/api/live/${liveId}/stream`],
      ['POST', `/api/live/${liveId}/input`, { type: 'message', text: 'from the guest' }],
      ['POST', `/api/approvals/${encodeURIComponent(item.id)}/decide`, { decision: 'once' }],
    ];
    for (const [method, p, body] of calls) {
      const r = await asGuest(method, p, body);
      assert.ok([403, 404].includes(r.status), `${method} ${p} as the guest: ${r.status} ${r.text.slice(0, 200)}`);
      assert.doesNotMatch(r.text, /README|Hello|TeknikWork|write it/, `${method} ${p} leaks nothing`);
    }
    // Lists the guest may read do not include the owner's session or approval.
    assert.deepStrictEqual(JSON.parse((await asGuest('GET', '/api/live')).text).data, []);
    assert.deepStrictEqual(JSON.parse((await asGuest('GET', '/api/approvals')).text).data, []);
    // The owner's approval is still waiting, the input never reached the agent.
    assert.strictEqual((await h.api('GET', '/api/approvals?kind=live')).body.count, 1);

    // In the browser, as the guest.
    const page = await h.newPage();
    await page.context().addCookies([{ name: 'tk_session', value: cookie, url: h.base }]);
    await page.goto(h.base + '/code/?computer=vps&root=workspace&path=site');
    await page.waitForSelector('.web-problem');
    assert.match(await page.textContent('.web-problem'), /Only the owner of this Teknik Core can open folders on its computers\./);
    assert.strictEqual(await page.locator('.tree-row').count(), 0, 'no files');
    assert.ok(!(await page.evaluate(() => document.body.classList.contains('has-folder'))), 'no project open');
    await h.shot(page, 'w1-code-guest-refused');
    // The guest's recent projects in this browser do not gain the owner's folder.
    assert.deepStrictEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('teknik.web.projects') || '[]')), []);

    // Signed out: sign in first.
    const out = await h.newPage();
    await out.goto(h.base + '/code/?computer=vps&root=workspace&path=site');
    await out.waitForSelector('#welcome-note a[href="/"]');
    assert.match(await out.textContent('#welcome-note'), /Sign in to Teknik first/);

    // The owner, asking for a computer that is not theirs or a folder outside what vps shares: the same refusal.
    const owner = await h.newPage();
    await h.login(owner);
    for (const q of ['computer=elsewhere&root=workspace', 'computer=vps&root=secret', 'computer=vps&root=workspace&path=../..', 'computer=vps&root=workspace&path=%2Fetc']) {
      await owner.goto(`${h.base}/code/?${q}`);
      await owner.waitForSelector('.web-problem');
      assert.match(await owner.textContent('.web-problem'), /is not one of your connected computers, or it does not share that folder\./, q);
      assert.strictEqual(await owner.locator('.tree-row').count(), 0, q);
    }
    assert.deepStrictEqual(h.errors, []);
  } finally {
    await h.close();
  }
});
