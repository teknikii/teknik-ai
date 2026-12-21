// The window around the app: which OS it is on, light or dark, the title bar (window controls, moving the window),
// the app menu button and the sidebar. docs/plans/redesign.md sections 3 and 4.
//
// In the desktop app (window.teknikNative v2 with a desktop platform) the shim reports `frame`: 'custom' (Windows and
// Linux: no system title bar, ours has the controls), 'overlay' (macOS: the traffic lights sit over our title bar) or
// 'native' (a system title bar). Window actions go through teknikNative.window(), which only navigates to an
// internal address: no page, local or remote, needs IPC for them. In a browser none of this shows.

const DESKTOP = ['windows', 'macos', 'linux'];

export function native() {
  const n = window.teknikNative;
  return n && n.apiVersion >= 2 && DESKTOP.includes(n.platform) ? n : null;
}
export function frame() { const n = native(); return n && typeof n.frame === 'string' ? n.frame : null; }

// <html data-os data-frame data-theme>: tokens.css picks the OS font, sizes and radius from them.
export function applyOs() {
  const root = document.documentElement;
  const n = native();
  if (n) root.dataset.os = n.platform; else delete root.dataset.os;
  const f = frame();
  if (f) root.dataset.frame = f; else delete root.dataset.frame;
  const wc = document.getElementById('window-controls');
  if (wc) wc.hidden = f !== 'custom';
  const menuBtn = document.getElementById('app-menu-btn');
  if (menuBtn) menuBtn.hidden = !(n && f === 'custom' && typeof n.window === 'function');
}

// Theme choice: 'system' (default), 'light' or 'dark'. The OS value comes from the app (shim sets data-os-theme).
const THEME_KEY = 'teknik.theme';
export function themeChoice() { try { return localStorage.getItem(THEME_KEY) || 'system'; } catch { return 'system'; } }
export function setTheme(choice) {
  try { if (choice === 'system') localStorage.removeItem(THEME_KEY); else localStorage.setItem(THEME_KEY, choice); } catch { /* private mode */ }
  applyTheme();
}
export function applyTheme() {
  const root = document.documentElement;
  const choice = themeChoice();
  const os = root.dataset.osTheme; // set by the shim from the app's OS reading (desktop)
  const media = matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  root.dataset.theme = choice === 'light' || choice === 'dark' ? choice : (os === 'light' || os === 'dark' ? os : media);
  const meta = [...document.querySelectorAll('meta[name="theme-color"]')];
  meta.forEach((m) => m.setAttribute('content', root.dataset.theme === 'dark' ? '#0d1f1c' : '#f4f7f6'));
  applyLook();
}

// Settings > Appearance (RD2): accent ('system' follows the OS accent when the app knows it, else Teknik teal; or a
// fixed one), a solid sidebar even where the window is see-through, and density. tokens.css reads the attributes.
const LOOK_KEY = 'teknik.look';
const ACCENTS = ['system', 'teal', 'blue', 'violet', 'orange', 'slate'];
export function lookChoice() {
  let v = {}; try { v = JSON.parse(localStorage.getItem(LOOK_KEY) || '{}') || {}; } catch { v = {}; }
  return { accent: ACCENTS.includes(v.accent) ? v.accent : 'system', solidSidebar: v.solidSidebar === true, density: v.density === 'comfortable' ? 'comfortable' : 'compact' };
}
export function setLook(patch) {
  const next = { ...lookChoice(), ...patch };
  try { localStorage.setItem(LOOK_KEY, JSON.stringify(next)); } catch { /* private mode */ }
  applyLook();
}
export function applyLook() {
  const root = document.documentElement; const l = lookChoice();
  if (l.accent === 'system') delete root.dataset.accentPick; else root.dataset.accentPick = l.accent;
  if (l.solidSidebar) root.dataset.solidSide = ''; else delete root.dataset.solidSide;
  if (l.density === 'comfortable') root.dataset.density = 'comfortable'; else delete root.dataset.density;
}

function interactive(t) { return !!(t && t.closest && t.closest('button, a, input, select, textarea, label, [role="menu"], [contenteditable], .no-drag')); }

export function setupShell({ onSidebarChange } = {}) {
  applyOs(); applyTheme();
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', applyTheme);
  window.addEventListener('teknik-native-change', applyOs);
  window.addEventListener('teknik-native-theme', applyTheme);

  // Moving the window: press on an empty part of the title bar. A double press maximizes, like the system bar.
  document.addEventListener('mousedown', (e) => {
    const n = native();
    if (!n || typeof n.window !== 'function' || e.button !== 0 || frame() === 'native') return;
    const bar = e.target.closest && e.target.closest('[data-teknik-drag]');
    if (!bar || interactive(e.target)) return;
    e.preventDefault();
    n.window(e.detail >= 2 ? 'maximize' : 'drag');
  });
  document.addEventListener('click', (e) => {
    const b = e.target.closest && e.target.closest('[data-window]');
    const n = native();
    if (b && n && typeof n.window === 'function') n.window(b.dataset.window);
  });

  // Windows and Linux: the app menu sits behind the menu button, and a lone Alt opens it.
  const menuBtn = document.getElementById('app-menu-btn');
  if (menuBtn) menuBtn.addEventListener('click', () => {
    const n = native(); if (!n) return;
    const r = menuBtn.getBoundingClientRect();
    n.window('menu', Math.round(r.left), Math.round(r.bottom + 2));
  });
  let altAlone = false;
  window.addEventListener('keydown', (e) => { altAlone = e.key === 'Alt' && !e.ctrlKey && !e.shiftKey && !e.metaKey; }, true);
  window.addEventListener('keyup', (e) => {
    if (e.key !== 'Alt' || !altAlone) return;
    altAlone = false;
    if (frame() !== 'custom' || !menuBtn || menuBtn.hidden) return;
    menuBtn.click();
  }, true);
  window.addEventListener('mousedown', () => { altAlone = false; }, true);

  // Sidebar shown or hidden (Ctrl/Cmd+B), remembered.
  const SIDE_KEY = 'teknik.sidebar';
  const setSide = (hidden) => {
    document.body.classList.toggle('side-hidden', hidden);
    const show = document.getElementById('show-sidebar'); if (show) show.hidden = !hidden;
    try { if (hidden) localStorage.setItem(SIDE_KEY, 'hidden'); else localStorage.removeItem(SIDE_KEY); } catch { /* ignore */ }
    if (onSidebarChange) onSidebarChange(hidden);
  };
  let initial = false; try { initial = localStorage.getItem(SIDE_KEY) === 'hidden'; } catch { /* ignore */ }
  setSide(initial);
  return { toggleSidebar: () => setSide(!document.body.classList.contains('side-hidden')), setSidebar: setSide };
}
