'use strict';
// Latest Teknik release from GitHub, for /download. Unauthenticated API (60 requests/hour per IP),
// cached for 10 minutes; on errors or rate limits the last good answer is kept.
const REPO = process.env.SITE_GH_REPO || 'teknikii/teknik-ai';
const API = (process.env.SITE_GH_API || 'https://api.github.com').replace(/\/$/, '');
const TTL = Number(process.env.SITE_GH_TTL_MS || 10 * 60 * 1000);

// Stable asset names written by the release job in .github/workflows/apps.yml.
const PLATFORMS = [
  { os: 'windows', label: 'Windows', detail: '64-bit installer', file: 'Teknik-windows-x64-setup.exe',
    alt: { file: 'Teknik-windows-x64.msi', label: '.msi' },
    note: 'Not code-signed yet: when SmartScreen says "Windows protected your PC", choose More info, then Run anyway.' },
  { os: 'mac', label: 'macOS', detail: 'Universal (Apple Silicon and Intel)', file: 'Teknik-macos-universal.dmg',
    note: 'Not notarized yet: open the dmg, drag Teknik to Applications, then the first time right-click the app and choose Open.' },
  { os: 'linux', label: 'Linux', detail: 'AppImage for any distro', file: 'Teknik-linux-x86_64.AppImage',
    alt: { file: 'Teknik-linux-amd64.deb', label: '.deb' },
    note: 'Make the AppImage runnable with chmod +x Teknik-linux-x86_64.AppImage, then run it. On Debian or Ubuntu you can install the .deb instead.' },
  { os: 'android', label: 'Android', detail: 'Phones from the last 8 years (arm64)', file: 'Teknik-android-arm64.apk',
    note: 'Open the APK and allow installing apps from that source when Android asks. Updates install over the old version.' },
];

// iPhone and iPad (WP-M1): the web app is the default; the unsigned IPA (the ios job in apps.yml) is for people who
// sideload it with their own Apple ID. Shown as its own card with both options, not as a plain download.
const IOS = { os: 'ios', label: 'iPhone and iPad', file: 'Teknik-ios-unsigned.ipa' };

// Teknik is one app now: the Code view and "Run Teknik Core on this computer" are inside it.
// The Core pack (written by the core-pack job in .github/workflows/apps.yml): Teknik downloads it itself, next to
// latest.json, only when its owner turns on Teknik Core on this computer (docs/contracts.md section 29).
const CORE_PACK_TARGETS = ['linux-x86_64', 'linux-aarch64', 'windows-x86_64', 'windows-aarch64', 'darwin-aarch64', 'darwin-x86_64'];
const CORE_PACK_FILES = [...CORE_PACK_TARGETS.map((t) => `TeknikCorePack-${t}.tar.gz`), 'core-pack.json', 'core-pack.json.sig'];

// The old separate apps: Teknik Code (editor.yml) and Teknik Core for your computer (core-app.yml). Their last
// ("farewell") versions are in the same release as the merged Teknik and move people over to it. Not shown on
// /download any more, but the names stay known so old links keep redirecting. Drop them two releases after the
// merge (docs/plans/one-app.md 4.9).
const RETIRED_APPS = [
  { name: 'Teknik Code', prefix: 'TeknikCode', feed: 'latest-code.json' },
  { name: 'Teknik Core', prefix: 'TeknikCore', feed: 'latest-core.json' },
].map((a) => ({
  ...a,
  platforms: [
    { os: 'windows', label: 'Windows', file: `${a.prefix}-windows-x64-setup.exe`, alt: `${a.prefix}-windows-x64.msi` },
    { os: 'mac', label: 'macOS', file: `${a.prefix}-macos-universal.dmg` },
    { os: 'linux', label: 'Linux', file: `${a.prefix}-linux-x86_64.AppImage`, alt: `${a.prefix}-linux-amd64.deb` },
  ],
}));
const RETIRED_FILES = RETIRED_APPS.flatMap((a) => [...a.platforms.flatMap((p) => [p.file, p.alt]), `${a.prefix}-SHA256SUMS`, a.feed]);

// Every file name /dl/<name> will redirect for (anything else is 404, so /dl cannot be used as an open redirect).
const KNOWN_FILES = new Set([
  ...PLATFORMS.flatMap((p) => [p.file, p.alt && p.alt.file]),
  IOS.file,
  'SHA256SUMS', 'latest.json', 'teknik-chrome.zip', 'teknik-firefox.zip',
  ...CORE_PACK_FILES,
  ...RETIRED_FILES,
].filter(Boolean));

const latestUrl = (file) => `https://github.com/${REPO}/releases/latest/download/${file}`;

let cache = { at: 0, value: null };
let inflight = null;

async function fetchLatest() {
  const r = await fetch(`${API}/repos/${REPO}/releases/latest`, {
    headers: { accept: 'application/vnd.github+json', 'user-agent': 'teknik.sh-site' },
    signal: AbortSignal.timeout(5000),
  });
  let j;
  if (r.status === 404) {
    // No full release yet: fall back to the newest preview (prerelease) that has files.
    const l = await fetch(`${API}/repos/${REPO}/releases?per_page=10`, {
      headers: { accept: 'application/vnd.github+json', 'user-agent': 'teknik.sh-site' },
      signal: AbortSignal.timeout(5000),
    });
    if (!l.ok) throw new Error(`GitHub API ${l.status}`);
    j = (await l.json()).find((x) => !x.draft && (x.assets || []).length);
    if (!j) return { none: true };
  } else {
    if (!r.ok) throw new Error(`GitHub API ${r.status}`);
    j = await r.json();
  }
  const assets = {};
  for (const a of j.assets || []) assets[a.name] = { size: a.size, url: a.browser_download_url };
  return { tag: j.tag_name, name: j.name, published: j.published_at, url: j.html_url, assets, preview: !!j.prerelease };
}

// Returns {tag, published, url, assets} | {none:true} | null (unknown, e.g. offline and nothing cached).
async function latest() {
  if (cache.value && Date.now() - cache.at < TTL) return cache.value;
  if (!inflight) {
    inflight = fetchLatest()
      .then((v) => { cache = { at: Date.now(), value: v }; return v; })
      .catch((e) => { console.error('[site] releases', e.message); cache.at = Date.now() - TTL + 60000; return cache.value; })
      .finally(() => { inflight = null; });
  }
  return inflight;
}

function fmtSize(n) {
  if (!n && n !== 0) return '';
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(n >= 10 * 1024 * 1024 ? 0 : 1)} MB`;
  return `${Math.max(1, Math.round(n / 1024))} KB`;
}

module.exports = { latest, PLATFORMS, IOS, CORE_PACK_TARGETS, CORE_PACK_FILES, RETIRED_APPS, KNOWN_FILES, latestUrl, fmtSize, REPO, _reset: () => { cache = { at: 0, value: null }; } };
