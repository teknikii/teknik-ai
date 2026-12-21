// Teknik in a browser (WP-W1): the web platform's stand-ins for the desktop app's native features (contract section
// 37). Used by the app and by the Code view at /code/ (same origin, same switches). No imports.
//   - Notifications: off until the person turns them on (Settings, Notifications), which asks the browser's own
//     permission (in the Android app, Android's). Shown only while the page is in the background, at most 6 a
//     minute, title chosen here.
//   - The waiting count on the installed app's icon (Badging API, where the browser has it).
// A browser cannot listen for keys while it is in the background, so there is no Quick ask hotkey; the installed
// app's icon menu has New conversation, Quick ask and Open a project instead (manifest shortcuts).
const KEY = 'teknik.web.notify';
const TITLES = { approval: 'Teknik is waiting for you', reply: 'Your answer is ready', session: 'A session needs you', download: 'Download finished' };

// In the Android app the page's WebView has no Notification API: the app shows them (MainActivity.kt, through the
// teknikAndroid channel; mobile.js keeps window.teknikAndroidNotify = 'granted' | 'default' | 'denied').
function androidApp() {
  if (typeof window === 'undefined' || typeof window.teknikAndroidNotify !== 'string') return null;
  const b = window.teknikAndroid;
  return b && typeof b.postMessage === 'function' ? b : null;
}
export const canNotify = () => typeof window !== 'undefined' && ('Notification' in window || !!androidApp());
/** 'granted', 'default' (not asked yet) or 'denied', from the browser or the Android app. */
export function notifyPermission() {
  if (androidApp()) return window.teknikAndroidNotify;
  return typeof Notification !== 'undefined' ? Notification.permission : 'denied';
}
export const canBadge = () => typeof navigator !== 'undefined' && typeof navigator.setAppBadge === 'function';
export function notifyOn() { try { return localStorage.getItem(KEY) === '1'; } catch { return false; } }
const background = () => typeof document !== 'undefined' && (document.hidden || !document.hasFocus());

// Turns notifications on (asks the browser first) or off. -> true when they are on afterwards.
export async function setNotify(on) {
  if (!on) { try { localStorage.removeItem(KEY); } catch { /* fine */ } return false; }
  if (!canNotify()) return false;
  let p = notifyPermission();
  const app = androidApp();
  if (app && p !== 'granted') p = await askAndroid(app);
  else if (p === 'default') { try { p = await Notification.requestPermission(); } catch { p = 'denied'; } }
  if (p !== 'granted') return false;
  try { localStorage.setItem(KEY, '1'); } catch { return false; }
  return true;
}

// Android asks the person (13 and later); the answer comes back on the channel. -> the permission afterwards.
function askAndroid(app, wait = 120000) {
  return new Promise((resolve) => {
    const done = (e) => { clearTimeout(t); window.removeEventListener('teknik-android-notify', done); resolve(e ? e.detail : notifyPermission()); };
    const t = setTimeout(() => done(null), wait);
    window.addEventListener('teknik-android-notify', done);
    try { app.postMessage(JSON.stringify({ notifyPermission: true })); } catch { done(null); }
  });
}

const sent = [];
// One notification; `url` is a path on this site that a click opens. -> true when shown.
export async function webNotify(kind, body, url = '/', { force = false } = {}) {
  if (!canNotify() || !notifyOn() || notifyPermission() !== 'granted') return false;
  if (!force && !background()) return false;
  const now = Date.now();
  while (sent.length && now - sent[0] > 60000) sent.shift();
  if (sent.length >= 6) return false;
  sent.push(now);
  const title = TITLES[kind] || 'Teknik';
  const text = String(body || '').replace(/\s+/g, ' ').trim().slice(0, 180);
  const path = typeof url === 'string' && url.startsWith('/') && !url.startsWith('//') ? url : '/';
  const app = androidApp();
  if (app) {
    try { app.postMessage(JSON.stringify({ notify: { kind, title, body: text, url: path } })); return true; } catch { return false; }
  }
  const opts = { body: text, tag: `teknik-${kind}`, icon: '/icons/icon-192.png', badge: '/icons/favicon-32.png', data: { url: path } };
  try {
    const reg = navigator.serviceWorker && await navigator.serviceWorker.getRegistration();
    if (reg && reg.showNotification) { await reg.showNotification(title, opts); return true; }
  } catch { /* fall back to a page notification */ }
  try {
    const n = new Notification(title, opts);
    n.onclick = () => { window.focus(); if (location.pathname + location.search !== path) location.assign(path); n.close(); };
    return true;
  } catch { return false; }
}

let lastBadge = -1;
export function setWebBadge(count) {
  if (!canBadge() || count === lastBadge) return;
  lastBadge = count;
  try { if (count > 0) navigator.setAppBadge(count).catch(() => {}); else navigator.clearAppBadge().catch(() => {}); } catch { /* not here */ }
}

// The app's "Waiting for you" list in a browser: the badge follows the count, and items that arrive later (not the
// ones already there when the page opened) notify, when notifications are on. `describe(a)` -> [kind, text, path].
export function createWebWaitingWatch(describe) {
  const seen = new Set();
  let first = true;
  return (list) => {
    const items = Array.isArray(list) ? list.filter((a) => a && a.id) : [];
    setWebBadge(items.length);
    const fresh = items.filter((a) => !seen.has(a.id));
    for (const id of [...seen]) if (!items.some((a) => a.id === id)) seen.delete(id);
    fresh.forEach((a) => seen.add(a.id));
    if (first) { first = false; return; }
    for (const a of fresh.slice(0, 3)) { const [kind, text, path] = describe(a); webNotify(kind, text, path); }
  };
}
