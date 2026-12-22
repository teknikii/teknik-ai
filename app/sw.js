// Teknik service worker: caches the app shell only. Never touches /api, /v1, /install or /node.
const VERSION = 'teknik-shell-v33';
const SHELL = [
  '/', '/index.html', '/styles.css', '/phase4.css', '/crew.css', '/app.js', '/js/crew.js', '/js/crew-faces.js',
  '/js/api.js', '/js/render.js', '/js/settings.js', '/js/voice.js', '/js/backend-core.js', '/js/backend-local.js', '/js/local-core/index.js',
  '/js/local/store.js', '/js/local/config.js', '/js/providers/index.js', '/js/local/provider-form.js',
  '/js/projects.js', '/js/studio.js', '/studio.css', '/js/link.js', '/link.css', '/js/live.js', '/live.css', '/js/computer-files.js', '/computer.css', '/js/native-os.js', '/js/approval-card.js', '/js/permission-picker.js', '/js/permissions.js', '/components.css', '/js/waiting.js', '/js/device-ask.js', '/js/open-project.js', '/js/web-projects.js', '/js/web-os.js', '/js/prompts.js', '/settings.css', '/js/computers.js', '/js/models-ui.js', '/js/here.js', '/js/setup-sheet.js', '/js/connect.js', '/connect-form.js', '/js/tools-panel.js', '/js/security.js', '/js/engines.js', '/js/audit.js', '/js/connections.js', '/js/cloud-panel.js', '/js/cloud-sync.js', '/js/cloud-servers.js', '/js/cloud/index.js', '/vendor/qrcode.js',
  '/js/mobile.js', '/mobile.css', '/js/model-count.js', '/js/this-computer.js',
  '/js/phone-link.js', '/js/phone-link-ui.js', '/js/link-transport.js', '/js/link-media.js', '/js/link-vault.js', '/phone-link.css', '/js/android-core.js', '/js/plain-http.js',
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

// Web Push from Teknik Core (Crew, watchers): show it, and open the right page on click.
self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch { d = { body: e.data ? e.data.text() : '' }; }
  e.waitUntil(self.registration.showNotification(d.title || 'Teknik', {
    body: d.body || '', tag: d.tag || undefined, data: { url: typeof d.url === 'string' && d.url.startsWith('/') ? d.url : '/' },
    icon: '/icons/icon-192.png', badge: '/icons/favicon-32.png',
  }));
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = new URL((e.notification.data && e.notification.data.url) || '/', self.location.origin).href;
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((wins) => {
    const same = wins.find((w) => w.url.startsWith(self.location.origin));
    if (same) return same.focus().then((w) => (w && 'navigate' in w ? w.navigate(url) : null)).catch(() => self.clients.openWindow(url));
    return self.clients.openWindow(url);
  }));
});
