'use strict';
// teknik.sh/download: release data from a mocked GitHub API, caching, fallbacks, and OS detection in site.js.
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');

const MB = 1024 * 1024;
const RELEASE = {
  tag_name: 'v0.3.0', name: 'Teknik v0.3.0', published_at: '2026-12-19T10:00:00Z', html_url: 'https://github.com/teknikii/teknik-ai/releases/tag/v0.3.0',
  assets: [
    ['Teknik-windows-x64-setup.exe', 3 * MB], ['Teknik-windows-x64.msi', 4 * MB], ['Teknik-macos-universal.dmg', 3.4 * MB],
    ['Teknik-linux-x86_64.AppImage', 79 * MB], ['Teknik-linux-amd64.deb', 5 * MB], ['Teknik-android-arm64.apk', 18 * MB], ['Teknik-ios-unsigned.ipa', 2.6 * MB],
    ['teknik-chrome.zip', 64 * 1024], ['SHA256SUMS', 600],
  ].map(([name, size]) => ({ name, size: Math.round(size), browser_download_url: `https://example.invalid/${name}` })),
};

let mode = 'none'; let hits = 0;
const gh = http.createServer((req, res) => {
  hits++;
  if (req.url === '/repos/teknikii/teknik-ai/releases?per_page=10') {
    // list of all releases, used only when there is no full release yet
    const list = mode === 'preview' ? [{ draft: false, prerelease: true, tag_name: 'android-preview-1', name: 'Teknik for Android, preview 1', published_at: '2026-12-18T22:45:00Z',
      html_url: 'https://github.com/teknikii/teknik-ai/releases/tag/android-preview-1',
      assets: [{ name: 'Teknik-android-arm64.apk', size: 6830669, browser_download_url: 'https://github.com/teknikii/teknik-ai/releases/download/android-preview-1/Teknik-android-arm64.apk' }] }] : [];
    res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify(list));
  }
  assert.equal(req.url, '/repos/teknikii/teknik-ai/releases/latest');
  if (mode === 'none' || mode === 'preview') { res.writeHead(404, { 'content-type': 'application/json' }); return res.end('{"message":"Not Found"}'); }
  if (mode === 'ratelimit') { res.writeHead(403, { 'content-type': 'application/json' }); return res.end('{"message":"API rate limit exceeded"}'); }
  res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(RELEASE));
});

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-dl-'));
fs.writeFileSync(path.join(tmp, 'repos.json'), '[]');
process.env.SITE_REPOS_FILE = path.join(tmp, 'repos.json');
process.env.SITE_REPOS_DIR = path.join(tmp, 'repos');
process.env.SITE_GH_TTL_MS = '300';

let site; let port;
function get(p) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: p }, (res) => {
      let b = ''; res.on('data', (c) => { b += c; }); res.on('end', () => resolve({ status: res.statusCode, text: b, location: res.headers.location }));
    }).on('error', reject);
  });
}

test.before(async () => {
  await new Promise((r) => gh.listen(0, '127.0.0.1', r));
  process.env.SITE_GH_API = `http://127.0.0.1:${gh.address().port}`;
  const { createServer } = require('../site/server');
  site = createServer();
  await new Promise((r) => site.listen(0, '127.0.0.1', r));
  port = site.address().port;
});
test.after(() => { site.close(); gh.close(); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const releases = () => require('../site/src/releases');

test('no release yet: builds coming soon, no GitHub links, web app still offered', async () => {
  mode = 'none'; releases()._reset();
  const r = await get('/download');
  assert.equal(r.status, 200);
  assert.match(r.text, /Builds coming soon/);
  const main = r.text.split('<main')[1].split('</main>')[0];
  assert.doesNotMatch(main, /github\.com/, 'GitHub is the backend only (the footer keeps one small link)');
  assert.ok(!/data-os="windows" href="\/dl\//.test(r.text), 'no download buttons without a release');
  assert.match(r.text, /Add to Home Screen/);
  assert.match(r.text, /href="\/install\/teknik-chrome\.zip"/, 'chrome zip falls back to the core copy');
  assert.match(r.text, /teknik\.sh\/install\/self-host\.sh/);
  assert.ok(!r.text.includes('—'), 'no em dashes');
});

test('no full release but a preview exists: its files are offered through /dl', async () => {
  mode = 'preview'; releases()._reset();
  const r = await get('/download');
  assert.match(r.text, /Preview: <a href="[^"]*">Teknik for Android, preview 1/);
  assert.match(r.text, /data-os="android" href="\/dl\/Teknik-android-arm64\.apk"/);
  assert.ok(!/data-os="windows" href="\/dl\//.test(r.text), 'platforms without a file stay coming soon');
  assert.ok(!/Checksums/.test(r.text), 'no checksums link without SHA256SUMS');
  const d = await get('/dl/Teknik-android-arm64.apk');
  assert.equal(d.status, 302);
  assert.equal(d.location, 'https://github.com/teknikii/teknik-ai/releases/download/android-preview-1/Teknik-android-arm64.apk', 'a preview file redirects to that release');
});

test('latest release: on-site /dl links, sizes, version, checksums', async () => {
  mode = 'ok'; releases()._reset();
  const r = await get('/download');
  for (const f of ['Teknik-windows-x64-setup.exe', 'Teknik-windows-x64.msi', 'Teknik-macos-universal.dmg', 'Teknik-linux-x86_64.AppImage', 'Teknik-linux-amd64.deb', 'Teknik-android-arm64.apk', 'teknik-chrome.zip', 'SHA256SUMS']) {
    assert.ok(r.text.includes(`href="/dl/${f}"`), `links ${f}`);
  }
  assert.doesNotMatch(r.text, /href="https:\/\/github\.com[^"]*releases\/(latest\/)?download/, 'no direct GitHub download links');
  assert.match(r.text, /Latest: <a href="https:\/\/github\.com\/teknikii\/teknik-ai\/releases\/tag\/v0\.3\.0">v0\.3\.0<\/a>, 2026-12-19/);
  assert.match(r.text, />79 MB</); assert.match(r.text, />18 MB</); assert.match(r.text, />3\.4 MB</);
  for (const o of ['windows', 'mac', 'linux', 'android', 'ios']) assert.match(r.text, new RegExp(`class="btn primary big dl-primary" data-os="${o}"`));
  assert.match(r.text, /SmartScreen/); assert.match(r.text, /right-click the app and choose Open/); assert.match(r.text, /chmod \+x/);
  // WP-M1: iPhone and iPad get their own card: the web app first, sideloading the unsigned app second, the 7 days said.
  const card = r.text.split('<div class="dl-card" data-os="ios" id="iphone">')[1].split('</p>\n</div>')[0];
  assert.match(card, /<a class="btn primary" href="#web-app">Install the web app<\/a><a class="btn" href="\/dl\/Teknik-ios-unsigned\.ipa">Sideload the app<\/a>/);
  assert.match(card, />2\.6 MB</); assert.match(card, /every 7 days/); assert.match(card, /href="#ios-sideload"/);
  assert.match(r.text, /class="btn primary big dl-primary" data-os="ios" href="#iphone"/);
  const howto = r.text.split('id="ios-sideload"')[1].split('</section>')[0];
  assert.match(howto, /for example AltStore, SideStore or Sideloadly/, 'tools named as examples only');
  assert.match(howto, /Any tool that signs an \.ipa with your Apple ID works/);
  assert.match(howto, /signature lasts 7 days/); assert.match(howto, /No paid developer account is needed/);
  assert.doesNotMatch(howto, /href="https?:\/\/(altstore|sidestore|sideloadly)/i, 'no link that would make a tool the default');
  const d = await get('/dl/Teknik-ios-unsigned.ipa');
  assert.equal(d.location, 'https://example.invalid/Teknik-ios-unsigned.ipa');
});

test('/dl redirects only known file names to the release asset', async () => {
  mode = 'ok'; releases()._reset();
  const ok = await get('/dl/Teknik-macos-universal.dmg');
  assert.equal(ok.status, 302);
  assert.equal(ok.location, 'https://example.invalid/Teknik-macos-universal.dmg', 'the asset URL GitHub reports');
  const notInRelease = await get('/dl/TeknikCode-macos-universal.dmg');
  assert.equal(notInRelease.status, 302);
  assert.equal(notInRelease.location, 'https://github.com/teknikii/teknik-ai/releases/latest/download/TeknikCode-macos-universal.dmg', 'known name, not in this release: stable latest link');
  for (const bad of ['/dl/evil.exe', '/dl/..%2F..%2Fetc%2Fpasswd', '/dl/https:%2F%2Fevil.example', '/dl/', '/dl/Teknik-windows-x64-setup.exe/x', '/dl/%00']) {
    const r = await get(bad);
    assert.ok(r.status === 404 || (r.status === 302 && r.location === '/download') || r.status === 301, `${bad} -> ${r.status} ${r.location || ''}`);
    assert.ok(!r.location || !/evil|passwd/.test(r.location), `${bad} must not redirect anywhere else`);
  }
});

test('GitHub answers are cached, and a rate limit keeps the last good release', async () => {
  mode = 'ok'; releases()._reset(); hits = 0;
  await get('/download'); await get('/download'); await get('/download');
  assert.equal(hits, 1, 'one API call inside the cache window');
  mode = 'ratelimit'; await sleep(350);
  const r = await get('/download');
  assert.equal(hits, 2);
  assert.match(r.text, /v0\.3\.0/, 'still shows the release after a 403');
  assert.ok(!/Builds coming soon/.test(r.text));
});

test('one app per OS: Code and Teknik Core are inside Teknik, old app names only as a note', async () => {
  mode = 'ok'; releases()._reset();
  RELEASE.assets.push(...['core-pack.json', 'core-pack.json.sig', 'TeknikCorePack-linux-x86_64.tar.gz', 'teknik-firefox.zip', 'TeknikCode-windows-x64-setup.exe', 'TeknikCore-linux-x86_64.AppImage']
    .map((name) => ({ name, size: 1000, browser_download_url: `https://example.invalid/${name}` })));
  try {
    const r = await get('/download');
    const main = r.text.split('<main')[1].split('</main>')[0];
    assert.match(main, /includes Code \(the editor\) and, if you choose, Teknik Core on this computer/);
    assert.equal((main.match(/class="dl-card" data-os=/g) || []).length, 5, 'one set of cards: Windows, macOS, Linux, Android, iPhone and iPad');
    assert.doesNotMatch(main, /TeknikCode-|TeknikCore-|TeknikCorePack-|core-pack\.json/, 'no old apps or pack files as downloads');
    assert.match(main, /Already using the Teknik Code or Teknik Core app\? Their last update offers to move you to Teknik/);
    // The terminal: the one installer for Linux, macOS and Windows, then teknik and teknik code.
    const cli = main.split('id="cli"')[1].split('id="web-app"')[0];
    assert.match(cli, /curl -fsSL https:\/\/teknik\.sh\/install\/teknik\.sh \| bash/);
    assert.match(cli, /irm https:\/\/teknik\.sh\/install\/teknik\.ps1/);
    assert.match(cli, /teknik code/);
    // Chrome and Firefox, server, phone.
    assert.ok(main.includes('href="/dl/teknik-chrome.zip"') && main.includes('href="/dl/teknik-firefox.zip"'));
    assert.match(main, /about:debugging/);
    assert.match(main, /teknik\.sh\/install\/self-host\.sh/);
    assert.match(main, /data-os="android"/);
    // Copy rules: no hosted Core or Cloud as a default, no em dashes, no emojis.
    assert.doesNotMatch(main, /ai\.teknik\.sh|cloud\.teknik\.sh/);
    assert.ok(!main.includes('\u2014'), 'no em dashes');
    assert.doesNotMatch(main, /\p{Extended_Pictographic}/u, 'no emojis');
    // Every /download#anchor the site links to lands on this page.
    const ids = new Set([...r.text.matchAll(/ id="([\w-]+)"/g)].map((m) => m[1]));
    for (const id of ['apps', 'iphone', 'ios-sideload', 'teknik-code', 'teknik-core', 'cli', 'web-app', 'chrome', 'firefox', 'self-host']) assert.ok(ids.has(id), `#${id}`);
    const srcs = ['site/src/pages.js', 'site/src/extra.js', 'site/src/layout.js', 'site/public/site.js'].map((f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8')).join('\n');
    const linked = [...srcs.matchAll(/\/download#([\w-]+)/g)].map((m) => m[1]);
    assert.ok(linked.length >= 5);
    for (const a of linked) assert.ok(ids.has(a), `/download#${a} has a target`);
    for (const a of [...main.matchAll(/href="#([\w-]+)"/g)].map((m) => m[1])) assert.ok(ids.has(a), `#${a} has a target`);
  } finally {
    RELEASE.assets.splice(8);
  }
});

test('/dl knows the Core pack and keeps the old app names for two releases', async () => {
  mode = 'ok'; releases()._reset();
  for (const f of ['core-pack.json', 'core-pack.json.sig', 'TeknikCorePack-darwin-aarch64.tar.gz', 'TeknikCore-linux-amd64.deb', 'latest-core.json', 'latest-code.json', 'TeknikCode-SHA256SUMS']) {
    const r = await get(`/dl/${f}`);
    assert.equal(r.status, 302, f);
    assert.equal(r.location, `https://github.com/teknikii/teknik-ai/releases/latest/download/${f}`, f);
  }
  assert.equal((await get('/dl/TeknikCorePack-plan9-mips.tar.gz')).status, 404);
});

test('site.js reveals the right button and puts the visitor platform and browser first', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'site', 'public', 'site.js'), 'utf8');
  const CHROME = 'Chrome/130.0.0.0 Safari/537.36';
  const cases = [
    // [user agent, platform, touch points, os, browser]
    [`Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ${CHROME}`, 'Win32', 0, 'windows', 'chrome'],
    [`Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ${CHROME} Edg/130.0`, 'Win32', 0, 'windows', 'chrome'],
    ['Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0', 'Win32', 0, 'windows', 'firefox'],
    ['Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15', 'MacIntel', 0, 'mac', 'safari'],
    ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15', 'MacIntel', 5, 'ios', 'safari'],
    ['Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/130.0 Mobile/15E148 Safari/604.1', 'iPhone', 5, 'ios', 'safari'],
    [`Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) ${CHROME} Mobile`, 'Linux armv81', 5, 'android', ''],
    ['Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0', 'Linux x86_64', 0, 'linux', 'firefox'],
    [`Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) ${CHROME}`, 'Linux x86_64', 0, 'linux', 'chrome'],
  ];
  const makeRow = (attr, keys) => {
    const row = { children: [], get firstElementChild() { return this.children[0] || null; },
      insertBefore(el, ref) { this.children.splice(this.children.indexOf(el), 1); this.children.splice(this.children.indexOf(ref), 0, el); } };
    for (const k of keys) row.children.push({ [attr]: k, parentNode: row, classList: { added: [], add(c) { this.added.push(c); } } });
    return row;
  };
  for (const [ua, platform, touch, wantOs, wantBrowser] of cases) {
    const btns = ['windows', 'mac', 'linux', 'android', 'ios'].map((o) => ({ dataset: { os: o }, hidden: true }));
    const osRow = makeRow('os', ['windows', 'mac', 'linux', 'android', 'ios']);
    const extRow = makeRow('browser', ['chrome', 'firefox', 'safari']);
    const document = {
      querySelector: (sel) => {
        const m = sel.match(/^\.dl-card\[data-(os|browser)="(\w*)"\]$/);
        if (!m) return null;
        return (m[1] === 'os' ? osRow : extRow).children.find((c) => c[m[1]] === m[2]) || null;
      },
      querySelectorAll: (sel) => (sel === '.dl-primary' ? btns : []),
      getElementById: () => null, addEventListener: () => {},
    };
    vm.runInNewContext(src, { document, navigator: { userAgent: ua, platform, maxTouchPoints: touch }, window: {}, location: { pathname: '/download' }, console });
    assert.deepEqual(btns.filter((b) => !b.hidden).map((b) => b.dataset.os), [wantOs], ua);
    const marked = (row, attr) => row.children.filter((c) => c.classList.added.includes('mine')).map((c) => c[attr]);
    // WP-M1: the iPhone and iPad card is highlighted and moved first on iOS, the APK's card on Android.
    assert.deepEqual(marked(osRow, 'os'), [wantOs], `${ua}: os card`);
    assert.equal(osRow.children[0].os, wantOs, `${ua}: os card first`);
    assert.deepEqual(marked(extRow, 'browser'), wantBrowser ? [wantBrowser] : [], `${ua}: extension card`);
    assert.equal(extRow.children[0].browser, wantBrowser || 'chrome', `${ua}: extension order`);
  }
});

test('without JavaScript every extension is listed, nothing hidden, anchors kept', async () => {
  mode = 'ok'; releases()._reset();
  const r = await get('/download');
  const ext = r.text.split('class="dl-grid dl-ext"')[1].split('id="self-host"')[0];
  for (const [id, b] of [['chrome', 'chrome'], ['firefox', 'firefox'], ['safari', 'safari']]) assert.match(ext, new RegExp(`class="dl-card" id="${id}" data-browser="${b}"`));
  assert.doesNotMatch(ext, /\shidden[\s>]/, 'no hidden extension cards');
  assert.match(ext, /about:debugging/); assert.match(ext, /Load Temporary Add-on/); assert.match(ext, /No Safari version/);
  // Sign-in matches the extension: the two choices, a code approved in Teknik, key paste as fallback.
  assert.match(r.text, /choose Just chat \(your own AI key\) or Connect to a Teknik Core\. With a Core, the extension shows a code that you approve in Teknik under Settings, API keys/);
  const docs = await get('/docs');
  assert.doesNotMatch(docs.text, /enter your Core address and an API key/);
  assert.match(docs.text, /shows a code that you approve in Teknik/);
});
