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

// WP-W1: the Code view and project page in the browser, built by `npm run build:web` (desktop/scripts/build-code.mjs
// --web) into dist/code-web. Everything it does goes through the API with the signed-in user's session.
const CODE_DIR = process.env.TEKNIK_CODE_WEB_DIR ? path.resolve(process.env.TEKNIK_CODE_WEB_DIR) : path.join(config.ROOT, 'dist', 'code-web');
const NOT_BUILT = '<!doctype html><meta charset="utf-8"><title>Teknik</title><body style="font:16px system-ui;margin:3rem;max-width:36rem">'
  + '<h1 style="font-size:1.4rem">Code in the browser is not built on this server</h1><p>Run <code>npm run build:web</code> in the Teknik folder, '
  + 'then reload. The Docker image already includes it.</p><p><a href="/">Back to Teknik</a></p></body>';

function serveCode(req, res, pathname) {
  let rel = decodeURIComponent(pathname).replace(/^\/code\/?/, '');
  let file = path.join(CODE_DIR, rel);
  if (!file.startsWith(CODE_DIR + path.sep)) rel = '';
  if (!rel || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    if (rel && path.extname(rel)) { res.writeHead(404, { 'content-type': 'text/plain' }); return res.end('not found'); }
    file = path.join(CODE_DIR, 'index.html');
  }
  if (!fs.existsSync(file)) {
    res.writeHead(503, { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': CSP, 'cache-control': 'no-cache' });
    return res.end(req.method === 'HEAD' ? undefined : NOT_BUILT);
  }
  const ext = path.extname(file);
  res.writeHead(200, {
    'content-type': TYPES[ext] || 'application/octet-stream',
    'cache-control': ext === '.html' ? 'no-cache' : 'public, max-age=300',
    'x-content-type-options': 'nosniff', 'referrer-policy': 'same-origin',
    ...(ext === '.html' ? { 'content-security-policy': CSP, 'x-frame-options': 'DENY' } : {}),
  });
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(file).pipe(res);
}

function serve(req, res, pathname) {
  if (pathname === '/code' || pathname.startsWith('/code/')) {
    if (pathname === '/code') { res.writeHead(301, { location: '/code/' }); return res.end(); }
    return serveCode(req, res, pathname);
  }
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
