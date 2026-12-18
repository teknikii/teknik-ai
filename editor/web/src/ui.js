// Tiny DOM helpers and dialogs (window.prompt/confirm are not reliable inside native webviews).
export function el(tag, attrs = {}, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') n.className = v; else if (k === 'text') n.textContent = v;
    else if (k.startsWith('on') && typeof v === 'function') n.addEventListener(k.slice(2), v);
    else if (k === 'dataset') Object.assign(n.dataset, v); else n.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids.flat()) if (k !== null && k !== undefined && k !== false) n.append(k.nodeType ? k : document.createTextNode(String(k)));
  return n;
}

export function icon(name) {
  const P = {
    file: 'M6 2h8l4 4v16H6z M14 2v4h4', folder: 'M3 6h6l2 2h10v11H3z', search: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14z M20 20l-4-4',
    terminal: 'M4 5h16v14H4z M7 9l3 3-3 3 M12 15h5', ai: 'M12 3l2.5 5.5L20 11l-5.5 2.5L12 19l-2.5-5.5L4 11l5.5-2.5z',
    gear: 'M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z M19 12l2-1-1-3-2 .5-1.5-1.5.5-2-3-1-1 2h-2l-1-2-3 1 .5 2L6 8.5 4 8l-1 3 2 1v1l-2 1 1 3 2-.5 1.5 1.5-.5 2 3 1 1-2h2l1 2 3-1-.5-2 1.5-1.5 2 .5 1-3-2-1z',
    plus: 'M12 5v14 M5 12h14', x: 'M6 6l12 12 M18 6L6 18', chevron: 'M9 6l6 6-6 6', newfolder: 'M3 6h6l2 2h10v11H3z M12 11v5 M9.5 13.5h5',
    branch: 'M6 4v12 M6 16a2 2 0 1 0 0 4 2 2 0 0 0 0-4z M18 6a2 2 0 1 0 0 4 2 2 0 0 0 0-4z M18 10c0 4-6 3-12 6', minus: 'M5 12h14', command: 'M9 6a3 3 0 1 0-3 3h12a3 3 0 1 0-3-3v12a3 3 0 1 0 3-3H6a3 3 0 1 0 3 3z',
    open: 'M3 6h6l2 2h10v11H3z', send: 'M4 12l16-8-6 16-2-6z', stop: 'M7 7h10v10H7z', refresh: 'M20 12a8 8 0 1 1-2.3-5.7 M20 4v5h-5',
  };
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('class', 'ico'); svg.setAttribute('aria-hidden', 'true');
  const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  p.setAttribute('d', P[name] || P.file); svg.append(p);
  return svg;
}

export function dialog({ title, message, input, okText = 'OK', cancelText = 'Cancel', danger = false }) {
  return new Promise((resolve) => {
    const field = input !== undefined ? el('input', { class: 'dlg-input', type: 'text', value: input, spellcheck: 'false', 'aria-label': title }) : null;
    const close = (v) => { overlay.remove(); resolve(v); };
    const ok = el('button', { class: danger ? 'btn danger' : 'btn primary', text: okText, onclick: () => close(field ? field.value.trim() : true) });
    const overlay = el('div', { class: 'dlg-overlay', role: 'dialog', 'aria-modal': 'true', onmousedown: (e) => { if (e.target === overlay) close(field ? null : false); } },
      el('div', { class: 'dlg' }, el('h3', { text: title }), message ? el('p', { text: message }) : null, field,
        el('div', { class: 'dlg-actions' }, el('button', { class: 'btn', text: cancelText, onclick: () => close(field ? null : false) }), ok)));
    overlay.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(field ? null : false); if (e.key === 'Enter') ok.click(); });
    document.body.append(overlay);
    (field || ok).focus(); if (field) field.select();
  });
}

export function toast(text, kind = '') {
  const t = el('div', { class: `toast ${kind}`, role: 'status', text });
  document.body.append(t); setTimeout(() => t.classList.add('show'), 10);
  setTimeout(() => { t.classList.remove('show'); setTimeout(() => t.remove(), 300); }, 2600);
}

export const relPath = (root, p) => (root && p.startsWith(root) ? p.slice(root.length).replace(/^[\\/]/, '') : p);
export const baseName = (p) => String(p).split(/[\\/]/).pop();
export const dirName = (p) => { const s = String(p); const i = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\')); return i > 0 ? s.slice(0, i) : s; };
