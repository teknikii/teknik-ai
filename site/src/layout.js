'use strict';
// HTML shell shared by every page. All dynamic text goes through esc().

const SITE = 'https://teknik.sh';
// Asset version = fingerprint of the files, so browsers fetch new CSS/JS after every change.
const VERSION = require('crypto').createHash('sha1')
  .update(['site.css', 'site.js'].map((f) => require('fs').readFileSync(require('path').join(__dirname, '..', 'public', f))).join(''))
  .digest('hex').slice(0, 10);

function esc(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

const NAV = [
  ['/tools', 'Tools'],
  ['/docs', 'Docs'],
  ['/code', 'Code'],
  ['/plugins', 'Plugins'],
  ['/cloud', 'Cloud'],
  ['https://chat.teknik.sh/', 'Open Teknik'],
  ['/download', 'Download'],
];

const ICONS = {
  link: '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" d="M6.5 9.5l3-3M7 4.5l1.2-1.2a2.6 2.6 0 013.7 3.7L10.7 8.2M9 11.5l-1.2 1.2a2.6 2.6 0 01-3.7-3.7L5.3 7.8"/></svg>',
  github: '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path fill="currentColor" d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z"/></svg>',
  folder: '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path fill="currentColor" d="M1.75 1A1.75 1.75 0 000 2.75v10.5C0 14.22.78 15 1.75 15h12.5A1.75 1.75 0 0016 13.25v-8.5A1.75 1.75 0 0014.25 3H7.5a.25.25 0 01-.2-.1l-.9-1.2C6.07 1.26 5.55 1 5 1H1.75z"/></svg>',
  file: '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path fill="currentColor" d="M2 1.75C2 .78 2.78 0 3.75 0h6.59c.46 0 .9.18 1.23.51l2.92 2.92c.33.33.51.77.51 1.23v9.59A1.75 1.75 0 0113.25 16h-9.5A1.75 1.75 0 012 14.25V1.75zm1.75-.25a.25.25 0 00-.25.25v12.5c0 .14.11.25.25.25h9.5a.25.25 0 00.25-.25V6h-2.75A1.75 1.75 0 019 4.25V1.5H3.75zm6.75.06V4.25c0 .14.11.25.25.25h2.69L10.5 1.56z"/></svg>',
  commit: '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path fill="currentColor" d="M11.93 8.5a4.002 4.002 0 01-7.86 0H.75a.75.75 0 010-1.5h3.32a4.002 4.002 0 017.86 0h3.32a.75.75 0 010 1.5h-3.32zM8 10.5a2.5 2.5 0 100-5 2.5 2.5 0 000 5z"/></svg>',
  branch: '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path fill="currentColor" d="M9.5 3.25a2.25 2.25 0 113 2.12V6A2.5 2.5 0 0110 8.5H6a1 1 0 00-1 1v1.13a2.25 2.25 0 11-1.5 0V5.37a2.25 2.25 0 111.5 0v1.66A2.5 2.5 0 016 7h4a1 1 0 001-1v-.63A2.25 2.25 0 019.5 3.25zm-6 0a.75.75 0 101.5 0 .75.75 0 00-1.5 0zm8.25-.75a.75.75 0 100 1.5.75.75 0 000-1.5zM4.25 12a.75.75 0 100 1.5.75.75 0 000-1.5z"/></svg>',
  download: '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path fill="currentColor" d="M2.75 14A1.75 1.75 0 011 12.25v-2.5a.75.75 0 011.5 0v2.5c0 .14.11.25.25.25h10.5a.25.25 0 00.25-.25v-2.5a.75.75 0 011.5 0v2.5A1.75 1.75 0 0113.25 14H2.75zM7.25 7.69V1.75a.75.75 0 011.5 0v5.94l1.97-1.97a.75.75 0 111.06 1.06L8.53 10.03a.75.75 0 01-1.06 0L4.22 6.78a.75.75 0 111.06-1.06l1.97 1.97z"/></svg>',
  copy: '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path fill="currentColor" d="M0 6.75C0 5.78.78 5 1.75 5h1.5a.75.75 0 010 1.5h-1.5a.25.25 0 00-.25.25v7.5c0 .14.11.25.25.25h7.5a.25.25 0 00.25-.25v-1.5a.75.75 0 011.5 0v1.5A1.75 1.75 0 019.25 16h-7.5A1.75 1.75 0 010 14.25v-7.5zM5 1.75C5 .78 5.78 0 6.75 0h7.5C15.22 0 16 .78 16 1.75v7.5A1.75 1.75 0 0114.25 11h-7.5A1.75 1.75 0 015 9.25v-7.5zm1.75-.25a.25.25 0 00-.25.25v7.5c0 .14.11.25.25.25h7.5a.25.25 0 00.25-.25v-7.5a.25.25 0 00-.25-.25h-7.5z"/></svg>',
  arrow: '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path fill="currentColor" d="M8.22 2.97a.75.75 0 011.06 0l4.25 4.25a.75.75 0 010 1.06l-4.25 4.25a.75.75 0 01-1.06-1.06l2.97-2.97H3.75a.75.75 0 010-1.5h7.44L8.22 4.03a.75.75 0 010-1.06z"/></svg>',
  menu: '<svg viewBox="0 0 16 16" width="20" height="20" aria-hidden="true"><path fill="currentColor" d="M1 2.75A.75.75 0 011.75 2h12.5a.75.75 0 010 1.5H1.75A.75.75 0 011 2.75zm0 5A.75.75 0 011.75 7h12.5a.75.75 0 010 1.5H1.75A.75.75 0 011 7.75zM1.75 12h12.5a.75.75 0 010 1.5H1.75a.75.75 0 010-1.5z"/></svg>',
};

// Every /static/img/<file> link gets ?v=<content hash>, so a replaced picture gets a new URL
// (browsers and Cloudflare cache images for a day; same-URL replacements would otherwise linger).
const IMG_DIR = require('path').join(__dirname, '..', 'public', 'img');
const imgHash = new Map();
function imgVersion(file) {
  const p = require('path').join(IMG_DIR, file);
  let st; try { st = require('fs').statSync(p); } catch { return null; }
  const hit = imgHash.get(file);
  if (hit && hit.mtime === st.mtimeMs) return hit.v;
  const v = require('crypto').createHash('sha1').update(require('fs').readFileSync(p)).digest('hex').slice(0, 10);
  imgHash.set(file, { mtime: st.mtimeMs, v });
  return v;
}
function fingerprintImages(html) {
  return html.replace(/\/static\/img\/([A-Za-z0-9._-]+)(?![?A-Za-z0-9._-])/g, (m, f) => { const v = imgVersion(f); return v ? `${m}?v=${v}` : m; });
}

function page({ title, description = 'Open-source AI tools you run with your own AI.', path = '/', body, wide = false, active = '', extraHead = '', scripts = [] }) {
  const fullTitle = title ? `${title} - Teknik` : 'Teknik: open-source AI tools, your own AI';
  const nav = NAV.map(([href, label]) => `<a href="${href}"${href === '/download' ? ' class="nav-cta"' : href.startsWith('https://') ? ' class="nav-cta nav-open"' : ''}${active === href ? ' aria-current="page"' : ''}>${label}</a>`).join('');
  return fingerprintImages(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(fullTitle)}</title>
<meta name="description" content="${esc(description)}">
<link rel="canonical" href="${SITE}${esc(path)}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="Teknik">
<meta property="og:title" content="${esc(fullTitle)}">
<meta property="og:description" content="${esc(description)}">
<meta property="og:url" content="${SITE}${esc(path)}">
<meta property="og:image" content="${SITE}/static/img/og.png">
<meta name="twitter:card" content="summary_large_image">
<meta name="theme-color" content="#0d1f1c" media="(prefers-color-scheme: dark)">
<meta name="theme-color" content="#f4f7f6" media="(prefers-color-scheme: light)">
<link rel="icon" href="/static/img/favicon.svg" type="image/svg+xml">
<link rel="icon" href="/static/img/favicon-32.png" sizes="32x32">
<link rel="apple-touch-icon" href="/static/img/apple-touch-icon.png">
<link rel="preload" href="/static/fonts/onest-latin.woff2" as="font" type="font/woff2" crossorigin>
<link rel="stylesheet" href="/static/site.css?v=${VERSION}">
${extraHead}
</head>
<body>
<a class="skip" href="#main">Skip to content</a>
<header class="site-header">
  <div class="wrap header-row">
    <a class="brand" href="/" aria-label="Teknik home"><span class="logo-mark" aria-hidden="true"></span><span>Teknik</span></a>
    <nav class="nav" id="site-nav" aria-label="Main">${nav}</nav>
    <button class="menu-btn" type="button" aria-label="Menu" aria-controls="site-nav" aria-expanded="false">${ICONS.menu}</button>
  </div>
</header>
<main id="main" class="${wide ? 'wrap wide' : 'wrap'}">
${body}
</main>
<footer class="site-footer">
  <div class="wrap footer-row">
    <div class="footer-brand"><span class="logo-mark small" aria-hidden="true"></span><span>Teknik</span></div>
    <p>Open source under the MIT license. Bring your own AI: your API key or your own local model.</p>
    <nav aria-label="Footer"><a href="https://chat.teknik.sh/">Open Teknik</a><a href="/tools">Tools</a><a href="/docs">Docs</a><a href="/code">Code</a><a href="/plugins">Plugins</a><a href="/download">Download</a><a href="/roadmap">Roadmap</a><a href="/changelog">Changelog</a><a href="/help/local-ai">Local AI help</a><a href="/cloud">Cloud</a><a href="/legal/privacy">Privacy</a><a href="/legal/terms">Terms</a><a href="https://github.com/teknikii" rel="noopener">GitHub</a></nav>
  </div>
</footer>
<script src="/static/site.js?v=${VERSION}" defer></script>
${scripts.map((s) => `<script src="${s}?v=${VERSION}" defer></script>`).join('\n')}
</body>
</html>`);
}

function codeBlock(cmd, label) {
  return `<div class="cmd">${label ? `<div class="cmd-label">${esc(label)}</div>` : ''}<pre><code>${esc(cmd)}</code></pre><button class="copy" type="button" data-copy="${esc(cmd)}" aria-label="Copy command">${ICONS.copy}<span>Copy</span></button></div>`;
}

module.exports = { page, esc, ICONS, codeBlock, SITE, VERSION };
