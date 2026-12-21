// File tree: lazy folders, create / rename / delete, right-click menu.
import { el, icon, dialog, toast, baseName } from './ui.js';

export class FileTree {
  constructor({ host, adapter, onOpen, onRenamed, onRemoved, decorate, moreMenu }) {
    this.host = host; this.adapter = adapter; this.onOpen = onOpen; this.onRenamed = onRenamed; this.onRemoved = onRemoved;
    this.moreMenu = moreMenu || (() => []); // RD3: the project's own items (ask about the file, the conversations that changed it)
    this.decorate = decorate || (() => null);
    this.root = null; this.expanded = new Set(); this.selected = null; this.menu = null;
    document.addEventListener('mousedown', (e) => { if (this.menu && !this.menu.contains(e.target)) this.closeMenu(); });
  }

  async setRoot(root) { this.root = root; this.expanded = new Set([root]); await this.render(); }

  async render() {
    if (!this.root) { this.host.replaceChildren(); return; }
    const list = el('ul', { class: 'tree', role: 'tree', 'aria-label': 'Files' });
    await this.renderDir(this.root, list, 0);
    this.host.replaceChildren(list);
  }

  async renderDir(dir, ul, depth) {
    let items = [];
    try { items = await this.adapter.listDir(dir); } catch (e) { ul.append(el('li', { class: 'tree-err', text: e.message || String(e) })); return; }
    for (const it of items) {
      const open = this.expanded.has(it.path);
      const row = el('div', {
        class: `tree-row${this.selected === it.path ? ' selected' : ''}`, role: 'treeitem', tabindex: '0', 'aria-expanded': it.dir ? String(open) : null,
        dataset: { path: it.path, dir: it.dir ? '1' : '' }, style: `padding-left:${8 + depth * 14}px`, title: it.path,
        onclick: () => this.activate(it), oncontextmenu: (e) => { e.preventDefault(); this.openMenu(e, it); },
        onkeydown: (e) => { if (e.key === 'Enter') this.activate(it); if (e.key === 'F2') this.rename(it); if (e.key === 'Delete') this.remove(it); },
      }, it.dir ? el('span', { class: `twisty${open ? ' open' : ''}` }, icon('chevron')) : el('span', { class: 'twisty' }), icon(it.dir ? 'folder' : 'file'), el('span', { class: 'name', text: it.name }));
      const b = this.decorate(it.path, it.dir);
      if (b) { row.classList.add(`git-${b.cls}`); row.append(el('span', { class: `git-badge ${b.cls}`, text: b.letter, title: b.title })); }
      const li = el('li', {}, row);
      ul.append(li);
      if (it.dir && open) { const sub = el('ul', { role: 'group' }); li.append(sub); await this.renderDir(it.path, sub, depth + 1); }
    }
  }

  async activate(it) {
    this.selected = it.path;
    if (it.dir) { if (this.expanded.has(it.path)) this.expanded.delete(it.path); else this.expanded.add(it.path); await this.render(); }
    else { await this.render(); this.onOpen(it.path); }
  }

  targetDir() {
    const row = this.selected && this.host.querySelector(`.tree-row[data-path="${CSS.escape(this.selected)}"]`);
    if (row && row.dataset.dir) return this.selected;
    if (this.selected && this.selected !== this.root) return this.selected.slice(0, Math.max(this.selected.lastIndexOf('/'), this.selected.lastIndexOf('\\')));
    return this.root;
  }

  async newFile(dir = this.targetDir()) {
    const name = await dialog({ title: 'New file', input: '', okText: 'Create' });
    if (!name) return;
    try { const p = await this.adapter.createFile(dir, name); this.expanded.add(dir); this.selected = p; await this.render(); this.onOpen(p); } catch (e) { toast(e.message || String(e), 'bad'); }
  }
  async newFolder(dir = this.targetDir()) {
    const name = await dialog({ title: 'New folder', input: '', okText: 'Create' });
    if (!name) return;
    try { const p = await this.adapter.createDir(dir, name); this.expanded.add(dir); this.expanded.add(p); this.selected = p; await this.render(); } catch (e) { toast(e.message || String(e), 'bad'); }
  }
  async rename(it) {
    const name = await dialog({ title: 'Rename', input: it.name, okText: 'Rename' });
    if (!name || name === it.name) return;
    try {
      const to = await this.adapter.rename(it.path, name);
      if (this.expanded.has(it.path)) { this.expanded.delete(it.path); this.expanded.add(to); }
      this.selected = to; this.onRenamed(it.path, to); await this.render();
    } catch (e) { toast(e.message || String(e), 'bad'); }
  }
  async remove(it) {
    const ok = await dialog({ title: `Delete ${it.name}?`, message: it.dir ? 'The folder and everything in it will be deleted.' : 'The file will be deleted.', okText: 'Delete', danger: true });
    if (!ok) return;
    try { await this.adapter.remove(it.path); this.onRemoved(it.path); this.selected = null; await this.render(); } catch (e) { toast(e.message || String(e), 'bad'); }
  }

  openMenu(e, it) {
    this.closeMenu(); this.selected = it.path;
    const item = (label, fn) => el('button', { class: 'menu-item', role: 'menuitem', text: label, onclick: () => { this.closeMenu(); fn(); } });
    const dir = it.dir ? it.path : it.path.slice(0, Math.max(it.path.lastIndexOf('/'), it.path.lastIndexOf('\\')));
    this.menu = el('div', { class: 'menu', role: 'menu', style: `left:${e.clientX}px;top:${e.clientY}px` },
      item('New file', () => this.newFile(dir)), item('New folder', () => this.newFolder(dir)),
      item('Rename', () => this.rename(it)), item('Delete', () => this.remove(it)));
    const more = this.moreMenu(it.path, !!it.dir);
    if (more.length) this.menu.prepend(...more.map((m) => item(m.label, m.run)), el('div', { class: 'menu-sep', role: 'separator' }));
    document.body.append(this.menu);
  }
  closeMenu() { if (this.menu) { this.menu.remove(); this.menu = null; } }
}

export class SearchPanel {
  constructor({ host, adapter, getRoot, onOpen }) {
    this.host = host; this.adapter = adapter; this.getRoot = getRoot; this.onOpen = onOpen; this.seq = 0;
    this.input = el('input', { class: 'search-input', type: 'search', placeholder: 'Search in files', 'aria-label': 'Search in files', spellcheck: 'false' });
    this.caseBox = el('input', { type: 'checkbox', 'aria-label': 'Match case' });
    this.summary = el('div', { class: 'search-summary' });
    this.results = el('div', { class: 'search-results' });
    let t = null;
    this.input.addEventListener('input', () => { clearTimeout(t); t = setTimeout(() => this.run(), 200); });
    this.input.addEventListener('keydown', (e) => { if (e.key === 'Enter') this.run(); });
    this.caseBox.addEventListener('change', () => this.run());
    host.append(el('div', { class: 'search-box' }, this.input, el('label', { class: 'search-case' }, this.caseBox, 'Match case')), this.summary, this.results);
  }
  focus(q) { if (q) this.input.value = q; this.input.focus(); this.input.select(); if (q) this.run(); }
  async run() {
    const q = this.input.value; const root = this.getRoot(); const seq = ++this.seq;
    if (!q || !root) { this.summary.textContent = ''; this.results.replaceChildren(); return; }
    const started = performance.now();
    let res = [];
    try { res = await this.adapter.search(root, q, { caseSensitive: this.caseBox.checked, max: 2000 }); } catch (e) { this.summary.textContent = e.message || String(e); return; }
    if (seq !== this.seq) return;
    const files = new Map();
    for (const r of res) { if (!files.has(r.path)) files.set(r.path, []); files.get(r.path).push(r); }
    this.summary.textContent = `${res.length}${res.length >= 2000 ? '+' : ''} results in ${files.size} files (${Math.round(performance.now() - started)} ms)`;
    const out = [];
    for (const [p, hits] of files) {
      const rel = p.startsWith(root) ? p.slice(root.length + 1) : p;
      out.push(el('div', { class: 'sr-file', text: rel, title: p }));
      for (const h of hits) {
        const i = this.caseBox.checked ? h.text.indexOf(q) : h.text.toLowerCase().indexOf(q.toLowerCase());
        const pre = h.text.slice(Math.max(0, i - 40), i).trimStart();
        out.push(el('button', { class: 'sr-hit', onclick: () => this.onOpen(p, h.line, h.col) },
          el('span', { class: 'sr-line', text: String(h.line) }), el('span', { class: 'sr-text' }, pre, el('mark', { text: h.text.slice(i, i + q.length) }), h.text.slice(i + q.length, i + q.length + 120))));
      }
    }
    this.results.replaceChildren(...out);
  }
}
