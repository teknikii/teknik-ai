'use strict';
// teknik.sh pages built from the mirrored repo (changelog, roadmap, plugins), the local-AI help page,
// nav + sitemap, and the Teknik Code (editor) section on /download. Uses a temporary bare repo and a mocked GitHub API.
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-pages-'));
const work = path.join(tmp, 'work');
const bare = path.join(tmp, 'repos', 'teknik-ai.git');
const env = { ...process.env, GIT_AUTHOR_NAME: 'Dev', GIT_AUTHOR_EMAIL: 'd@x', GIT_COMMITTER_NAME: 'Dev', GIT_COMMITTER_EMAIL: 'd@x' };
let clock = 1766000000;
const g = (args, cwd = work) => { clock += 3600; return execFileSync('git', args, { cwd, env: { ...env, GIT_AUTHOR_DATE: `${clock} +0000`, GIT_COMMITTER_DATE: `${clock} +0000` } }).toString(); };
const write = (rel, text) => { fs.mkdirSync(path.dirname(path.join(work, rel)), { recursive: true }); fs.writeFileSync(path.join(work, rel), text); };

const PLAN = `# Plan
## 4. Gaps
### Phase 99: Not a roadmap phase
## 5. Roadmap
### Phase 0: Bring up the owner's home PC (owner + Claude)
- **Done when:** private
### Phase 1: One shared provider layer (fixes G6) [DONE 2026-12-18]
- **Done when:** one provider implementation, all tests pass.
### Phase 6: Teknik Code, desktop editor (from scratch, MIT) [M1+M2 DONE 2026-12-18 in editor/]
- **Done when:** the editor opens a repo, edits with AI.
### Phase 8: Security and operations (G10)
- **Done when:** a written threat model.
### Phase 11: Teknik Crew + Duet (approved 2026-12-18, in progress)
- **Done when:** a crew member sends a morning brief <b>now</b>.
### Phase 9: Teknik Cloud (later, owner's call)
- **Done when:** owner decides.
## 6. How to resume
### Phase 50: not in section 5
`;
const PLUGIN = { schema: 1, id: 'weather', name: 'Weather', version: '1.2.0', description: 'Forecasts <script>alert(1)</script>', prompts: [{ name: 'w', title: 'Weather now' }], tools: [{ name: 'forecast', read_only: true, request: { method: 'GET', url: 'https://example.com' } }] };

function buildRepo() {
  fs.mkdirSync(work, { recursive: true });
  g(['init', '-q', '-b', 'main']);
  write('README.md', '# teknik\n'); g(['add', '.']); g(['commit', '-qm', 'Initial commit']);
  write('a.txt', '1\n'); g(['add', '.']); g(['commit', '-qm', 'Add a']);
  g(['tag', '-a', 'v0.1.0', '-m', 'first']);
  write('docs/PLAN.md', PLAN); g(['add', '.']); g(['commit', '-qm', 'docs: master plan']);
  write('plugins/examples/weather/teknik-plugin.json', JSON.stringify(PLUGIN));
  write('plugins/examples/broken/teknik-plugin.json', '{not json');
  write('plugins/examples/README.md', 'examples');
  g(['add', '.']); g(['commit', '-qm', 'Plugins: weather <example>']);
  g(['tag', 'v0.2.0']);
  g(['tag', 'android-preview-1']);
  write('b.txt', '2\n'); g(['add', '.']); g(['commit', '-qm', 'Unreleased change']);
  fs.mkdirSync(path.dirname(bare), { recursive: true });
  g(['clone', '-q', '--mirror', work, bare], tmp);
}

const MB = 1024 * 1024;
const RELEASE = {
  tag_name: 'v0.4.0', name: 'Teknik v0.4.0', published_at: '2026-12-20T10:00:00Z', html_url: 'https://github.com/teknikii/teknik-ai/releases/tag/v0.4.0',
  assets: [['Teknik-windows-x64-setup.exe', 3 * MB], ['TeknikCode-windows-x64-setup.exe', 4 * MB], ['TeknikCode-windows-x64.msi', 5 * MB],
    ['TeknikCode-macos-universal.dmg', 6 * MB], ['TeknikCode-linux-x86_64.AppImage', 80 * MB]]
    .map(([name, size]) => ({ name, size, browser_download_url: `https://example.invalid/${name}` })),
};
const gh = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(RELEASE)); });

let site; let port;
function get(p) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: p }, (res) => {
      let b = ''; res.on('data', (c) => { b += c; }); res.on('end', () => resolve({ status: res.statusCode, text: b, headers: res.headers }));
    }).on('error', reject);
  });
}

test.before(async () => {
  buildRepo();
  fs.writeFileSync(path.join(tmp, 'repos.json'), JSON.stringify([{ name: 'teknik-ai', github: 'teknikii/teknik-ai', description: 'Teknik' }]));
  process.env.SITE_REPOS_FILE = path.join(tmp, 'repos.json');
  process.env.SITE_REPOS_DIR = path.join(tmp, 'repos');
  await new Promise((r) => gh.listen(0, '127.0.0.1', r));
  process.env.SITE_GH_API = `http://127.0.0.1:${gh.address().port}`;
  const { createServer } = require('../site/server');
  site = createServer();
  await new Promise((r) => site.listen(0, '127.0.0.1', r));
  port = site.address().port;
});
test.after(() => { site.close(); gh.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

test('changelog groups commits by version tag, newest first, with an Unreleased group', async () => {
  const r = await get('/changelog');
  assert.equal(r.status, 200);
  const heads = [...r.text.matchAll(/<h2 id="([^"]+)">/g)].map((m) => m[1]);
  assert.deepEqual(heads, ['unreleased', 'v0.2.0', 'v0.1.0'], 'pre-release tags like android-preview-1 are not releases');
  const sec = (id) => r.text.split(`<h2 id="${id}">`)[1].split('<h2 ')[0];
  assert.match(sec('unreleased'), /Unreleased change/);
  assert.match(sec('v0.2.0'), /Plugins: weather &lt;example&gt;/, 'subjects are escaped');
  assert.match(sec('v0.2.0'), /docs: master plan/); assert.doesNotMatch(sec('v0.2.0'), /Add a/);
  assert.match(sec('v0.1.0'), /Add a/); assert.match(sec('v0.1.0'), /Initial commit/);
  assert.match(sec('v0.2.0'), /class="cl-item minor"/, 'docs commits are quieter');
  assert.match(sec('v0.2.0'), /href="\/code\/all\/commit\/[0-9a-f]{40}"/, 'commits span projects, so they open in All code');
  assert.match(sec('v0.1.0'), /href="\/code\/all\/tree\/v0\.1\.0">Browse this version/);
  assert.doesNotMatch(r.text.split('<main')[1].split('</main>')[0], /github\.com/, 'no GitHub links in the page body');
});

test('roadmap comes from PLAN.md section 5 only, with statuses; owner-only phases are left out', async () => {
  const r = await get('/roadmap');
  assert.equal(r.status, 200);
  const items = [...r.text.matchAll(/<li class="rm-item (\w+)">[\s\S]*?<strong>([^<]+)<\/strong>/g)].map((m) => [m[2], m[1]]);
  assert.deepEqual(items, [
    ['One shared provider layer', 'done'], ['Teknik Code, desktop editor', 'progress'], ['Security and operations', 'planned'],
    ['Teknik Cloud', 'later'], ['Teknik Crew + Duet', 'progress'],
  ]);
  assert.doesNotMatch(r.text, /home PC|Phase 99|Phase 50|private/);
  assert.match(r.text, /a crew member sends a morning brief &lt;b&gt;now&lt;\/b&gt;\./, 'done-when text is escaped');
  assert.match(r.text, /1 done, 2 in progress, 2 still to come/);
});

test('plugins page lists valid manifests from the repo, escaped, with install URLs', async () => {
  const r = await get('/plugins');
  assert.equal(r.status, 200);
  assert.match(r.text, /<strong>Weather<\/strong><span class="pl-ver">v1\.2\.0<\/span><span class="pl-kind">No server needed<\/span>/);
  assert.match(r.text, /Forecasts &lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.doesNotMatch(r.text, /<script>alert/);
  assert.match(r.text, /<code>forecast<\/code> \(read-only\)/);
  assert.match(r.text, /Weather now/);
  assert.match(r.text, /https:\/\/teknik\.sh\/code\/plugins\/raw\/main\/examples\/weather\/teknik-plugin\.json/, 'install URL lives in the Plugins project');
  assert.equal((r.text.match(/class="pl-card"/g) || []).length, 1, 'the broken manifest is skipped');
  assert.match(r.text, /plugins\/community\/&lt;your-plugin-id&gt;/);
  // the install URL really serves the manifest
  const raw = await get('/code/plugins/raw/main/examples/weather/teknik-plugin.json');
  assert.equal(JSON.parse(raw.text).id, 'weather');
});

test('local AI help covers the Chrome prompt and each local server', async () => {
  const r = await get('/help/local-ai');
  assert.equal(r.status, 200);
  for (const s of ['local network', 'OLLAMA_ORIGINS', 'chrome-extension://*', '--cors-origins', 'security.cors.allowedOrigins', 'Enable CORS', 'lms server start --cors', 'http://localhost:11434/v1', 'http://localhost:1234/v1']) assert.ok(r.text.includes(s), s);
  assert.ok(!r.text.includes('—'), 'no em dashes');
});

test('download page before the merged release: the old Teknik Code app stays one short line away', async () => {
  const r = await get('/download');
  const sec = r.text.split('id="teknik-code"')[1].split('id="cli"')[0];
  assert.match(sec, /still has them as separate apps: Teknik Code \(<a href="\/dl\/TeknikCode-windows-x64-setup\.exe">Windows<\/a>/);
  assert.match(sec, /href="\/dl\/TeknikCode-macos-universal\.dmg"/);
  assert.match(sec, /href="\/dl\/TeknikCode-linux-x86_64\.AppImage"/);
  assert.doesNotMatch(sec, /class="dl-card"/, 'no second set of download cards');
});

test('download page with the Core pack in the release shows one app only', async () => {
  const pages = require('../site/src/pages');
  const assets = {};
  for (const f of ['Teknik-windows-x64-setup.exe', 'core-pack.json', 'TeknikCode-windows-x64-setup.exe', 'TeknikCore-macos-universal.dmg']) assets[f] = { size: 1, url: 'u' };
  const html = pages.download({ tag: 'v0.8.0', published: '2026-12-21T00:00:00Z', url: 'https://x', assets });
  assert.doesNotMatch(html, /TeknikCode-|TeknikCore-/, 'farewell builds are not offered as downloads');
  assert.match(html, /Run Teknik Core on this computer/);
  assert.equal((html.match(/class="dl-card" data-os=/g) || []).length, 5, 'one card per platform: Windows, macOS, Linux, Android, iPhone and iPad');
  assert.match(html, /<span class="btn disabled">Sideload build coming soon<\/span>/, 'no sideload link while the release has no IPA');
});

test('nav, footer and sitemap include the new pages; all new pages have no em dashes', async () => {
  const home = await get('/');
  assert.match(home.text, /<nav class="nav"[^>]*>[\s\S]*href="\/plugins"/);
  for (const href of ['/roadmap', '/changelog', '/help/local-ai']) assert.ok(home.text.includes(`href="${href}"`), href);
  const sm = await get('/sitemap.xml');
  for (const u of ['/plugins', '/roadmap', '/changelog', '/help/local-ai']) assert.ok(sm.text.includes(`https://teknik.sh${u}</loc>`), u);
  for (const p of ['/plugins', '/roadmap', '/changelog', '/help/local-ai', '/download']) {
    const r = await get(p);
    assert.ok(!r.text.includes('—'), `${p} em dash`);
    assert.match(r.headers['content-security-policy'], /script-src 'self'/);
  }
});
