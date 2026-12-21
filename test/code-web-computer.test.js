'use strict';
// Code in the browser on a linked computer (WP-W1, docs/contracts.md section 42): a real Core serving the web build
// of the Code view at /code/, a real engine "vps" sharing its Workspace folder, a fake `teknik` for coding sessions
// (test/fixtures/fake-teknik.js, mode agent), and Chromium signed in with the owner's cookie session. Opens
// Workspace/site on vps as a project and uses it like the desktop app: the tree, edit and save (the file changes on
// that computer), project search, git (badge, diff, stage, commit), the terminal (a line runs there), and the coding
// agent (a session on vps: its reply, its write card, the one approval card, Allow once reaches the agent).
// Screenshots (SHOTS=dir) at a desktop size and a phone size. Skips without Chromium or desktop/node_modules.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const H = require('./fixtures/code-web-harness');

H.env('cw-pc');

test('a folder on a linked computer as a project in the browser: files, search, git, terminal, agent', { skip: H.skip, timeout: 240000 }, async () => {
  const h = await H.setup({ sessionsMode: 'agent', git: true });
  const site = path.join(h.ws, 'site');
  try {
    const page = await h.newPage();
    await h.login(page);
    // The computer's files page offers the folder as a project.
    await page.goto(h.base + '/computers/vps?root=workspace&path=site');
    await page.waitForSelector('.pc-open-project');
    assert.strictEqual(await page.getAttribute('.pc-open-project', 'href'), '/code/?computer=vps&root=workspace&path=site');
    await page.click('.pc-open-project');
    await page.waitForURL(/\/code\/\?computer=vps/);
    await page.waitForSelector('.tree-row[data-path="/workspace/site/README.md"]');
    assert.strictEqual((await page.textContent('#folder-name')).trim(), 'site');
    assert.strictEqual((await page.textContent('#ps-where')).trim(), 'vps');
    assert.match(await page.textContent('#chip-folder'), /Workspace\/site on vps/);
    assert.match(await page.title(), /site.*vps/);

    // Edit and save: the file changes on vps.
    await page.click('.tree-row[data-path="/workspace/site/README.md"]');
    await page.waitForFunction(() => window.__teknik.editor.text().startsWith('# Site'));
    await page.click('.cm-content'); await page.keyboard.press('Control+End'); await page.keyboard.type('Edited in the browser.\n');
    await page.keyboard.press('Control+s');
    await h.until(() => fs.readFileSync(path.join(site, 'README.md'), 'utf8').includes('Edited in the browser.'));
    // Changed on vps meanwhile: the save does not overwrite it.
    fs.writeFileSync(path.join(site, 'README.md'), '# Site\n\nChanged on vps.\n');
    await page.keyboard.type('More.\n');
    await page.keyboard.press('Control+s');
    await page.waitForSelector('.toast.bad:has-text("README.md changed on vps since it was opened")');
    assert.strictEqual(fs.readFileSync(path.join(site, 'README.md'), 'utf8'), '# Site\n\nChanged on vps.\n', 'a file changed on the computer is never overwritten');

    // Git: the edit shows, the diff opens, stage and commit run on vps.
    await page.waitForSelector('#git-count:not([hidden])', { timeout: 15000 });
    await page.click('.side-tab[data-side="git"]');
    await page.waitForSelector('#git .git-row[data-path="README.md"]');
    await page.click('#git .git-row[data-path="README.md"] .git-file');
    await page.waitForSelector('#diff-bar:not([hidden])');
    await page.click('#diff-close');
    await page.click('#git .git-row[data-path="README.md"] [aria-label="Stage README.md"]');
    await page.waitForSelector('#git .git-row[data-staged="1"][data-path="README.md"]');
    await page.fill('.git-msg', 'From the browser');
    await page.keyboard.press('Control+Enter');
    await page.waitForFunction(() => document.querySelector('#git .git-subject') && document.querySelector('#git .git-subject').textContent === 'From the browser', null, { timeout: 15000 });
    const log = require('child_process').execFileSync('git', ['log', '-1', '--format=%s'], { cwd: site, encoding: 'utf8' }).trim();
    assert.strictEqual(log, 'From the browser');

    // Project search.
    await page.click('.side-tab[data-side="search"]');
    await page.fill('.search-input', 'greeting');
    await page.keyboard.press('Enter');
    await page.waitForSelector('.sr-hit');
    assert.match(await page.textContent('#search'), /app\.js/);
    await page.click('.side-tab[data-side="files"]');

    // The terminal: a line runs on vps, in the project folder, and cd moves.
    await page.click('#btn-terminal');
    await page.waitForFunction(() => /vps:Workspace\/site \$/.test(document.querySelector('#terminal-panel').innerText));
    await page.keyboard.type('pwd\r');
    await page.waitForFunction((dir) => document.querySelector('#terminal-panel').innerText.includes(dir), site);
    await page.keyboard.type('cd src\r');
    await page.keyboard.type('ls\r');
    await page.waitForFunction(() => /app\.js/.test(document.querySelector('#terminal-panel').innerText));
    await h.shot(page, 'w1-code-terminal-desktop');
    await page.click('#btn-terminal');

    // The coding agent: asks before starting a session on vps, then works there; its write asks first.
    await page.fill('#ai .ai-input', 'write a notes file');
    await page.keyboard.press('Enter');
    await page.waitForSelector('.dlg');
    assert.match(await page.textContent('.dlg'), /Start a coding session on vps\?/);
    assert.match(await page.textContent('.dlg'), /Workspace\/site on vps/);
    await page.click('.dlg .btn.primary');
    const perm = page.locator('#ai .agent-card.permission');
    await perm.waitFor({ timeout: 20000 });
    assert.match(await page.textContent('#ai'), /Working on: write a notes file/);
    const write = page.locator('#ai .agent-tool[data-tool="write"]');
    assert.match(await write.locator('.agent-tool-head').textContent(), /notes\.txt/);
    assert.doesNotMatch(await write.locator('.agent-tool-head').textContent(), new RegExp(h.ws.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), 'paths show inside the project, not the computer\'s');
    assert.deepStrictEqual((await perm.locator('.ap-card .ap-btn').allTextContents()).map((t) => t.replace(/\s+/g, ' ').trim()), ['Allow onceEnter', 'Always allow here', 'RefuseEsc']);
    // The same request is in Waiting for you, here and in the app.
    await page.waitForFunction(() => document.getElementById('ps-waiting-count') && !document.getElementById('ps-waiting-count').hidden, null, { timeout: 20000 });
    const waiting = await h.api('GET', '/api/approvals?kind=live');
    assert.strictEqual(waiting.body.count, 1);
    await h.shot(page, 'w1-code-agent-desktop');
    await perm.locator('.btn:has-text("Allow once")').click();
    await page.waitForFunction(() => /Done\./.test(document.querySelector('#ai').innerText), null, { timeout: 15000 });
    assert.match(await perm.textContent(), /Allowed once/);
    const lines = fs.readFileSync(h.LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.ok(lines.some((l) => l.command && l.command.type === 'permission_reply' && l.command.reply === 'once'), 'the agent on vps got Allow once');
    assert.ok(lines.some((l) => l.argv && l.argv.includes('--headless') && l.cwd), 'teknik code --headless ran on vps');
    // The session is this project's conversation in the sidebar (in Chat).
    await page.click('#mode-chat');
    await page.waitForSelector('#ps-convs .ps-conv');
    // A follow-up goes to the same session.
    await page.fill('#ai .ai-input', 'and another');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => /Working on: and another/.test(document.querySelector('#ai').innerText), null, { timeout: 15000 });
    assert.strictEqual((await h.api('GET', '/api/computers/vps/sessions')).body.data.length, 1, 'one session, not two');
    const s = (await h.api('GET', '/api/computers/vps/sessions')).body.data[0];
    assert.strictEqual(s.root, 'workspace'); assert.strictEqual(s.path, 'site');

    // Phone size: the same page in one pane.
    const phone = await h.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    await h.login(phone);
    await phone.goto(h.base + '/code/?computer=vps&root=workspace&path=site');
    await phone.waitForSelector('#btn-side', { state: 'visible' });
    assert.ok(await phone.locator('#psidebar').evaluate((n) => n.getBoundingClientRect().right <= 0), 'the sidebar is a drawer');
    await h.shot(phone, 'w1-code-phone');
    await phone.click('#btn-side');
    await phone.waitForFunction(() => document.querySelector('#psidebar').getBoundingClientRect().left >= 0);
    await phone.waitForSelector('.tree-row[data-path="/workspace/site/README.md"]');
    await h.shot(phone, 'w1-code-phone-drawer');
    await phone.click('.tree-row[data-path="/workspace/site/README.md"]');
    await phone.waitForFunction(() => !document.body.classList.contains('side-open'));
    const wide = await phone.evaluate(() => document.documentElement.scrollWidth);
    assert.ok(wide <= 390, `nothing overflows sideways (${wide})`);
    assert.deepStrictEqual(h.errors, []);
  } catch (e) {
    for (const p of h.browser.contexts().flatMap((c) => c.pages())) { await h.shot(p, `fail-${Date.now()}`).catch(() => {}); console.log((await p.evaluate(() => document.body.innerText).catch(() => '')).slice(0, 3000)); }
    throw e;
  } finally {
    await h.close();
  }
});
