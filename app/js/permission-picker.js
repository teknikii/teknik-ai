// The permission-mode picker (docs/plans/permission-modes.md): one chip in the message box of every agent surface
// (the app's composer, the Code view's AI dock) with a menu of the five modes (name and a one-line description),
// Shift+Tab to cycle, a warning before Bypass and a badge while it is on. Same words and keys everywhere.
//
// Only imports the shared decision module (./permissions.js, a copy of packages/permissions), so the Code view's
// bundle (esbuild) and the app (plain modules) share this file. Styles: app/components.css (.pm-*).
import { MODES, MODE_INFO, BYPASS_WARNING, nextMode, normalizeMode } from './permissions.js';

function h(tag, attrs, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'text') n.textContent = v;
    else if (k === 'class') n.className = v;
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else n.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of kids.flat()) if (c !== null && c !== undefined && c !== false) n.append(c);
  return n;
}
const SVG = 'http://www.w3.org/2000/svg';
function icon(d) {
  const s = document.createElementNS(SVG, 'svg'); s.setAttribute('viewBox', '0 0 24 24'); s.setAttribute('aria-hidden', 'true');
  const p = document.createElementNS(SVG, 'path'); p.setAttribute('d', d); s.append(p); return s;
}
const ICONS = {
  ask: 'M12 3l7 3v5c0 4.5-3 8.3-7 9.5C8 19.3 5 15.5 5 11V6l7-3z',
  edits: 'M4 20h4L19 9l-4-4L4 16v4zM14 6l4 4',
  auto: 'M13 3L5 13h6l-1 8 8-10h-6l1-8z',
  plan: 'M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01',
  bypass: 'M12 4l9 16H3L12 4zM12 10v4M12 17h.01',
};
const CHEV = 'M8 10l4 4 4-4';

// What the hint under the message box says for each mode.
export const HINTS = {
  ask: 'Ask: the AI asks before it changes files or runs a command you have not allowed. It can make mistakes.',
  edits: 'Accept edits: the AI changes project files without asking and asks before commands. It can make mistakes.',
  auto: 'Auto: the AI does safe steps on its own and asks before risky ones. It can make mistakes.',
  plan: 'Plan: the AI reads and plans. Nothing changes until you approve the plan.',
  bypass: 'Bypass is on: the AI does everything without asking, except passwords, cards and payments.',
};

// The warning before Bypass, as a modal dialog. Resolves true when the owner turns it on.
let dialog = null;
export function confirmBypass() {
  return new Promise((resolve) => {
    if (dialog) dialog.remove();
    const done = (ok) => { if (dialog.open && dialog.close) dialog.close(); dialog.remove(); dialog = null; resolve(ok); };
    const on = h('button', { type: 'button', class: 'btn btn-sm danger pm-warn-on', onclick: () => done(true) }, 'Turn on Bypass');
    const cancel = h('button', { type: 'button', class: 'btn btn-sm pm-warn-cancel', onclick: () => done(false) }, 'Cancel');
    dialog = h('dialog', { class: 'pm-warn', 'aria-labelledby': 'pm-warn-title', 'data-testid': 'bypass-warning' },
      h('div', { class: 'pm-warn-head' }, icon(ICONS.bypass), h('h2', { id: 'pm-warn-title', text: 'Turn on Bypass?' })),
      h('p', { text: BYPASS_WARNING }),
      h('div', { class: 'pm-warn-actions' }, cancel, on));
    dialog.addEventListener('cancel', (e) => { e.preventDefault(); done(false); });
    document.body.append(dialog);
    if (dialog.showModal) dialog.showModal(); else dialog.setAttribute('open', '');
    cancel.focus();
  });
}

/**
 * permissionPicker({ getMode, setMode, canBypass, acceptBypass, onChange, placement, id })
 * - getMode() -> the current mode id.
 * - setMode(mode) -> may return a promise; throws to keep the old mode (the chip shows the new one only after it).
 * - canBypass() -> true once the owner has accepted the Bypass warning (Shift+Tab then cycles into Bypass).
 * - acceptBypass() -> remember that the owner accepted it (may return a promise).
 * - placement: 'up' (default, a menu above the chip) or 'down'.
 * Returns { node, render(), open(), close(), cycle(), bindShortcut(el), choose(mode) }.
 */
export function permissionPicker(opts = {}) {
  const getMode = () => normalizeMode(opts.getMode && opts.getMode()) || 'auto';
  const canBypass = () => !!(opts.canBypass && opts.canBypass());
  const label = h('span', { class: 'pm-label' });
  const ico = h('span', { class: 'pm-ico', 'aria-hidden': 'true' });
  const chip = h('button', { type: 'button', class: 'pm-chip', 'aria-haspopup': 'menu', 'aria-expanded': 'false', 'data-testid': 'permission-chip' }, ico, label, icon(CHEV));
  const items = MODES.map((m) => h('button', { type: 'button', role: 'menuitemradio', class: `mi pm-item pm-item-${m}`, 'data-mode': m, 'aria-checked': 'false' },
    icon(ICONS[m]), h('span', { class: 'mi-t' }, h('b', { text: MODE_INFO[m].label }), h('span', { class: 'd', text: MODE_INFO[m].description }))));
  const hintRow = h('p', { class: 'pm-keys', text: 'Shift+Tab switches mode' });
  const menu = h('div', { class: `pop pm-menu${opts.placement === 'down' ? ' down' : ''}`, role: 'menu', 'aria-label': 'Permission mode', hidden: true }, items, hintRow);
  const node = h('div', { class: 'pm', 'data-testid': 'permission-picker' }, chip, menu);

  function render() {
    const m = getMode();
    label.textContent = m === 'bypass' ? 'Bypass on' : MODE_INFO[m].label;
    ico.replaceChildren(icon(ICONS[m]));
    chip.dataset.mode = m;
    chip.classList.toggle('bypass', m === 'bypass');
    chip.title = `Permission mode: ${MODE_INFO[m].label}. ${MODE_INFO[m].description}. Shift+Tab switches.`;
    chip.setAttribute('aria-label', `Permission mode: ${MODE_INFO[m].label}`);
    for (const b of items) b.setAttribute('aria-checked', String(b.dataset.mode === m));
    if (opts.onChange) opts.onChange(m);
  }
  function open() {
    menu.hidden = false; chip.setAttribute('aria-expanded', 'true');
    (items.find((b) => b.getAttribute('aria-checked') === 'true') || items[0]).focus();
  }
  function close(focusChip) { menu.hidden = true; chip.setAttribute('aria-expanded', 'false'); if (focusChip) chip.focus(); }

  const warn = confirmBypass;

  async function choose(mode) {
    const m = normalizeMode(mode);
    if (!m) return false;
    if (m === 'bypass' && !canBypass()) {
      if (!(await warn())) return false;
      if (opts.acceptBypass) await opts.acceptBypass();
    }
    try { await opts.setMode(m); } catch { render(); return false; }
    render();
    return true;
  }
  // Shift+Tab: the next mode. Bypass joins the cycle only after its warning was accepted once.
  function cycle() { return choose(nextMode(getMode(), { bypass: canBypass() })); }
  function bindShortcut(el) {
    el.addEventListener('keydown', (e) => {
      if (e.key === 'Tab' && e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey && !e.isComposing) { e.preventDefault(); cycle(); }
    });
  }

  chip.addEventListener('click', (e) => { e.stopPropagation(); if (menu.hidden) open(); else close(); });
  for (const b of items) b.addEventListener('click', () => { close(true); choose(b.dataset.mode); });
  menu.addEventListener('keydown', (e) => {
    const i = items.indexOf(document.activeElement);
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); items[(i + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length].focus(); }
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(true); }
    if (e.key === 'Tab') close();
  });
  document.addEventListener('mousedown', (e) => { if (!menu.hidden && !node.contains(e.target)) close(); });
  render();
  return { node, chip, menu, render, open, close, cycle, choose, bindShortcut, warn };
}

/**
 * planBar({ onApprove }) - shown in Plan mode once the AI has answered: approve the plan and pick the mode to work
 * in (Auto unless changed). onApprove(mode) may return a promise. Returns { node, show(on) }.
 */
export function planBar({ onApprove }) {
  const select = h('select', { 'aria-label': 'Mode after the plan', 'data-testid': 'plan-mode' },
    ['auto', 'edits', 'ask'].map((m) => h('option', { value: m, text: MODE_INFO[m].label })));
  const btn = h('button', { type: 'button', 'data-testid': 'approve-plan' }, 'Approve plan');
  const node = h('div', { class: 'pm-plan', role: 'group', 'aria-label': 'Approve the plan', hidden: true },
    h('span', { text: 'Happy with the plan? Approve it and the AI starts making the changes.' }), h('label', { class: 'pm-plan-l' }, 'Then work in ', select), btn);
  btn.addEventListener('click', async () => {
    btn.disabled = true;
    try { await onApprove(select.value); } finally { btn.disabled = false; }
  });
  return { node, select, button: btn, show(on) { node.hidden = !on; if (!on) select.value = 'auto'; } };
}
