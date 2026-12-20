// Farewell build of the old Teknik Code app (docs/plans/one-app.md 4.8). The old editor compiles this same Code
// view source (editor/scripts/build.mjs), and its window sets window.__teknikFarewell. Only then does this module
// do anything: it hands the settings over to Teknik and shows the banner. In Teknik's own Code view it is inert.
//
// Keys never go into the hand-off file. Provider keys go to the old app's credentials file (mode 600) through
// farewell_handoff; the Teknik Core key is already there. Teknik's import (desktop/src-tauri/src/migrate.rs) reads
// both once.

export const isFarewell = () => typeof window !== 'undefined' && !!window.__teknikFarewell;

// What the window knows, split into the hand-off (no keys) and the provider keys by provider id.
// settings: the Code view settings (teknik.code.settings). shared: the own-AI config (teknik.local.v1).
export function buildEditorHandoff({ settings = {}, shared = null } = {}) {
  const s = JSON.parse(JSON.stringify(settings || {}));
  const recent = Array.isArray(s.recent) ? s.recent.filter((p) => typeof p === 'string' && p.trim()) : [];
  delete s.recent;
  if (s.ai) for (const k of ['apiKey', 'coreKey']) delete s.ai[k];
  const providerKeys = {};
  let own = null;
  if (shared && Array.isArray(shared.providers) && shared.providers.length) {
    own = JSON.parse(JSON.stringify(shared));
    for (const p of own.providers) {
      if (p && p.id && typeof p.apiKey === 'string' && p.apiKey.trim()) providerKeys[p.id] = p.apiKey;
      if (p) delete p.apiKey;
    }
  }
  return { handoff: { settings: s, recent_folders: recent, own_ai: own }, providerKeys };
}

const TITLE = 'Teknik Code is now part of Teknik';
const LEAD = 'Your settings, recent folders and Teknik Core sign-in move over when you open Teknik. This app keeps working until then.';

function banner(doc, { downloadUrl, onMove, onDownload, onDismiss }) {
  const box = doc.createElement('div');
  box.id = 'farewell';
  box.setAttribute('role', 'region');
  box.setAttribute('aria-label', TITLE);
  box.style.cssText = 'position:fixed;left:16px;bottom:38px;z-index:50;max-width:420px;padding:16px 18px;border-radius:16px;'
    + 'background:var(--panel);border:1px solid var(--accent);color:var(--text);box-shadow:0 8px 30px rgba(0,0,0,.35);font:inherit';
  const h = doc.createElement('strong'); h.textContent = TITLE; h.style.cssText = 'display:block;font-size:15px;margin-bottom:6px';
  const p = doc.createElement('p'); p.textContent = LEAD; p.style.cssText = 'margin:0 0 12px;color:var(--muted)';
  const row = doc.createElement('div'); row.style.cssText = 'display:flex;gap:8px;flex-wrap:wrap;align-items:center';
  const mk = (text, cls, fn) => { const b = doc.createElement('button'); b.type = 'button'; b.className = cls; b.textContent = text; b.addEventListener('click', fn); return b; };
  const move = mk('Move to Teknik', 'btn primary', () => onMove(p, move));
  row.append(move);
  if (downloadUrl) {
    const a = doc.createElement('a');
    a.href = downloadUrl; a.textContent = 'Download Teknik'; a.title = downloadUrl;
    a.style.cssText = 'color:var(--accent);margin:0 6px';
    a.addEventListener('click', (e) => { e.preventDefault(); onDownload(); });
    row.append(a);
  }
  row.append(mk('Not now', 'btn', () => { box.remove(); onDismiss(); }));
  box.append(h, p, row);
  return box;
}

// Writes the hand-off now (and again on "Move to Teknik"), then shows the banner unless it was dismissed.
export async function startFarewell({ invoke, getSettings, loadShared, doc = document, toast = () => {} }) {
  if (!isFarewell()) return null;
  const save = async () => {
    let shared = null;
    try { shared = loadShared(); } catch { shared = null; }
    const { handoff, providerKeys } = buildEditorHandoff({ settings: getSettings(), shared });
    await invoke('farewell_handoff', { handoff, providerKeys });
  };
  try { await save(); } catch (e) { console.warn('Teknik Code: could not write the hand-off for Teknik', e); }
  let info = { download_url: null, dismissed: false };
  try { info = (await invoke('farewell_info')) || info; } catch { /* keep the defaults */ }
  if (info.dismissed) return null;
  const openDownload = () => invoke('farewell_open_download').catch((e) => toast(String((e && e.message) || e), 'bad'));
  const box = banner(doc, {
    downloadUrl: info.download_url,
    onDownload: openDownload,
    onDismiss: () => invoke('farewell_dismiss').catch(() => {}),
    onMove: async (p, btn) => {
      btn.disabled = true;
      try {
        await save();
        p.textContent = info.download_url
          ? 'Ready. Install Teknik from the download page and open it: your settings come with you.'
          : 'Ready. Get Teknik from the same place you got Teknik Code and open it: your settings come with you.';
        if (info.download_url) await openDownload();
      } catch (e) { toast(`Could not get your settings ready: ${(e && e.message) || e}`, 'bad'); }
      btn.disabled = false;
    },
  });
  doc.body.append(box);
  return box;
}
