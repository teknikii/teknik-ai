'use strict';
// Teknik in a browser without a linked computer (WP-W1, docs/contracts.md section 42): a real Core (no engine) and
// Chromium signed in as the owner.
//   1. A folder on this computer through the File System Access API (Chromium). showDirectoryPicker is replaced by a
//      folder in the page's private file system (a real FileSystemDirectoryHandle). The Open a project sheet's
//      "Choose a folder" opens it at /code/?local=<id>: the tree, edit and save (the file changes in that folder), the
//      terminal and the agent say plainly what a browser cannot do. A reload reopens it; the app's Projects list has it.
//   2. A browser without folder access: the sheet says so instead of offering a button. Over SSH says it needs the
//      desktop app.
//   3. The installed web app: the manifest's three shortcuts, and /?do=ask and /?do=project do what they say.
//   4. Notifications are off until the person turns them on in Settings, Notifications (the browser asks once); then
//      a notification shows. The badge follows Waiting for you.
// Skips without Chromium or desktop/node_modules.
const test = require('node:test');
const assert = require('node:assert');
const H = require('./fixtures/code-web-harness');

H.env('cw-local');

// The folder picker, answered with a folder "myproj" in the page's private file system, with two files in it.
const PICKER = `(() => {
  window.showDirectoryPicker = async () => {
    sessionStorage.setItem('picked', String(Number(sessionStorage.getItem('picked') || 0) + 1));
    const root = await navigator.storage.getDirectory();
    const d = await root.getDirectoryHandle('myproj', { create: true });
    for (const [name, text] of [['hello.txt', 'hello\\n'], ['notes.md', '# Notes\\n']]) {
      const f = await d.getFileHandle(name, { create: true });
      if ((await f.getFile()).size === 0) { const w = await f.createWritable(); await w.write(text); await w.close(); }
    }
    return d;
  };
})();`;
const readOpfs = (page, name) => page.evaluate(async (n) => {
  const d = await (await navigator.storage.getDirectory()).getDirectoryHandle('myproj');
  return (await (await d.getFileHandle(n)).getFile()).text();
}, name);

test('a folder on this computer in the browser, the installed app\'s shortcuts, opt-in notifications', { skip: H.skip, timeout: 180000 }, async () => {
  const h = await H.setup({ engine: false });
  try {
    const page = await h.newPage();
    await page.context().addInitScript(PICKER);
    await page.context().grantPermissions(['notifications'], { origin: h.base });
    await h.login(page);

    // 1. Open a project (Ctrl+O), This computer, Choose a folder.
    await page.keyboard.press('Control+o');
    await page.waitForSelector('.op-sheet');
    assert.match(await page.textContent('.op-foot'), /The folder stays on this computer/);
    await h.shot(page, 'w1-open-sheet-browser');
    await page.click('.op-go');
    await page.waitForURL(/\/code\/\?local=[A-Za-z0-9_-]+$/);
    await page.waitForSelector('.tree-row[data-path="/myproj/hello.txt"]');
    const picked = () => page.evaluate(() => Number(sessionStorage.getItem('picked') || 0));
    assert.strictEqual(await picked(), 1);
    assert.strictEqual((await page.textContent('#ps-where')).trim(), 'This browser');
    assert.match(await page.textContent('#chip-folder'), /myproj in this browser/);
    await page.click('.tree-row[data-path="/myproj/hello.txt"]');
    await page.waitForFunction(() => window.__teknik.editor.text() === 'hello\n');
    await page.click('.cm-content'); await page.keyboard.press('Control+End'); await page.keyboard.type('saved from the browser\n');
    await page.keyboard.press('Control+s');
    await h.until(async () => (await readOpfs(page, 'hello.txt').catch(() => '')) === 'hello\nsaved from the browser\n'); // read while the save writes: try again
    // The agent and the terminal say what a browser cannot do.
    assert.match(await page.textContent('#ai'), /The coding agent runs programs, which a browser cannot\./);
    await page.click('#btn-terminal');
    await page.waitForFunction(() => /A browser cannot run commands|cannot run commands/.test(document.querySelector('#terminal-panel').innerText));
    await page.click('#btn-terminal');
    await h.shot(page, 'w1-code-browser-folder');
    // A reload reopens it from the remembered folder.
    await page.reload();
    await page.waitForSelector('.tree-row[data-path="/myproj/notes.md"]');
    assert.strictEqual(await picked(), 1, 'no picker the second time');
    // The app's Projects list has it, and a second choice of the same folder keeps one entry.
    await page.goto(h.base + '/');
    await page.waitForSelector('#shell:not([hidden])');
    await page.waitForSelector('.proj-folder:has-text("myproj")');
    assert.match(await page.textContent('.proj-folder:has-text("myproj")'), /this browser/);
    await page.keyboard.press('Control+o');
    await page.click('.op-go');
    await page.waitForURL(/\/code\/\?local=/);
    assert.strictEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('teknik.web.projects')).length), 1, 'the same folder once');

    // 2. No folder access in this browser: the sheet says so; Over SSH needs the desktop app.
    const plain = await h.newPage();
    await plain.context().addInitScript('delete window.showDirectoryPicker;');
    await h.login(plain);
    await plain.goto(h.base + '/?do=project');
    await plain.waitForSelector('.op-sheet');
    assert.match(await plain.textContent('.op-unavailable'), /This browser cannot open folders on this computer\. Chrome, Edge and other Chromium browsers can\./);
    assert.strictEqual(await plain.locator('.op-go').count(), 0);
    await plain.click('.op-tab[data-tab="ssh"]');
    assert.match(await plain.textContent('.op-unavailable'), /Over SSH needs the desktop app/);
    await h.shot(plain, 'w1-open-sheet-no-fsa');
    await plain.goto(h.base + '/code/?local=nope');
    await plain.waitForSelector('.web-problem');
    assert.match(await plain.textContent('.web-problem'), /This browser cannot open folders on this computer/);

    // 3. The installed app's shortcuts.
    const m = await (await fetch(h.base + '/manifest.webmanifest')).json();
    assert.deepStrictEqual(m.shortcuts.map((s) => s.url), ['/', '/?do=ask', '/?do=project']);
    await page.goto(h.base + '/?do=ask');
    await page.waitForSelector('#shell:not([hidden])');
    await page.waitForFunction(() => document.activeElement && document.activeElement.id === 'input');
    assert.strictEqual(new URL(page.url()).search, '', 'the address is clean again');
    await page.goto(h.base + '/?do=project');
    await page.waitForSelector('.op-sheet');
    await page.keyboard.press('Escape');

    // 4. Notifications: off until turned on, then shown.
    const before = await page.evaluate(async () => (await import('/js/web-os.js')).webNotify('approval', 'Allow run_command?', '/waiting', { force: true }));
    assert.strictEqual(before, false, 'nothing before opt-in');
    await page.goto(h.base + '/settings/notifications');
    await page.waitForSelector('input[data-web-notify]');
    assert.strictEqual(await page.isChecked('input[data-web-notify]'), false);
    await h.shot(page, 'w1-settings-notifications');
    await page.locator('input[data-web-notify]').evaluate((n) => n.click());
    await page.waitForFunction(() => localStorage.getItem('teknik.web.notify') === '1');
    await page.evaluate(() => { window.__badges = []; navigator.setAppBadge = async (n) => { window.__badges.push(n); }; navigator.clearAppBadge = async () => { window.__badges.push(0); }; });
    const after = await page.evaluate(async () => (await import('/js/web-os.js')).webNotify('approval', 'Allow run_command?', '/waiting', { force: true }));
    assert.strictEqual(after, true, 'shown once turned on');
    const badge = await page.evaluate(async () => { const m = await import('/js/web-os.js'); const w = m.createWebWaitingWatch((a) => ['approval', a.id, '/waiting']); w([{ id: 'a' }, { id: 'b' }]); w([]); return window.__badges; });
    assert.deepStrictEqual(badge, [2, 0]);
    // Off again.
    await page.locator('input[data-web-notify]').evaluate((n) => n.click());
    await page.waitForFunction(() => localStorage.getItem('teknik.web.notify') === null);
    assert.deepStrictEqual(h.errors, []);
  } finally {
    await h.close();
  }
});
