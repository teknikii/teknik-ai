// Phones, tablets and foldables (WP-M1). The layout goes by the window's size, never by the device:
// - compact (under 600 px: a phone, a folded phone's cover screen, a narrow split screen): one pane, the sidebar is a
//   drawer;
// - medium (600 to 839 px) and expanded (840 px and up: an unfolded foldable, a tablet, a desktop window): the sidebar
//   stays beside the conversation, like the desktop.
// A foldable's hinge, when the page can see it, sets <html data-fold>:
// - "book" (the hinge runs top to bottom): the sidebar fills the left part and the conversation the right part, and
//   nothing sits under the hinge;
// - "tabletop" (the hinge runs across, the phone half open): the conversation above the hinge, the composer below.
// The hinge comes from the Android app (desktop/mobile/android/MainActivity.kt, the `teknikAndroid` message channel),
// or from the browser's Viewport Segments API (window.viewport.segments), or the older window.getWindowSegments().
// Folding, unfolding and resizing never reload the page: the draft, the open conversation and the scroll position
// stay (the reading position is kept through the reflow, see keepScroll).
// The Android back button goes back in the page's history: an open drawer adds a step, so Back closes it first;
// an open overlay (sheet, dialog, search, menu, image viewer) does the same and closes before the drawer.

export const COMPACT_MAX = 599.98;
export const MEDIUM_MAX = 839.98;

/** compact, medium or expanded for a window this many CSS pixels wide (Material window size classes). */
export function sizeClass(width) {
  return width <= COMPACT_MAX ? 'compact' : width <= MEDIUM_MAX ? 'medium' : 'expanded';
}

/** The phone OS of the Teknik app around this page ('android' or 'ios'), or null (a browser, the desktop app). */
export function phoneOs() {
  const n = window.teknikNative;
  return n && n.apiVersion >= 2 && (n.platform === 'android' || n.platform === 'ios') ? n.platform : null;
}

export function isCompact() { return sizeClass(window.innerWidth) === 'compact'; }

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : NaN);

/**
 * The hinge as {posture: 'book'|'tabletop', start, end} in CSS pixels of the page (x for book, y for tabletop), or
 * null. `native`: the Android app's {orientation, state, separating, x, y, width, height}; `segments`: the browser's
 * viewport segments (rects with left, top, right, bottom); `width`, `height`: the page's size.
 */
export function foldFrom({ native = null, segments = null, width = 0, height = 0 } = {}) {
  if (native && typeof native === 'object' && (native.separating === true || native.state === 'half-opened')) {
    const x = num(native.x); const y = num(native.y); const w = Math.max(0, num(native.width) || 0); const h = Math.max(0, num(native.height) || 0);
    if (native.orientation === 'vertical' && x > 0 && x < width) return { posture: 'book', start: Math.round(x), end: Math.round(Math.min(width, x + w)) };
    if (native.orientation === 'horizontal' && y > 0 && y < height) return { posture: 'tabletop', start: Math.round(y), end: Math.round(Math.min(height, y + h)) };
    return null;
  }
  if (Array.isArray(segments) && segments.length === 2) {
    const [a, b] = segments;
    if (![a, b].every((r) => r && ['left', 'top', 'right', 'bottom'].every((k) => Number.isFinite(r[k])))) return null;
    if (a.right <= b.left && Math.abs(a.top - b.top) < 1) return { posture: 'book', start: Math.round(a.right), end: Math.round(b.left) };
    if (a.bottom <= b.top && Math.abs(a.left - b.left) < 1) return { posture: 'tabletop', start: Math.round(a.bottom), end: Math.round(b.top) };
  }
  return null;
}

function browserSegments() {
  try {
    const v = window.viewport;
    if (v && Array.isArray(v.segments) && v.segments.length === 2) return v.segments.map((r) => ({ left: r.left, top: r.top, right: r.right, bottom: r.bottom }));
    if (typeof window.getWindowSegments === 'function') {
      const s = window.getWindowSegments();
      if (s && s.length === 2) return [...s].map((r) => ({ left: r.left, top: r.top, right: r.right, bottom: r.bottom }));
    }
  } catch { /* not supported */ }
  return null;
}

let nativeFold = null;

function applyFold() {
  const root = document.documentElement;
  const f = foldFrom({ native: nativeFold, segments: nativeFold ? null : browserSegments(), width: window.innerWidth, height: window.innerHeight });
  if (!f) {
    if (root.dataset.fold) { delete root.dataset.fold; for (const k of ['--fold-start', '--fold-end', '--fold-gap', '--fold-above']) root.style.removeProperty(k); }
    return;
  }
  root.dataset.fold = f.posture;
  root.style.setProperty('--fold-start', `${f.start}px`);
  root.style.setProperty('--fold-end', `${f.end}px`);
  root.style.setProperty('--fold-gap', `${f.end - f.start}px`);
  if (f.posture === 'tabletop') {
    // Room for the conversation between its top and the hinge (the composer goes below the hinge).
    const scroll = document.getElementById('thread-scroll');
    const top = scroll ? scroll.getBoundingClientRect().top : 0;
    root.style.setProperty('--fold-above', `${Math.max(120, f.start - top)}px`);
  } else root.style.removeProperty('--fold-above');
}

function applySize() {
  const root = document.documentElement;
  const size = sizeClass(window.innerWidth);
  if (root.dataset.size === size) return;
  root.dataset.size = size;
  // Unfolded (or the split screen grew): the drawer is the sidebar again, so an open drawer and its scrim go.
  if (size !== 'compact') closeDrawer();
}

/* ---------- the drawer and the back button ---------- */
const DRAWER = 'teknikDrawer';
let swallowPop = false;

// The page is on its way to another document (a link, location.href, the desktop app's __native/ addresses): taking
// back a drawer's or an overlay's step now would cancel that navigation, so the step is left in place. Cleared after a
// moment, since an address the app handles itself (__native/) never leaves the page.
let leaving = false; let leavingTimer = null;
function markLeaving() { leaving = true; clearTimeout(leavingTimer); leavingTimer = setTimeout(() => { leaving = false; }, 2000); }
if (typeof window !== 'undefined') {
  if (window.navigation && typeof window.navigation.addEventListener === 'function') {
    window.navigation.addEventListener('navigate', (e) => {
      if (e.navigationType !== 'traverse' && !e.hashChange && e.destination && e.destination.sameDocument === false) markLeaving();
    });
  }
  window.addEventListener('beforeunload', markLeaving);
}
// Take back a step this module added, unless the page is leaving.
function stepBack() { if (leaving) return; swallowPop = true; history.back(); }

function shell() { return document.getElementById('shell'); }
function closeDrawer() {
  const s = shell(); if (!s || !s.classList.contains('drawer-open')) return;
  s.classList.remove('drawer-open');
  const scrim = document.getElementById('scrim'); if (scrim) scrim.hidden = true;
}

function watchDrawer() {
  const s = shell(); if (!s) return;
  let open = s.classList.contains('drawer-open');
  new MutationObserver(() => {
    const now = s.classList.contains('drawer-open');
    if (now === open) return;
    open = now;
    const ours = history.state && history.state[DRAWER];
    if (now && !ours) history.pushState({ ...(history.state || {}), [DRAWER]: true }, '', location.href);
    // Closed by a tap (the scrim, the close button): take back the step the drawer added. Closed because a page
    // opened from it: that page already moved history on, so nothing to undo.
    else if (!now && ours) stepBack();
  }).observe(s, { attributes: true, attributeFilter: ['class'] });
  // Registered before app.js's own popstate handler (this module loads first), so it can stop the re-route.
  window.addEventListener('popstate', (e) => {
    if (swallowPop) { swallowPop = false; e.stopImmediatePropagation(); return; }
    if (s.classList.contains('drawer-open')) { open = false; closeDrawer(); e.stopImmediatePropagation(); }
  });
}

/* ---------- overlays and the back button ---------- */
// An open overlay (a sheet, a dialog, the search palette, a menu, the image viewer) adds a step too, so Back closes
// the top one the way Escape does, and never leaves the page under it. A native <dialog> is closed directly.
const OVERLAY = 'teknikOverlay';
const OVERLAY_SELECTOR = 'dialog[open], [role="dialog"]:not([hidden]), [role="menu"]:not([hidden])';
export function topOverlay(doc = document) {
  const all = [...doc.querySelectorAll(OVERLAY_SELECTOR)].filter((el) => el.isConnected && el.getClientRects().length > 0);
  return all.length ? all[all.length - 1] : null;
}
export function closeOverlay(el, doc = document) {
  if (!el) return;
  if (el.tagName === 'DIALOG' && typeof el.close === 'function') {
    const ev = new Event('cancel', { cancelable: true }); el.dispatchEvent(ev);
    if (!ev.defaultPrevented && el.open) el.close();
    return;
  }
  const target = (el.contains(doc.activeElement) && doc.activeElement) || el;
  target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true, cancelable: true }));
}

function watchOverlays() {
  let open = !!topOverlay();
  let queued = false;
  const check = () => {
    queued = false;
    const now = !!topOverlay();
    if (now === open) return;
    open = now;
    const ours = history.state && history.state[OVERLAY];
    if (now && !ours) history.pushState({ ...(history.state || {}), [OVERLAY]: true }, '', location.href);
    else if (!now && ours) stepBack();
  };
  new MutationObserver(() => { if (!queued) { queued = true; requestAnimationFrame(check); } })
    .observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden', 'open'] });
  // Registered before the drawer's and app.js's handlers: an overlay sits above both.
  window.addEventListener('popstate', (e) => {
    if (swallowPop) return; // the drawer's handler takes it
    const el = topOverlay();
    if (!el) return;
    e.stopImmediatePropagation();
    open = false; // the step is gone; a still-open overlay adds a new one at the next check
    closeOverlay(el);
    if (!queued) { queued = true; requestAnimationFrame(check); }
  });
}

/* ---------- the reading position through a reflow ---------- */
// Folding, unfolding, rotating or resizing the split screen changes the width, so every message reflows. The message
// at the top of the view stays at the same place (or the view stays at the bottom when it was there).
export function keepScroll(scroller, list) {
  if (!scroller || !list || typeof ResizeObserver !== 'function') return () => {};
  let anchor = null;
  const remember = () => {
    const atBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 24;
    const top = scroller.getBoundingClientRect().top;
    let el = null;
    for (const c of list.children) { if (c.getBoundingClientRect().bottom > top + 1) { el = c; break; } }
    anchor = { atBottom, el, offset: el ? el.getBoundingClientRect().top - top : 0 };
  };
  const restore = () => {
    if (!anchor) return;
    if (anchor.atBottom) scroller.scrollTop = scroller.scrollHeight;
    else if (anchor.el && anchor.el.isConnected) scroller.scrollTop += anchor.el.getBoundingClientRect().top - scroller.getBoundingClientRect().top - anchor.offset;
  };
  let width = scroller.clientWidth; let height = scroller.clientHeight;
  scroller.addEventListener('scroll', remember, { passive: true });
  const ro = new ResizeObserver(() => {
    if (scroller.clientWidth === width && scroller.clientHeight === height) return;
    width = scroller.clientWidth; height = scroller.clientHeight;
    restore();
    remember();
  });
  ro.observe(scroller);
  remember();
  return remember;
}

/* ---------- the Android app: hinge, Share to Teknik, notifications ---------- */
let shareHandler = null;
let shareWaiting = false;
function bridge() { const b = window.teknikAndroid; return b && typeof b.postMessage === 'function' ? b : null; }
function onNative(data) {
  let m; try { m = JSON.parse(String(data)); } catch { return; }
  if (!m || typeof m !== 'object') return;
  if ('fold' in m) { nativeFold = m.fold && typeof m.fold === 'object' ? m.fold : null; applyFold(); }
  if (m.share === true) { shareWaiting = true; askShare(); }
  if (m.shared && typeof m.shared === 'object' && shareHandler) shareHandler(m.shared);
  // Notifications (web-os.js uses the app for them): whether it may notify, and the answer to asking.
  for (const k of ['notify', 'notifyPermission']) {
    if (typeof m[k] === 'string') { window.teknikAndroidNotify = m[k]; window.dispatchEvent(new CustomEvent('teknik-android-notify', { detail: m[k] })); }
  }
  // Phone link: a teknik://link?... link opened from the camera app (contracts section 46).
  if (typeof m.link === 'string' && /^teknik:\/\/link\b/i.test(m.link)) {
    window.teknikPendingLink = m.link;
    window.dispatchEvent(new CustomEvent('teknik-phone-link', { detail: m.link }));
  }
  // A tapped notification: open its path in the app, without reloading the page.
  if (typeof m.open === 'string' && m.open.startsWith('/') && !m.open.startsWith('//')) {
    if (location.pathname + location.search !== m.open) history.pushState({}, '', m.open);
    window.dispatchEvent(new PopStateEvent('popstate', { state: history.state }));
  }
}
function askShare() { const b = bridge(); if (b && shareWaiting && shareHandler) { shareWaiting = false; b.postMessage('share'); } }

/**
 * The composer is ready: items shared to Teknik from another app are handed to `onShare({text, subject, files})`
 * (files as {name, type, data} for a picture, {name, text} for a text file, {name, error} otherwise). Nothing is
 * sent: what was shared waits in the composer.
 */
export function ready({ onShare } = {}) {
  shareHandler = typeof onShare === 'function' ? onShare : null;
  askShare();
}

/** Turns the shared items into one composer text and a list of files to attach (pure, for tests). */
export function shareParts(s) {
  const parts = [];
  if (typeof s.subject === 'string' && s.subject.trim() && !(typeof s.text === 'string' && s.text.includes(s.subject.trim()))) parts.push(s.subject.trim());
  if (typeof s.text === 'string' && s.text.trim()) parts.push(s.text.trim());
  const files = Array.isArray(s.files) ? s.files.filter((f) => f && typeof f === 'object').slice(0, 10) : [];
  return { text: parts.join('\n\n'), files };
}

export function setupMobile() {
  const root = document.documentElement;
  const os = phoneOs();
  if (os) root.dataset.phone = os; // touch sizes in mobile.css (the desktop app sets data-os itself)
  applySize(); applyFold();
  const again = () => { applySize(); applyFold(); };
  window.addEventListener('resize', again);
  if (window.visualViewport) window.visualViewport.addEventListener('resize', applyFold);
  try { if (window.viewport && typeof window.viewport.addEventListener === 'function') window.viewport.addEventListener('segmentschange', applyFold); } catch { /* old browser */ }
  watchOverlays();
  watchDrawer();
  keepScroll(document.getElementById('thread-scroll'), document.getElementById('thread'));
  const b = bridge();
  if (b) {
    // Inside the Android app the page is the app: no zoom (the activity turns it off too), native-feeling controls
    // (mobile.css :root[data-app]). A browser keeps pinch zoom.
    root.dataset.app = 'android';
    const vp = document.querySelector('meta[name="viewport"]');
    if (vp && !/user-scalable/.test(vp.content)) vp.content += ', maximum-scale=1, user-scalable=no';
    if (typeof b.addEventListener === 'function') b.addEventListener('message', (e) => onNative(e.data));
    else b.onmessage = (e) => onNative(e.data);
    b.postMessage('hello');
  }
}
