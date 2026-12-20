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

// Teknik Code (desktop editor): added to the same release by .github/workflows/editor.yml.
const EDITOR_PLATFORMS = [
  { os: 'windows', label: 'Windows', detail: '64-bit installer', file: 'TeknikCode-windows-x64-setup.exe', alt: { file: 'TeknikCode-windows-x64.msi', label: '.msi' } },
  { os: 'mac', label: 'macOS', detail: 'Universal (Apple Silicon and Intel)', file: 'TeknikCode-macos-universal.dmg' },
  { os: 'linux', label: 'Linux', detail: 'AppImage for any distro', file: 'TeknikCode-linux-x86_64.AppImage', alt: { file: 'TeknikCode-linux-amd64.deb', label: '.deb' } },
];

// Teknik Core desktop app (runs your AI on this computer): added to the same release by .github/workflows/core-app.yml.
const CORE_PLATFORMS = [
  { os: 'windows', label: 'Windows', detail: '64-bit installer', file: 'TeknikCore-windows-x64-setup.exe', alt: { file: 'TeknikCore-windows-x64.msi', label: '.msi' } },
  { os: 'mac', label: 'macOS', detail: 'Universal (Apple Silicon and Intel)', file: 'TeknikCore-macos-universal.dmg' },
  { os: 'linux', label: 'Linux', detail: 'AppImage for any distro', file: 'TeknikCore-linux-x86_64.AppImage', alt: { file: 'TeknikCore-linux-amd64.deb', label: '.deb' } },
];

// Every file name /dl/<name> will redirect for (anything else is 404, so /dl cannot be used as an open redirect).
const KNOWN_FILES = new Set([
  ...PLATFORMS.flatMap((p) => [p.file, p.alt && p.alt.file]), ...EDITOR_PLATFORMS.flatMap((p) => [p.file, p.alt && p.alt.file]), ...CORE_PLATFORMS.flatMap((p) => [p.file, p.alt && p.alt.file]), 'TeknikCore-SHA256SUMS', 'latest-core.json', 'latest-code.json',
  'SHA256SUMS', 'TeknikCode-SHA256SUMS', 'teknik-chrome.zip', 'teknik-firefox.zip', 'latest.json',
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

module.exports = { latest, PLATFORMS, EDITOR_PLATFORMS, CORE_PLATFORMS, KNOWN_FILES, latestUrl, fmtSize, REPO, _reset: () => { cache = { at: 0, value: null }; } };
