// Pictures, video and downloads from the linked computer (contracts section 46.6). A linked phone's page is not
// served by the computer, so <img src="/api/files/..."> would ask the app's own origin. While linked, every such
// element is loaded through the encrypted link instead and shown from a blob: URL; the URL is revoked when the last
// element using it leaves the page. Links to /api/... (a file to open or download) are fetched the same way.
const CORE = /^\/(api|v1)\//;
const MEDIA = { IMG: ['src'], VIDEO: ['src', 'poster'], AUDIO: ['src'], SOURCE: ['src'] };
let KEEP_MS = 30000; // a picture that comes back soon (a re-render) reuses its blob

let fetcher = null; let observer = null;
const cache = new Map(); // path -> {url, refs, promise, timer}
const owned = new WeakMap(); // element -> Map(attr -> path)

/** The computer path an attribute points at, or null ('/api/files/x', or the same on this page's origin). */
export function corePath(v) {
  if (!v || typeof v !== 'string') return null;
  if (CORE.test(v)) return v;
  try { const u = new URL(v, location.href); if (u.origin === location.origin && CORE.test(u.pathname)) return u.pathname + u.search; } catch { /* not a URL */ }
  return null;
}

function acquire(path) {
  let c = cache.get(path);
  if (!c) {
    c = { url: null, refs: 0, timer: null };
    c.promise = fetcher(path).then(async (r) => {
      if (!r.ok) throw new Error(`${r.status}`);
      c.url = URL.createObjectURL(await r.blob());
      if (!c.refs && !c.timer) release(path, c, true);
      return c.url;
    });
    c.promise.catch(() => cache.delete(path));
    cache.set(path, c);
  }
  clearTimeout(c.timer); c.timer = null;
  c.refs++;
  return c;
}
function release(path, c = cache.get(path), already = false) {
  if (!c) return;
  if (!already) c.refs = Math.max(0, c.refs - 1);
  if (c.refs || c.timer) return;
  c.timer = setTimeout(() => { if (c.refs) return; if (c.url) URL.revokeObjectURL(c.url); cache.delete(path); }, KEEP_MS);
}

function take(node) {
  const attrs = MEDIA[node.tagName]; if (!attrs) return;
  for (const a of attrs) {
    const path = corePath(node.getAttribute(a));
    if (!path) continue;
    let mine = owned.get(node); if (!mine) { mine = new Map(); owned.set(node, mine); }
    if (mine.get(a) === path) continue;
    if (mine.has(a)) release(mine.get(a));
    mine.set(a, path);
    node.dataset.linkSrc = path;
    node.removeAttribute(a); // not from the app's own origin
    const c = acquire(path);
    c.promise.then((url) => { if (mine.get(a) === path) node.setAttribute(a, url); })
      .catch(() => { if (mine.get(a) === path) { node.dispatchEvent(new Event('error')); node.classList.add('link-media-failed'); } });
  }
}
function drop(node) {
  const mine = owned.get(node); if (!mine) return;
  for (const p of mine.values()) release(p);
  owned.delete(node);
}
const each = (root, fn) => { if (root.nodeType !== 1) return; fn(root); for (const n of root.querySelectorAll('img,video,audio,source')) fn(n); };

async function openThrough(path, download) {
  const r = await fetcher(path);
  if (!r.ok) throw new Error(`The computer answered ${r.status}.`);
  const url = URL.createObjectURL(await r.blob());
  const cd = r.headers.get('content-disposition') || '';
  const name = download || (cd.match(/filename\*?=(?:UTF-8'')?"?([^";]+)/i) || [])[1] || path.split('/').pop().split('?')[0];
  const a = document.createElement('a');
  a.href = url;
  if (download != null || /attachment/i.test(cd)) a.download = decodeURIComponent(name); else { a.target = '_blank'; a.rel = 'noopener'; }
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}
function onClick(e) {
  const a = e.target.closest && e.target.closest('a[href]');
  if (!a || e.defaultPrevented) return;
  const path = corePath(a.getAttribute('href'));
  if (!path) return;
  e.preventDefault();
  openThrough(path, a.hasAttribute('download') ? a.getAttribute('download') : null).catch(() => {});
}

/** Start loading the computer's pictures through `fetchFn(path) -> Response` (the link's fetch). */
export function startLinkMedia(fetchFn) {
  fetcher = fetchFn;
  if (observer) return;
  observer = new MutationObserver((list) => {
    for (const m of list) {
      if (m.type === 'attributes') { take(m.target); continue; }
      for (const n of m.removedNodes) if (!n.isConnected) each(n, drop);
      for (const n of m.addedNodes) each(n, take);
    }
  });
  observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ['src', 'poster'] });
  each(document.body, take);
  document.addEventListener('click', onClick, true);
}
export function stopLinkMedia() {
  if (observer) { observer.disconnect(); observer = null; }
  document.removeEventListener('click', onClick, true);
  for (const [p, c] of cache) { clearTimeout(c.timer); if (c.url) URL.revokeObjectURL(c.url); cache.delete(p); }
}
/** For tests: how many blob URLs are held. */
export const _held = () => [...cache.values()].filter((c) => c.url).length;
export function _setKeepMs(ms) { KEEP_MS = ms; }
