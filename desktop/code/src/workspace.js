// The page's two views and the Code layout. Chat: the project conversation fills the page. Code: the files dock on
// the left (the project sidebar's Files, Search and Changes), two editor groups side by side, the terminal dock under
// them and the conversation as the AI dock on the right. Ctrl+E (Cmd+E) swaps the views; Ctrl+B, Ctrl+` and Ctrl+L
// show or hide the docks; dock sizes and the split are dragged and remembered per project (localStorage).
//
// Editor groups: each has its own tabs. Group 1 is the main EditorManager (AI reviews, diffs, the language server);
// group 2 has its own EditorManager for files moved or opened there. Other tabs (History, a commit's changes) are
// views that live in either group. A file is open in one group at a time; moving it carries its unsaved text.
import { el, icon, toast, relPath, baseName } from './ui.js';

const KEY = (id) => `teknik.code.layout:${id}`;
const DEFAULTS = { mode: null, left: true, right: true, bottom: false, leftW: 264, rightW: 380, bottomH: 220, ratio: 50 };
const LIMITS = { leftW: [160, 520], rightW: [280, 720], bottomH: [96, 900], ratio: [20, 80] };
const clamp = (v, [a, b]) => Math.min(b, Math.max(a, Math.round(v)));
const $ = (id) => document.getElementById(id);
const narrow = () => matchMedia('(max-width: 700px)').matches;

export class Workspace {
  // ctx: { editor, editor2, adapter, getRoot, onMode(mode), onDocks(), onFocus(), toggleTerminal(on), showSide(), focusAi() }
  constructor(ctx) {
    this.ctx = ctx;
    this.state = { ...DEFAULTS };
    this.id = null;
    this.mode = 'chat';
    this.views = new Map(); // id -> { title, icon, node, onShow }
    this.groups = [1, 2].map((n) => ({ n, mgr: n === 1 ? ctx.editor : ctx.editor2, order: [], active: null,
      root: $(`group-${n}`), tabs: $(n === 1 ? 'tabs' : 'tabs-2'), crumbs: $(`gcrumbs-${n}`), view: $(`gview-${n}`), wrap: $(`wrap-${n}`),
      empty: $(n === 1 ? 'editor-empty' : 'editor-empty-2') }));
    this.focused = this.groups[0];
    this.split = false;
    for (const g of this.groups) {
      g.root.addEventListener('pointerdown', () => this.focus(g), true);
      g.root.addEventListener('focusin', () => this.focus(g));
      this.dropTarget(g);
    }
    $('split-right').append(icon('split')); $('split-right').addEventListener('click', () => this.splitRight());
    $('g1-move').append(icon('arrowright')); $('g1-move').addEventListener('click', () => this.moveActive(this.groups[0]));
    $('g2-move').append(icon('chevleft')); $('g2-move').addEventListener('click', () => this.moveActive(this.groups[1]));
    $('group-close').append(icon('x')); $('group-close').addEventListener('click', () => this.unsplit());
    // The switch: a tablist (arrow keys move between Chat and Code), Ctrl+E from anywhere.
    for (const b of document.querySelectorAll('.mode-tab')) {
      b.addEventListener('click', () => this.setMode(b.dataset.mode, { focus: true }));
      b.addEventListener('keydown', (e) => {
        if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
        e.preventDefault();
        const to = e.key === 'Home' ? 'chat' : e.key === 'End' ? 'code' : b.dataset.mode === 'chat' ? 'code' : 'chat';
        this.setMode(to); $(`mode-${to}`).focus();
      });
    }
    $('dock-open-chat').addEventListener('click', () => this.setMode('chat', { focus: true }));
    $('dock-left').append(icon('dockleft')); $('dock-left').addEventListener('click', () => this.toggleDock('left'));
    $('btn-terminal').append(icon('dockbottom'));
    $('dock-right').append(icon('dockright')); $('dock-right').addEventListener('click', () => this.toggleDock('right'));
    this.resizer($('rsz-left'), 'leftW', (dx) => this.state.leftW + dx, 16);
    this.resizer($('rsz-right'), 'rightW', (dx) => this.state.rightW - dx, -16);
    this.resizer($('rsz-bottom'), 'bottomH', (dx, dy) => this.state.bottomH - dy, -16, true);
    this.resizer($('gsplit'), 'ratio', (dx) => this.state.ratio + (dx / Math.max(1, $('groups').clientWidth)) * 100, 32);
    this.applyLayout();
    this.paintMode();
  }

  /* ---------- per project ---------- */

  // A folder was opened: its own layout (or the defaults: Code on a wide window, Chat on a narrow one).
  load(root) {
    const a = this.ctx.adapter;
    this.id = `${a.kind}:${a.remote || a.computer || ''}:${root}`;
    let saved = null;
    try { saved = JSON.parse(localStorage.getItem(KEY(this.id)) || 'null'); } catch { saved = null; }
    const s = { ...DEFAULTS, ...(saved && typeof saved === 'object' ? saved : {}) };
    for (const k of Object.keys(LIMITS)) s[k] = clamp(Number(s[k]) || DEFAULTS[k], LIMITS[k]);
    for (const k of ['left', 'right', 'bottom']) s[k] = s[k] !== false && s[k] !== 0 ? !!s[k] : false;
    if (s.mode !== 'code' && s.mode !== 'chat') s.mode = innerWidth > 900 ? 'code' : 'chat';
    this.state = s;
    this.applyLayout();
    this.setMode(s.mode, { save: false });
    if (s.bottom) this.ctx.toggleTerminal(true, { keepMode: true }); // the terminal dock comes back, in Chat too
  }
  save() {
    if (!this.id) return;
    try { localStorage.setItem(KEY(this.id), JSON.stringify(this.state)); } catch { /* storage full or off: the layout is not remembered */ }
  }

  /* ---------- Chat | Code ---------- */

  setMode(mode, { focus = false, save = true } = {}) {
    if (mode !== 'code' && mode !== 'chat') return;
    const changed = mode !== this.mode;
    this.mode = mode;
    if (save && document.body.classList.contains('has-folder')) { this.state.mode = mode; this.save(); }
    this.paintMode();
    if (changed) this.ctx.onMode(mode);
    if (mode === 'code') requestAnimationFrame(() => { for (const g of this.groups) g.mgr.view.requestMeasure(); });
    if (focus) {
      if (mode === 'chat') this.ctx.focusAi();
      else { const g = this.focused; if (g.active && g.active.startsWith('f:') && g.mgr.view) g.mgr.view.focus(); }
    }
  }
  toggleMode() { this.setMode(this.mode === 'code' ? 'chat' : 'code', { focus: true }); }
  paintMode() {
    const code = this.mode === 'code';
    document.body.dataset.mode = this.mode;
    $('split').dataset.editor = code ? '1' : '0';
    document.body.classList.toggle('editor-open', code);
    for (const b of document.querySelectorAll('.mode-tab')) {
      const on = b.dataset.mode === this.mode;
      b.setAttribute('aria-selected', String(on)); b.tabIndex = on ? 0 : -1;
    }
  }

  /* ---------- docks ---------- */

  applyLayout() {
    const s = this.state; const b = document.body;
    b.dataset.dockLeft = s.left ? '1' : '0'; b.dataset.dockRight = s.right ? '1' : '0';
    b.style.setProperty('--dock-left-w', `${s.leftW}px`); b.style.setProperty('--dock-right-w', `${s.rightW}px`); b.style.setProperty('--dock-bottom-h', `${s.bottomH}px`);
    $('groups').style.setProperty('--g1', String(s.ratio));
    $('dock-left').setAttribute('aria-pressed', String(s.left));
    $('dock-right').setAttribute('aria-pressed', String(s.right));
    $('btn-terminal').setAttribute('aria-pressed', String(!$('terminal-panel').hidden));
  }
  // left and right; the bottom dock is the terminal (main.js toggleTerminal tells us with bottomShown).
  toggleDock(which, force) {
    if (which === 'bottom') { this.ctx.toggleTerminal(force); return; }
    if (this.mode !== 'code') this.setMode('code');
    if (which === 'left' && narrow()) { this.ctx.toggleDrawer(force); return; }
    const on = force !== undefined ? !!force : !this.state[which];
    this.state[which] = on; this.save(); this.applyLayout(); this.ctx.onDocks();
    if (which === 'right' && on) this.ctx.focusAi();
  }
  focusEditor() { const g = this.focused; if (g && g.active && g.active.startsWith('f:') && g.mgr.view) g.mgr.view.focus(); }
  dockShown(which) { return this.mode === 'code' && !!this.state[which]; }
  bottomShown(on) { if (this.state.bottom !== on) { this.state.bottom = on; this.save(); } this.applyLayout(); }

  // Drag (or arrow keys on the focused handle) to resize; `calc(dx, dy)` gives the new value from the start value.
  resizer(handle, key, calc, keyStep, vertical = false) {
    handle.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      const start = { ...this.state }; const x0 = e.clientX; const y0 = e.clientY;
      handle.setPointerCapture(e.pointerId); document.body.classList.add('resizing', vertical ? 'resizing-y' : 'resizing-x');
      const move = (ev) => { const saved = this.state; this.state = start; const v = calc(ev.clientX - x0, ev.clientY - y0); this.state = saved; this.state[key] = clamp(v, LIMITS[key]); this.applyLayout(); };
      const up = () => { handle.removeEventListener('pointermove', move); handle.removeEventListener('pointerup', up); handle.removeEventListener('pointercancel', up);
        document.body.classList.remove('resizing', 'resizing-x', 'resizing-y'); this.save(); this.ctx.onDocks(); };
      handle.addEventListener('pointermove', move); handle.addEventListener('pointerup', up); handle.addEventListener('pointercancel', up);
    });
    handle.addEventListener('keydown', (e) => {
      const k = vertical ? { ArrowUp: 1, ArrowDown: -1 } : { ArrowLeft: -1, ArrowRight: 1 };
      if (!(e.key in k)) return;
      e.preventDefault();
      const d = k[e.key] * Math.abs(keyStep);
      const v = calc(vertical ? 0 : d, vertical ? -d : 0);
      this.state[key] = clamp(v, LIMITS[key]); this.applyLayout(); this.save(); this.ctx.onDocks();
    });
  }

  /* ---------- editor groups ---------- */

  group(n) { return this.groups[n - 1]; }
  cur() { return this.focused; }
  // The EditorManager in focus when its tab is a file (Ctrl+S, Ctrl+W and the status bar follow it).
  curEditor() { const g = this.focused; return g.active && g.active.startsWith('f:') ? g.mgr : (g.n === 2 && g.mgr.active ? g.mgr : this.ctx.editor); }
  focus(g) {
    if (this.focused === g) return;
    this.focused = g;
    for (const x of this.groups) x.root.classList.toggle('focused', x === g);
    this.ctx.onFocus();
  }
  groupOfFile(path) { return this.groups.find((g) => g.mgr.tabs.some((t) => t.path === path)) || null; }
  groupOfView(id) { return this.groups.find((g) => g.order.includes(id)) || null; }

  // Keep a group's tab order in step with its EditorManager (opened, closed, renamed files).
  sync(g) {
    const ids = new Set(g.mgr.tabs.map((t) => `f:${t.path}`));
    g.order = g.order.filter((id) => (id.startsWith('f:') ? ids.has(id) : this.views.has(id)));
    for (const id of ids) if (!g.order.includes(id)) g.order.push(id);
    if (g.active && !g.order.includes(g.active)) g.active = null;
    if (!g.active || g.active.startsWith('f:')) {
      const m = g.mgr.active ? `f:${g.mgr.active}` : null;
      g.active = m && g.order.includes(m) ? m : (g.active || g.order[g.order.length - 1] || null);
    }
  }

  render() {
    for (const g of this.groups) { this.sync(g); this.renderGroup(g); }
    $('split-right').hidden = this.split; $('g1-move').hidden = !this.split;
  }
  renderGroup(g) {
    const isDirty = (t) => g.mgr.isDirty(t.path === g.mgr.active ? { ...t, state: g.mgr.view.state } : t);
    g.tabs.replaceChildren(...g.order.map((id) => {
      const active = id === g.active;
      if (id.startsWith('f:')) {
        const t = g.mgr.tabs.find((x) => `f:${x.path}` === id); if (!t) return null;
        const dirty = isDirty(t);
        return el('div', { class: `tab${active ? ' active' : ''}${dirty ? ' dirty' : ''}`, role: 'tab', 'aria-selected': String(active), title: t.path, draggable: 'true', dataset: { id },
          onclick: () => this.activate(g, id), onauxclick: (e) => { if (e.button === 1) this.close(g, id); }, ondragstart: (e) => this.dragStart(e, g, id) },
        el('span', { class: 'tab-name', text: baseName(t.path) }),
        el('button', { class: 'tab-close', 'aria-label': `Close ${baseName(t.path)}`, onclick: (e) => { e.stopPropagation(); this.close(g, id); } }, el('span', { class: 'dot' }), icon('x')));
      }
      const v = this.views.get(id);
      return el('div', { class: `tab view${active ? ' active' : ''}`, role: 'tab', 'aria-selected': String(active), title: v.title, draggable: 'true', dataset: { id },
        onclick: () => this.activate(g, id), onauxclick: (e) => { if (e.button === 1) this.close(g, id); }, ondragstart: (e) => this.dragStart(e, g, id) },
      icon(v.icon || 'file'), el('span', { class: 'tab-name', text: v.title }),
      el('button', { class: 'tab-close', 'aria-label': `Close ${v.title}`, onclick: (e) => { e.stopPropagation(); this.close(g, id); } }, el('span', { class: 'dot' }), icon('x')));
    }).filter(Boolean));
    // What the group shows: a view (History, a commit), a file, or the empty note.
    const view = g.active && !g.active.startsWith('f:') ? this.views.get(g.active) : null;
    if (view) {
      if (view.node.parentElement !== g.view) g.view.replaceChildren(view.node);
      g.view.hidden = false;
    } else g.view.hidden = true;
    g.empty.hidden = g.order.length > 0;
    g.mgr.view.dom.hidden = !(g.active && g.active.startsWith('f:'));
    // The path of what is shown, as crumbs.
    const root = this.ctx.getRoot();
    const parts = view ? [view.title] : g.mgr.active && g.active ? relPath(root, g.mgr.active).split(/[\\/]/) : [];
    g.crumbs.replaceChildren(...parts.flatMap((p, i) => [i ? el('span', { class: 'gc-sep', text: '/', 'aria-hidden': 'true' }) : null, el('span', { class: i === parts.length - 1 ? 'gc-last' : 'gc', text: p })]).filter(Boolean));
    g.root.classList.toggle('has-view', !!view);
  }

  // Open a file. In a group when asked (the AI's reviews and diffs ask for group 1), else where it already is, else
  // in the group in focus.
  async openFile(path, { group } = {}) {
    const at = this.groupOfFile(path);
    let g = group ? this.group(group) : at || this.focused;
    if (at && at !== g) { if (!(await this.moveFile(at, g, `f:${path}`))) g = at; }
    if (g.n === 2 && !this.split) this.showSplit(true);
    await g.mgr.open(path);
    g.active = `f:${path}`;
    this.focus(g);
    this.render();
    return g;
  }
  // A view tab: shown where it already is, else in `group` (or the group in focus).
  openView(id, spec, { group } = {}) {
    if (!this.views.has(id)) this.views.set(id, spec);
    let g = this.groupOfView(id);
    if (!g) { g = group ? this.group(group) : this.focused; g.order.push(id); }
    if (g.n === 2 && !this.split) this.showSplit(true);
    g.active = id;
    this.focus(g);
    this.render();
    if (spec.onShow) spec.onShow();
    return g;
  }
  hasView(id) { return this.views.has(id) && !!this.groupOfView(id); }

  activate(g, id) {
    this.focus(g);
    if (id.startsWith('f:')) { g.active = id; g.mgr.activate(id.slice(2)); }
    else { g.active = id; const v = this.views.get(id); if (v && v.onShow) v.onShow(); }
    this.render();
  }
  async close(g, id) {
    const i = g.order.indexOf(id);
    const neighbour = g.order[i + 1] || g.order[i - 1] || null;
    if (id.startsWith('f:')) {
      if (!(await g.mgr.close(id.slice(2)))) return false;
    } else { g.order = g.order.filter((x) => x !== id); this.views.delete(id); }
    if (g.active === id) g.active = neighbour && !neighbour.startsWith('f:') ? neighbour : null;
    if (g.active && g.active.startsWith('f:')) g.mgr.activate(g.active.slice(2));
    this.sync(g);
    if (g.n === 2 && !g.order.length) this.showSplit(false);
    this.render();
    return true;
  }
  closeActive() { const g = this.focused; if (g.active) return this.close(g, g.active); return Promise.resolve(false); }

  // Move a tab to the other group. A file carries its unsaved text; one in an AI review or a diff stays put.
  async move(id, from, to) {
    if (from === to) return true;
    if (id.startsWith('f:')) return this.moveFile(from, to, id);
    from.order = from.order.filter((x) => x !== id);
    if (from.active === id) from.active = null;
    to.order.push(id); to.active = id;
    if (to.n === 2 && !this.split) this.showSplit(true);
    this.sync(from);
    if (from.n === 2 && !from.order.length) this.showSplit(false);
    this.focus(to); this.render();
    return true;
  }
  async moveFile(from, to, id) {
    const path = id.slice(2);
    const carried = await from.mgr.release(path);
    if (!carried) { toast('Finish the review or close the diff in this file first', 'bad'); return false; }
    if (from.active === id) from.active = null;
    this.sync(from);
    if (to.n === 2 && !this.split) this.showSplit(true);
    await to.mgr.open(path, carried);
    to.active = id;
    if (from.n === 2 && !from.order.length) this.showSplit(false);
    this.focus(to); this.render();
    return true;
  }
  moveActive(from) {
    const id = from.active; if (!id) return;
    return this.move(id, from, from.n === 1 ? this.groups[1] : this.groups[0]);
  }
  // Split right: the tab in focus goes to a second group beside the first.
  async splitRight() {
    const g1 = this.groups[0];
    this.showSplit(true);
    if (g1.active) await this.move(g1.active, g1, this.groups[1]); else { this.focus(this.groups[1]); this.render(); }
  }
  // Close the second group: its tabs go back to the first.
  async unsplit() {
    const [g1, g2] = this.groups;
    for (const id of [...g2.order]) await this.move(id, g2, g1);
    this.showSplit(false);
    this.focus(g1); this.render();
  }
  showSplit(on) {
    this.split = !!on;
    $('groups').dataset.split = on ? '1' : '0';
    this.groups[1].root.hidden = !on; $('gsplit').hidden = !on;
    if (!on && this.focused.n === 2) this.focus(this.groups[0]);
    requestAnimationFrame(() => { for (const g of this.groups) g.mgr.view.requestMeasure(); });
  }

  // Dragging tabs: onto the other group's tabs or editor moves it there; onto the right of a single group splits.
  dragStart(e, g, id) {
    e.dataTransfer.setData('application/x-teknik-tab', JSON.stringify({ g: g.n, id }));
    e.dataTransfer.effectAllowed = 'move';
    this.dragging = { g: g.n, id };
  }
  dropTarget(g) {
    const zone = $('drop-split');
    const parse = (e) => { try { return JSON.parse(e.dataTransfer.getData('application/x-teknik-tab')); } catch { return this.dragging || null; } };
    const isTab = (e) => [...(e.dataTransfer.types || [])].includes('application/x-teknik-tab');
    const splitSide = (e) => g.n === 1 && !this.split && e.clientX > g.root.getBoundingClientRect().right - g.root.clientWidth * 0.3;
    g.root.addEventListener('dragover', (e) => {
      if (!isTab(e)) return;
      e.preventDefault(); e.dataTransfer.dropEffect = 'move';
      zone.hidden = !splitSide(e);
      g.root.classList.add('drop-on');
    });
    g.root.addEventListener('dragleave', (e) => { if (!g.root.contains(e.relatedTarget)) { g.root.classList.remove('drop-on'); zone.hidden = true; } });
    g.root.addEventListener('drop', async (e) => {
      if (!isTab(e)) return;
      e.preventDefault();
      g.root.classList.remove('drop-on'); const toSplit = splitSide(e); zone.hidden = true;
      const d = parse(e); this.dragging = null; if (!d) return;
      const from = this.group(d.g);
      if (toSplit) { this.showSplit(true); await this.move(d.id, from, this.groups[1]); return; }
      if (from !== g) { await this.move(d.id, from, g); return; }
      // Same group: put it before the tab it was dropped on.
      const over = e.target.closest && e.target.closest('.tab');
      if (over && over.dataset.id !== d.id) { g.order = g.order.filter((x) => x !== d.id); g.order.splice(g.order.indexOf(over.dataset.id), 0, d.id); this.render(); }
    });
  }

  // A new folder: no tabs, one group.
  reset() {
    for (const g of this.groups) { g.order = []; g.active = null; }
    this.views.clear();
    this.showSplit(false);
    this.render();
  }
}
