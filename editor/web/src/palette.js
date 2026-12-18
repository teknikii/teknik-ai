// Command palette (Ctrl+Shift+P), quick open (Ctrl+P) and the keyboard shortcuts list.
// Every command lives in ONE registry: {id, title, keys?, when?(), run()}; shortcuts and the palette read it.
import { el } from './ui.js';

export const isMac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent || '');
export const keyLabel = (k) => (isMac ? k.replace(/Ctrl\+/g, 'Cmd+') : k);

// Simple fuzzy match: all query chars in order; score favours consecutive runs and matches in the base name.
export function fuzzy(query, text) {
  const q = query.toLowerCase(); const t = text.toLowerCase();
  if (!q) return { score: 0, hits: [] };
  let ti = 0; let score = 0; let run = 0; const hits = [];
  const baseStart = Math.max(t.lastIndexOf('/'), t.lastIndexOf('\\')) + 1;
  for (const ch of q) {
    const i = t.indexOf(ch, ti);
    if (i < 0) return null;
    run = i === ti ? run + 1 : 0;
    score += 1 + run * 2 + (i >= baseStart ? 2 : 0) + (i === 0 || /[\/\\._ -]/.test(t[i - 1]) ? 3 : 0);
    hits.push(i); ti = i + 1;
  }
  return { score: score - t.length * 0.01, hits };
}

function highlight(text, hits) {
  const set = new Set(hits); const frag = [];
  for (let i = 0; i < text.length; i++) frag.push(set.has(i) ? el('mark', { text: text[i] }) : text[i]);
  return frag;
}

// A generic picker: items [{label, detail?, keys?, run}] filtered by a fuzzy query.
export function picker({ placeholder, items, onPick, empty = 'No matches' }) {
  const input = el('input', { class: 'pal-input', type: 'text', placeholder, spellcheck: 'false', 'aria-label': placeholder });
  const list = el('div', { class: 'pal-list', role: 'listbox' });
  let shown = []; let sel = 0;
  const overlay = el('div', { class: 'pal-overlay', role: 'dialog', 'aria-modal': 'true', 'aria-label': placeholder, onmousedown: (e) => { if (e.target === overlay) close(); } },
    el('div', { class: 'pal' }, input, list));
  const close = () => overlay.remove();
  const pick = (it) => { close(); if (it) onPick(it); };
  function render() {
    const q = input.value.trim();
    shown = (q ? items.map((it) => ({ it, m: fuzzy(q, it.label) })).filter((x) => x.m).sort((a, b) => b.m.score - a.m.score) : items.map((it) => ({ it, m: null }))).slice(0, 200);
    sel = Math.min(sel, Math.max(0, shown.length - 1));
    list.replaceChildren(...(shown.length ? shown.map(({ it, m }, i) => el('div', { class: `pal-item${i === sel ? ' sel' : ''}`, role: 'option', 'aria-selected': String(i === sel),
      onmousedown: (e) => { e.preventDefault(); pick(it); }, onmousemove: () => { if (sel !== i) { sel = i; render(); } } },
      el('span', { class: 'pal-label' }, ...(m ? highlight(it.label, m.hits) : [it.label])),
      it.detail ? el('span', { class: 'pal-detail', text: it.detail }) : null,
      it.keys ? el('kbd', { text: keyLabel(it.keys) }) : null)) : [el('div', { class: 'pal-empty', text: empty })]));
    const cur = list.children[sel]; if (cur && cur.scrollIntoView) cur.scrollIntoView({ block: 'nearest' });
  }
  input.addEventListener('input', () => { sel = 0; render(); });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); sel = Math.min(sel + 1, shown.length - 1); render(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); sel = Math.max(sel - 1, 0); render(); }
    else if (e.key === 'Enter') { e.preventDefault(); pick(shown[sel] && shown[sel].it); }
    else if (e.key === 'Escape') { e.preventDefault(); close(); }
  });
  document.body.append(overlay); render(); input.focus();
  return { close, input };
}

export function commandPalette(commands) {
  const items = commands.filter((c) => !c.when || c.when()).map((c) => ({ label: c.title, keys: c.keys, run: c.run }));
  return picker({ placeholder: 'Type a command', items, onPick: (it) => it.run() });
}

// Walk the project for quick open (skips heavy folders), capped.
export async function listProjectFiles(adapter, root, { max = 20000 } = {}) {
  const SKIP = new Set(['.git', 'node_modules', 'target', 'dist', 'build', '.next', '.venv', '__pycache__']);
  const out = []; const queue = [root];
  while (queue.length && out.length < max) {
    const dir = queue.shift();
    let items = []; try { items = await adapter.listDir(dir); } catch { continue; }
    for (const it of items) { if (it.dir) { if (!SKIP.has(it.name)) queue.push(it.path); } else out.push(it.path); if (out.length >= max) break; }
  }
  return out;
}

export function shortcutsDialog(commands) {
  const rows = commands.filter((c) => c.keys).map((c) => [el('dt', {}, el('kbd', { text: keyLabel(c.keys) })), el('dd', { text: c.title })]).flat();
  const overlay = el('div', { class: 'dlg-overlay', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Keyboard shortcuts', onmousedown: (e) => { if (e.target === overlay) overlay.remove(); } },
    el('div', { class: 'dlg shortcuts' }, el('h3', { text: 'Keyboard shortcuts' }),
      el('dl', { class: 'keys' }, ...rows,
        el('dt', {}, el('kbd', { text: keyLabel('Ctrl+F') })), el('dd', { text: 'Find in file' }),
        el('dt', {}, el('kbd', { text: keyLabel('Ctrl+Z') })), el('dd', { text: 'Undo' }),
        el('dt', {}, el('kbd', { text: keyLabel('Ctrl+Shift+Z') })), el('dd', { text: 'Redo' }),
        el('dt', {}, el('kbd', { text: keyLabel('Ctrl+/') })), el('dd', { text: 'Toggle comment' }),
        el('dt', {}, el('kbd', { text: 'F12' })), el('dd', { text: 'Go to definition (language server)' }),
        el('dt', {}, el('kbd', { text: 'F2' })), el('dd', { text: 'Rename symbol (language server)' })),
      el('div', { class: 'dlg-actions' }, el('button', { class: 'btn primary', text: 'Close', onclick: () => overlay.remove() }))));
  overlay.addEventListener('keydown', (e) => { if (e.key === 'Escape') overlay.remove(); });
  document.body.append(overlay); overlay.querySelector('button').focus();
}
