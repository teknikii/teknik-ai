// Search everything (Ctrl/Cmd+K): one list over commands, conversations (titles here, contents from the server) and
// projects. Filters: All, Commands, Conversations, Projects; Tab moves between them; ">" shows commands only.
// Ideas from desktop/code/src/palette.js (the same fuzzy match), reading the app's one command registry.
import { el, ICONS } from './render.js';
import * as commands from './commands.js';

export function fuzzy(query, text) {
  const q = String(query).toLowerCase(); const t = String(text).toLowerCase();
  if (!q) return { score: 0, hits: [] };
  const at = t.indexOf(q);
  if (at >= 0) return { score: 100 - at + (at === 0 || /[\s/._-]/.test(t[at - 1]) ? 20 : 0) - t.length * 0.01, hits: [...q].map((_, i) => at + i) };
  let ti = 0; let score = 0; let run = 0; const hits = [];
  for (const ch of q) {
    if (ch === ' ') continue;
    const i = t.indexOf(ch, ti);
    if (i < 0) return null;
    run = i === ti ? run + 1 : 0;
    score += 1 + run * 2 + (i === 0 || /[\s/._-]/.test(t[i - 1]) ? 3 : 0);
    hits.push(i); ti = i + 1;
  }
  return { score: score - t.length * 0.01, hits };
}
function marked(text, hits) {
  if (!hits || !hits.length) return [text];
  const set = new Set(hits); const out = []; let buf = ''; let on = false;
  for (let i = 0; i < text.length; i++) {
    const h = set.has(i);
    if (h !== on && buf) { out.push(on ? el('mark', { text: buf }) : buf); buf = ''; }
    on = h; buf += text[i];
  }
  if (buf) out.push(on ? el('mark', { text: buf }) : buf);
  return out;
}

const FILTERS = [['all', 'All'], ['commands', 'Commands'], ['conversations', 'Conversations'], ['projects', 'Projects']];

// ctx: { conversations(): [{id,title,source,mode,project_id}], projects(): [{id,name,detail,open()}],
//        searchServer(q): Promise<[conv]>, openConversation(id), describe(conv): string }
export function createPalette(ctx) {
  const root = document.getElementById('palette');
  const scrim = document.getElementById('palette-scrim');
  let filter = 'all'; let shown = []; let sel = 0; let remote = []; let remoteFor = ''; let timer = null; let lastFocus = null;

  const input = el('input', { id: 'palette-input', type: 'text', placeholder: 'Search conversations, projects and commands', spellcheck: 'false', autocomplete: 'off', 'aria-label': 'Search everything', 'aria-controls': 'palette-list' });
  const chips = el('div', { class: 'pal-filters', role: 'tablist' });
  const list = el('div', { class: 'pal-list', id: 'palette-list', role: 'listbox' });
  const foot = el('div', { class: 'pal-foot' },
    el('span', {}, el('kbd', { text: 'Up' }), el('kbd', { text: 'Down' }), ' move'),
    el('span', {}, el('kbd', { text: 'Enter' }), ' open'),
    el('span', {}, el('kbd', { text: 'Tab' }), ' next filter'),
    el('span', { class: 'r' }, 'Type ', el('kbd', { text: '>' }), ' for commands only'));
  root.replaceChildren(el('div', { class: 'pal-in' }, el('span', { class: 'pal-ico', html: ICONS.search }), input, chips), list, foot);

  function renderChips() {
    chips.replaceChildren(...FILTERS.map(([id, label]) => el('button', { type: 'button', role: 'tab', class: 'pal-chip', 'aria-selected': String(filter === id), 'data-filter': id, text: label,
      onmousedown: (e) => { e.preventDefault(); filter = id; sel = 0; render(); } })));
  }

  function items(q) {
    const cmdOnly = q.startsWith('>');
    const query = (cmdOnly ? q.slice(1) : q).trim();
    const f = cmdOnly ? 'commands' : filter;
    const groups = [];
    const score = (text) => (query ? fuzzy(query, text) : { score: 0, hits: [] });
    if (f === 'all' || f === 'conversations') {
      const seen = new Set(); const rows = [];
      for (const c of ctx.conversations()) {
        const m = score(c.title || 'New conversation');
        if (!m) continue;
        seen.add(c.id); rows.push({ kind: 'conv', c, m, score: m.score });
      }
      if (query && remoteFor === query) for (const c of remote) if (!seen.has(c.id)) rows.push({ kind: 'conv', c, m: { hits: [] }, score: -1, inText: true });
      rows.sort((a, b) => b.score - a.score);
      if (rows.length) groups.push(['Conversations', rows.slice(0, query ? 8 : 5)]);
    }
    if (f === 'all' || f === 'projects') {
      const rows = [];
      for (const p of ctx.projects()) { const m = score(p.name); if (m) rows.push({ kind: 'proj', p, m, score: m.score }); }
      rows.sort((a, b) => b.score - a.score);
      if (rows.length) groups.push(['Projects', rows.slice(0, query ? 8 : 4)]);
    }
    if (f === 'all' || f === 'commands') {
      const rows = [];
      for (const c of commands.list()) {
        if (c.palette === false) continue;
        const m = score(c.title + (c.aliases ? ` ${c.aliases}` : ''));
        if (m) rows.push({ kind: 'cmd', c, m: query && fuzzy(query, c.title) ? fuzzy(query, c.title) : { hits: [] }, score: m.score });
      }
      if (query) rows.sort((a, b) => b.score - a.score);
      if (rows.length) groups.push(['Commands', rows.slice(0, query || f === 'commands' ? 40 : 6)]);
    }
    return groups;
  }

  function rowNode(r, i) {
    const hl = i === sel;
    const attrs = { class: 'po' + (hl ? ' hl' : ''), role: 'option', 'aria-selected': String(hl), 'data-kind': r.kind,
      onmousedown: (e) => { e.preventDefault(); pick(r); }, onmousemove: () => { if (sel !== i) { sel = i; render(false); } } };
    if (r.kind === 'conv') {
      const c = r.c;
      const icon = c.source === 'editor' ? ICONS.code : c.source === 'cli' ? ICONS.terminal : c.mode === 'cowork' ? ICONS.hand : ICONS.chat;
      return el('div', attrs, el('span', { class: 'po-i', html: icon }), el('span', { class: 'po-t' }, ...marked(c.title || 'New conversation', r.m.hits)),
        el('span', { class: 'd', text: r.inText ? 'Found in the conversation' : (ctx.describe ? ctx.describe(c) : '') }), hl ? el('kbd', { class: 'm', text: 'Enter' }) : null);
    }
    if (r.kind === 'proj') {
      return el('div', attrs, el('span', { class: 'po-i', html: ICONS.folder }), el('span', { class: 'po-t' }, ...marked(r.p.name, r.m.hits)),
        r.p.detail ? el('span', { class: 'd', text: r.p.detail }) : null, el('span', { class: 'm', text: r.p.kind || '' }));
    }
    const c = r.c;
    return el('div', attrs, el('span', { class: 'po-i', html: c.icon || ICONS.sparkle }), el('span', { class: 'po-t' }, ...marked(c.title, r.m.hits)),
      c.hint ? el('span', { class: 'd', text: c.hint }) : null, c.keys ? el('kbd', { class: 'm', text: commands.keyLabel(c.keys) }) : null);
  }

  function render(scroll = true) {
    renderChips();
    const groups = items(input.value);
    shown = groups.flatMap(([, rows]) => rows);
    sel = Math.min(sel, Math.max(0, shown.length - 1));
    let i = 0;
    const kids = [];
    for (const [title, rows] of groups) {
      kids.push(el('div', { class: 'pgh', text: title }));
      for (const r of rows) kids.push(rowNode(r, i++));
    }
    if (!shown.length) kids.push(el('div', { class: 'pal-empty', text: input.value.trim() ? 'Nothing matches. Try other words.' : 'Nothing here yet.' }));
    list.replaceChildren(...kids);
    if (scroll) { const cur = list.querySelector('.po.hl'); if (cur && cur.scrollIntoView) cur.scrollIntoView({ block: 'nearest' }); }
  }

  function searchServer() {
    const q = input.value.replace(/^>/, '').trim();
    clearTimeout(timer);
    if (!q || input.value.startsWith('>') || q.length < 2 || !ctx.searchServer) return;
    timer = setTimeout(async () => {
      try { const r = await ctx.searchServer(q); if (input.value.trim() === q) { remote = r || []; remoteFor = q; render(false); } } catch { /* offline: titles only */ }
    }, 220);
  }

  function pick(r) {
    if (!r) return;
    close();
    if (r.kind === 'conv') ctx.openConversation(r.c.id);
    else if (r.kind === 'proj') r.p.open();
    else commands.run(r.c.id, undefined, { source: 'palette' });
  }

  input.addEventListener('input', () => { sel = 0; render(); searchServer(); });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); sel = Math.min(sel + 1, shown.length - 1); render(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); sel = Math.max(sel - 1, 0); render(); }
    else if (e.key === 'Enter') { e.preventDefault(); pick(shown[sel]); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); }
    else if (e.key === 'Tab') {
      e.preventDefault();
      const i = FILTERS.findIndex(([id]) => id === filter);
      filter = FILTERS[(i + (e.shiftKey ? FILTERS.length - 1 : 1)) % FILTERS.length][0];
      sel = 0; render();
    }
  });
  scrim.addEventListener('mousedown', () => close());

  function open({ filter: f = 'all', text = '' } = {}) {
    if (!root.hidden) { input.focus(); input.select(); return; }
    lastFocus = document.activeElement;
    filter = f; sel = 0; remote = []; remoteFor = '';
    input.value = text;
    root.hidden = false; scrim.hidden = false;
    document.body.classList.add('pal-open');
    render(); input.focus(); searchServer();
  }
  function close() {
    if (root.hidden) return;
    root.hidden = true; scrim.hidden = true;
    document.body.classList.remove('pal-open');
    clearTimeout(timer);
    if (lastFocus && lastFocus.focus && document.contains(lastFocus)) lastFocus.focus({ preventScroll: true });
  }
  return { open, close, isOpen: () => !root.hidden };
}
