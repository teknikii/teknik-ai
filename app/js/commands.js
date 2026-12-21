// One command registry (docs/plans/redesign.md section 2). The palette, the native app menu, keyboard shortcuts and
// right-click menus all read it, so every action has one name, one label and one shortcut.
//
//   register({ id, title, group, keys, icon, when, run, hint })
//     id     stable name, also the native menu's item id (desktop/src-tauri/src/menu.rs sends it to the page)
//     keys   'mod+k', 'mod+shift+h', 'alt+left'... ('mod' is Cmd on macOS, Ctrl elsewhere)
//     when() false hides the command (palette) and ignores it (menu, keys)
//   run(id, arg)      runs a command if it is available; returns true when it ran
//   list()            the commands available now, in the order they were registered
//   keyLabel(keys)    'Ctrl K' or the macOS symbols
//
// The desktop app's menu arrives as a `teknik-command` event from the shim (window.__teknikNativeCommand). A
// handled event is marked with preventDefault(), so the shim does not run its own fallback.

const commands = new Map();
const isMac = () => {
  const n = window.teknikNative;
  if (n && n.platform) return n.platform === 'macos';
  return /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent || '');
};

export function register(def) {
  if (!def || !def.id || typeof def.run !== 'function') throw new Error('command needs an id and run()');
  commands.set(def.id, { group: 'Commands', ...def });
  return def.id;
}
export function registerAll(defs) { defs.forEach(register); }
export function get(id) { return commands.get(id) || null; }
export function available(c) { try { return !c.when || !!c.when(); } catch { return false; } }
export function list() { return [...commands.values()].filter(available); }

let lastRun = { id: null, at: 0 };
export function run(id, arg, { source = 'code' } = {}) {
  const c = commands.get(id);
  if (!c || !available(c)) return false;
  // A shortcut the native menu also catches can arrive twice (once as a key, once as a menu event): run it once.
  const now = Date.now();
  if (source !== 'code' && lastRun.id === id && now - lastRun.at < 250 && lastRun.source !== source) return true;
  lastRun = { id, at: now, source };
  try { const r = c.run(arg); if (r && typeof r.catch === 'function') r.catch((e) => console.error(e)); }
  catch (e) { console.error(e); }
  return true;
}

/* ---------- shortcuts ---------- */
const SYM = { mod: '\u2318', shift: '\u21e7', alt: '\u2325', ctrl: '\u2303' };
const NAMES = { left: 'Left', right: 'Right', up: 'Up', down: 'Down', enter: 'Enter', escape: 'Esc', comma: ',', period: '.', backquote: '`', slash: '/', space: 'Space', backspace: 'Backspace' };
export function keyLabel(keys) {
  if (!keys) return '';
  const parts = String(keys).split('+');
  const key = parts.pop();
  const k = NAMES[key] || key.toUpperCase();
  if (isMac()) return parts.map((p) => SYM[p] || p).join('') + k;
  return [...parts.map((p) => ({ mod: 'Ctrl', shift: 'Shift', alt: 'Alt', ctrl: 'Ctrl' }[p] || p)), k].join(' ');
}
function keyName(e) {
  const k = e.key;
  if (k === 'ArrowLeft') return 'left'; if (k === 'ArrowRight') return 'right'; if (k === 'ArrowUp') return 'up'; if (k === 'ArrowDown') return 'down';
  if (k === 'Enter') return 'enter'; if (k === 'Escape') return 'escape'; if (k === ',') return 'comma'; if (k === '.') return 'period';
  if (k === '`' || e.code === 'Backquote') return 'backquote'; if (k === '/') return 'slash'; if (k === ' ') return 'space';
  if (/^Key[A-Z]$/.test(e.code)) return e.code.slice(3).toLowerCase();
  if (/^Digit[0-9]$/.test(e.code)) return e.code.slice(5);
  return String(k || '').toLowerCase();
}
export function matches(e, keys) {
  if (!keys) return false;
  const parts = String(keys).split('+');
  const key = parts.pop();
  const mac = isMac();
  const want = { mod: parts.includes('mod'), shift: parts.includes('shift'), alt: parts.includes('alt'), ctrl: parts.includes('ctrl') };
  const modDown = mac ? e.metaKey : e.ctrlKey;
  const ctrlExtra = mac ? e.ctrlKey : false;
  if (modDown !== want.mod || !!e.shiftKey !== want.shift || !!e.altKey !== want.alt || ctrlExtra !== want.ctrl) return false;
  if (!mac && e.metaKey) return false;
  return keyName(e) === key;
}
// Keys that belong to text fields keep working there: only shortcuts with mod or alt fire while typing.
export function bindKeys(target = window) {
  target.addEventListener('keydown', (e) => {
    if (e.defaultPrevented || e.isComposing) return;
    const typing = e.target && (e.target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName));
    for (const c of commands.values()) {
      const all = [c.keys, ...(c.altKeys || [])].filter(Boolean);
      const hit = all.find((k) => matches(e, k));
      if (!hit) continue;
      if (typing && !/\b(mod|alt|ctrl)\b/.test(hit) && !c.inFields) continue;
      if (!available(c)) continue;
      e.preventDefault();
      run(c.id, undefined, { source: 'key' });
      return;
    }
  });
  // The desktop app's menu (and Quick ask, jump list...) asks for commands by id.
  window.addEventListener('teknik-command', (e) => {
    const id = e && e.detail && e.detail.id;
    if (typeof id === 'string' && run(id, e.detail.arg, { source: 'menu' })) e.preventDefault();
  });
}
// Fill <kbd data-keys="mod+n"></kbd> with the label for this OS.
export function labelKeys(root = document) {
  root.querySelectorAll('kbd[data-keys]').forEach((k) => { k.textContent = keyLabel(k.dataset.keys); });
}

/* ---------- right-click and small menus ---------- */
let openPop = null;
export function closeMenus() { if (openPop) { const p = openPop; openPop = null; p.node.remove(); if (p.onClose) p.onClose(); } }
document.addEventListener('mousedown', (e) => { if (openPop && !openPop.node.contains(e.target)) closeMenus(); }, true);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && openPop) { e.stopPropagation(); closeMenus(); } }, true);
window.addEventListener('blur', () => closeMenus());

// items: [{ command: 'id' } | { label, icon, keys, run, danger } | '-' ]. at: {x, y} or an element to sit under.
export function showMenu(items, at, { onClose, label = 'Menu' } = {}) {
  closeMenus();
  const node = document.createElement('div');
  node.className = 'pop ctx-menu';
  node.setAttribute('role', 'menu');
  node.setAttribute('aria-label', label);
  const rows = [];
  for (const it of items) {
    if (it === '-') { if (rows.length && node.lastChild && node.lastChild.tagName !== 'HR') node.append(document.createElement('hr')); continue; }
    if (!it) continue;
    const c = it.command ? commands.get(it.command) : null;
    if (it.command && (!c || !available(c))) continue;
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'mi' + (it.danger ? ' dg' : ''); b.setAttribute('role', 'menuitem');
    const icon = it.icon || (c && c.icon);
    b.innerHTML = icon || '';
    const t = document.createElement('span'); t.className = 'mi-l'; t.textContent = it.label || (c && (c.menuTitle || c.title)) || '';
    b.append(t);
    const keys = it.keys || (c && c.keys);
    if (keys) { const k = document.createElement('kbd'); k.textContent = keyLabel(keys); b.append(k); }
    b.addEventListener('click', () => { closeMenus(); if (c) run(c.id, it.arg, { source: 'menu' }); else if (it.run) it.run(); });
    node.append(b); rows.push(b);
  }
  if (node.lastChild && node.lastChild.tagName === 'HR') node.lastChild.remove();
  if (!rows.length) return null;
  document.body.append(node);
  const w = node.offsetWidth; const h = node.offsetHeight;
  let x; let y;
  if (at && at.getBoundingClientRect) { const r = at.getBoundingClientRect(); x = r.right - w; y = r.bottom + 4; if (y + h > innerHeight - 8) y = r.top - h - 4; }
  else { x = at.x; y = at.y; if (y + h > innerHeight - 8) y = Math.max(8, y - h); }
  node.style.left = `${Math.max(8, Math.min(x, innerWidth - w - 8))}px`;
  node.style.top = `${Math.max(8, y)}px`;
  node.addEventListener('keydown', (e) => {
    const i = rows.indexOf(document.activeElement);
    if (e.key === 'ArrowDown') { e.preventDefault(); rows[(i + 1) % rows.length].focus(); }
    if (e.key === 'ArrowUp') { e.preventDefault(); rows[(i - 1 + rows.length) % rows.length].focus(); }
  });
  openPop = { node, onClose };
  rows[0].focus({ preventScroll: true });
  return node;
}
export function contextMenu(e, items, opts) { e.preventDefault(); e.stopPropagation(); return showMenu(items, { x: e.clientX, y: e.clientY }, opts); }
