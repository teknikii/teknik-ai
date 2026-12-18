// Teknik service worker: caches the app shell only. Never touches /api, /v1, /install or /node.
const VERSION = 'teknik-shell-v7';
const SHELL = [
  '/', '/index.html', '/styles.css', '/phase4.css', '/app.js',
  '/js/api.js', '/js/render.js', '/js/settings.js', '/js/voice.js', '/js/backend-core.js', '/js/backend-local.js',
  '/js/local/store.js', '/js/local/config.js', '/js/providers/index.js', '/js/local/provider-form.js',
  '/js/projects.js', '/js/prompts.js', '/js/tools-panel.js', '/js/security.js', '/vendor/qrcode.js',
  '/vendor/marked.js', '/vendor/purify.js', '/vendor/highlight.js', '/vendor/hl-dark.css', '/vendor/hl-light.css',
  '/manifest.webmanifest', '/icons/favicon.svg', '/icons/logo.svg', '/icons/favicon-32.png', '/icons/icon-192.png', '/icons/icon-512.png',
];
const NEVER = /^\/(api|v1|install|node|health)(\/|$)/;

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== location.origin || NEVER.test(url.pathname)) return;

  // Pages: network first, fall back to the cached shell when offline.
  if (req.mode === 'navigate') {
    e.respondWith(fetch(req).catch(() => caches.match('/index.html')));
    return;
  }
  // Shell assets: serve cached, refresh in the background.
  e.respondWith(caches.open(VERSION).then(async (cache) => {
    const hit = await cache.match(req);
    const net = fetch(req).then((res) => { if (res.ok && SHELL.includes(url.pathname)) cache.put(req, res.clone()); return res; }).catch(() => hit);
    return hit || net;
  }));
});
