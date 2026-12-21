'use strict';
// A stand-in for the desktop app's bundled origin (tauri://localhost, desktop/dist as copy-app.mjs lays it out):
// the one app (app/), the shared address checks (connect-form.js), the redirects from the old start page and This
// computer addresses, and the internal __native/* addresses, which Rust cancels; here they are recorded and answered
// with 204 so the page stays where it is. /api/* answers 404, as the bundle has no Teknik Core behind it.
const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.json': 'application/json', '.webmanifest': 'application/manifest+json' };
const BESIDE = {
  '/connect-form.js': 'packages/connect/index.js',
  '/connect.html': 'desktop/redirect/connect.html',
  '/redirect.js': 'desktop/redirect/redirect.js',
  '/computer/index.html': 'desktop/redirect/computer.html',
};

// mounts: {'/code/': dir} serves a built folder there (the desktop bundle's Code view, scripts/build-code.mjs).
function serveBundle(seen = [], { mounts = {} } = {}) {
  const APP = path.join(ROOT, 'app');
  return http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    for (const [pre, dir] of Object.entries(mounts)) {
      if (!u.pathname.startsWith(pre)) continue;
      const f = path.join(dir, decodeURIComponent(u.pathname.slice(pre.length)) || 'index.html');
      if (!f.startsWith(dir) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { 'content-type': TYPES[path.extname(f)] || 'application/octet-stream', 'cache-control': 'no-cache' });
      return fs.createReadStream(f).pipe(res);
    }
    if (u.pathname.startsWith('/__native/')) { seen.push(u.pathname.slice(1) + u.search); res.writeHead(204); return res.end(); }
    if (u.pathname.startsWith('/api/')) { res.writeHead(404, { 'content-type': 'text/plain' }); return res.end('not found'); }
    let file = BESIDE[u.pathname] ? path.join(ROOT, BESIDE[u.pathname]) : path.join(APP, decodeURIComponent(u.pathname));
    if (!BESIDE[u.pathname] && (!file.startsWith(APP) || file.includes(`${path.sep}dev${path.sep}`))) { res.writeHead(404); return res.end(); }
    if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      if (path.extname(u.pathname)) { res.writeHead(404); return res.end(); }
      file = path.join(APP, 'index.html'); // the app's own paths (/models/..., /settings/...)
    }
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-cache' });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file).pipe(res);
  });
}

// The desktop app's marker (desktop/shim/teknik-native.js) with its init filled in.
function shim(init = {}) {
  const src = fs.readFileSync(path.join(ROOT, 'desktop', 'shim', 'teknik-native.js'), 'utf8');
  return src.replace('/*TEKNIK_NATIVE_INIT*/null', JSON.stringify({ version: '0.9.0', platform: 'linux', features: { code: true, coreHere: true, coreHereOn: false }, recentFolders: [], ...init }));
}

module.exports = { serveBundle, shim };
