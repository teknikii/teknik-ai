'use strict';
// Serves Teknik, the web app (app/), with an SPA fallback to index.html.
const fs = require('fs');
const path = require('path');
const config = require('./config');

const DIR = path.join(config.ROOT, 'app');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
  '.woff2': 'font/woff2', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.txt': 'text/plain; charset=utf-8' };
const CONNECT_FORM = path.join(config.ROOT, 'packages', 'connect', 'index.js');
const CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self' https: http:; font-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

function serve(req, res, pathname) {
  let rel = decodeURIComponent(pathname).replace(/^\/+/, '');
  if (rel.startsWith('dev/')) rel = '';
  let file = path.join(DIR, rel);
  // The address checks the app shares with the desktop app and the extension (packages/connect), at the same path
  // the desktop bundle has them (desktop/scripts/copy-app.mjs).
  if (rel === 'connect-form.js') file = CONNECT_FORM;
  else if (!file.startsWith(DIR + path.sep) && file !== DIR) file = path.join(DIR, 'index.html');
  let isFallback = false;
  if (file === CONNECT_FORM) { /* served as is */ } else if (!rel || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    if (path.extname(rel) && rel !== 'index.html') { res.writeHead(404, { 'content-type': 'text/plain' }); return res.end('not found'); }
    file = path.join(DIR, 'index.html'); isFallback = true;
  }
  if (!fs.existsSync(file)) { res.writeHead(503, { 'content-type': 'text/plain' }); return res.end('Teknik (the web app) is not installed yet.'); }
  const ext = path.extname(file);
  const noCache = isFallback || ext === '.html' || path.basename(file) === 'sw.js' || ext === '.webmanifest';
  res.writeHead(200, {
    'content-type': TYPES[ext] || 'application/octet-stream',
    'cache-control': noCache ? 'no-cache' : 'public, max-age=300',
    'x-content-type-options': 'nosniff', 'referrer-policy': 'same-origin',
    ...(ext === '.html' ? { 'content-security-policy': CSP, 'x-frame-options': 'DENY' } : {}),
    ...(path.basename(file) === 'sw.js' ? { 'service-worker-allowed': '/' } : {}),
  });
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(file).pipe(res);
}

module.exports = { serve };
