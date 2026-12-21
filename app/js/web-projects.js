// Projects in a browser (WP-W1), shared by the web app (app/) and the Code view served at /code/ (both on the
// Teknik Core's origin, so both read the same list). No imports and no network: a recent list of names and places in
// localStorage, and the handles of folders picked in this browser (File System Access API, Chromium) in IndexedDB.
// File contents never go into either store.

/* ---------- recent projects in this browser ---------- */

// [{kind:'computer', computer, root, path, name, opened_at} | {kind:'browser', id, name, opened_at}], newest first, 10.
// Kept in localStorage (names and where they are, never file contents); a browser folder's handle is in IndexedDB.
const RECENT = 'teknik.web.projects';
export function recentProjects() {
  try { const v = JSON.parse(localStorage.getItem(RECENT) || '[]'); return Array.isArray(v) ? v.filter((p) => p && (p.kind === 'computer' || p.kind === 'browser')).map(renamed).slice(0, 10) : []; } catch { return []; }
}
// The desktop app before 0.10.4 named its own computer "<host> (this computer)"; Teknik Core now calls it by a name
// every route accepts (core/computer-name.js). A project saved under the old name opens on the renamed computer.
function renamed(p) {
  if (p.kind !== 'computer' || typeof p.computer !== 'string' || /^[\w.@-]{1,80}$/.test(p.computer)) return p;
  const name = p.computer.replace(/\s*\(this computer\)\s*$/i, '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\w.@-]+/g, '-').replace(/-{2,}/g, '-').replace(/^[-.]+/, '').slice(0, 80).replace(/[-.]+$/, '');
  return name ? { ...p, computer: name } : p;
}
export function rememberProject(p) {
  const same = (x) => x.kind === p.kind && (p.kind === 'browser' ? x.id === p.id : x.computer === p.computer && x.root === p.root && (x.path || '') === (p.path || ''));
  const list = [{ ...p, opened_at: new Date().toISOString() }, ...recentProjects().filter((x) => !same(x))].slice(0, 10);
  try { localStorage.setItem(RECENT, JSON.stringify(list)); } catch { /* storage off: no recent list */ }
  return list;
}
export function forgetProject(p) {
  const list = recentProjects().filter((x) => !(x.kind === p.kind && (p.kind === 'browser' ? x.id === p.id : x.computer === p.computer && x.root === p.root && (x.path || '') === (p.path || ''))));
  try { localStorage.setItem(RECENT, JSON.stringify(list)); } catch { /* fine */ }
}

// The address of a project in the browser.
export function projectUrl(p, extra = {}) {
  const q = new URLSearchParams();
  if (p.kind === 'browser') q.set('local', p.id);
  else { q.set('computer', p.computer); q.set('root', p.root); if (p.path) q.set('path', p.path); }
  for (const [k, v] of Object.entries(extra)) if (v !== undefined && v !== null && v !== '') q.set(k, String(v));
  // A phone linked to a computer opens the app's own Code view, which reaches the computer through the link (46.7).
  let linked = false; try { linked = /^link:/.test(localStorage.getItem('teknik.coreUrl') || ''); } catch { linked = false; }
  if (linked && p.kind !== 'browser') return `/code/index.html?link=1&${q}`;
  return `/code/?${q}`;
}

/* ---------- folders in this browser (File System Access API, Chromium) ---------- */

export const canPickFolders = () => typeof window !== 'undefined' && typeof window.showDirectoryPicker === 'function';

const DB = 'teknik-web-folders';
function idb() {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore('handles');
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}
async function tx(mode, fn) {
  const db = await idb();
  try {
    return await new Promise((resolve, reject) => {
      const t = db.transaction('handles', mode);
      const out = fn(t.objectStore('handles'));
      t.oncomplete = () => resolve(out && 'result' in out ? out.result : undefined);
      t.onerror = () => reject(t.error);
    });
  } finally { db.close(); }
}
export const saveFolderHandle = (id, handle) => tx('readwrite', (s) => s.put(handle, id));
export const loadFolderHandle = (id) => tx('readonly', (s) => s.get(id));
export const dropFolderHandle = (id) => tx('readwrite', (s) => s.delete(id));

const newId = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`);

// Asks for a folder (needs a click), keeps its handle and returns the recent-project entry, or null when cancelled.
export async function chooseBrowserFolder() {
  if (!canPickFolders()) return null;
  let handle;
  try { handle = await window.showDirectoryPicker({ id: 'teknik-project', mode: 'readwrite' }); } catch (e) { if (e && e.name === 'AbortError') return null; throw e; }
  // The same folder again keeps its entry.
  for (const p of recentProjects().filter((x) => x.kind === 'browser')) {
    try { const h = await loadFolderHandle(p.id); if (h && typeof h.isSameEntry === 'function' && await h.isSameEntry(handle)) { await saveFolderHandle(p.id, handle); return rememberProject({ ...p, name: handle.name })[0]; } } catch { /* look at the next */ }
  }
  const id = newId();
  await saveFolderHandle(id, handle);
  return rememberProject({ kind: 'browser', id, name: handle.name })[0];
}
