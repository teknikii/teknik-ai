// The History tab: every branch as a graph (git.js layout), newest first. A search box (message, hash, author and
// file names), all branches or only this one, and a strip for the picked commit with its files and three actions:
// Show changes (the commit's patch in a tab), Ask AI about it, Check out. Rows are drawn only where they are on
// screen and pages load as the list scrolls, so a big repository stays quick (GRAPH_MAX commits at most).
// CommitView is the read-only tab for one commit's changes.
import { layout, GRAPH_PAGE, GRAPH_MAX } from './git.js';
import { el, icon, toast } from './ui.js';

const ROW = 28; // px per row (styles.css .hv-row)
const LANE = 14; // px per lane
const MAX_LANES = 12; // wider graphs are cut at the right
const SVG = 'http://www.w3.org/2000/svg';
const short = (h) => String(h).slice(0, 7);

export function when(at, now = Date.now()) {
  if (!at) return '';
  const d = new Date(at * 1000); const n = new Date(now);
  const pad = (x) => String(x).padStart(2, '0');
  if (d.toDateString() === n.toDateString()) return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const m = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getMonth()];
  return d.getFullYear() === n.getFullYear() ? `${m} ${d.getDate()}` : `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function svgEl(tag, attrs) { const n = document.createElementNS(SVG, tag); for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v); return n; }
const laneX = (i) => 7 + Math.min(i, MAX_LANES) * LANE;
const laneColor = (c) => `var(--lane-${c})`;

// One row's piece of the graph: lines from the row above and to the row below, and the commit's dot.
export function graphCell(row, { head = false, merge = false, lines = true } = {}) {
  const w = laneX(Math.min(row.width, MAX_LANES + 1) - 1) + 8;
  const s = svgEl('svg', { class: 'hv-graph', width: String(w), height: String(ROW), viewBox: `0 0 ${w} ${ROW}`, 'aria-hidden': 'true' });
  if (lines) {
    for (const [a, ya, b, yb, c] of row.segs) {
      const x1 = laneX(a); const x2 = laneX(b); const y1 = (ya * ROW) / 2; const y2 = (yb * ROW) / 2;
      const d = x1 === x2 ? `M${x1} ${y1}V${y2}` : `M${x1} ${y1}C${x1} ${(y1 + y2) / 2} ${x2} ${(y1 + y2) / 2} ${x2} ${y2}`;
      s.append(svgEl('path', { d, fill: 'none', 'stroke-width': '2', style: `stroke:${laneColor(c)}` }));
    }
  }
  const cx = laneX(row.lane); const col = laneColor(row.color);
  s.append(svgEl('circle', { cx: String(cx), cy: String(ROW / 2), r: merge ? '3.5' : '4.5', 'stroke-width': head ? '2.5' : '2',
    style: `stroke:${col};fill:${head ? 'var(--pane)' : col}` }));
  return s;
}

export class HistoryView {
  // ctx: { adapter, getRoot, onShowChanges(commit), onAsk(commit), onCheckout(commit), onOpenFile(rel) }
  constructor(ctx) {
    this.ctx = ctx;
    this.commits = []; this.rows = []; this.state = null; this.more = false; this.loading = false; this.gen = 0;
    this.shown = []; this.sel = null; this.query = ''; this.fileHits = null; this.all = true;
    this.input = el('input', { class: 'hv-input', type: 'search', placeholder: 'Search messages, hashes, files', 'aria-label': 'Search the history', spellcheck: 'false' });
    let t = null;
    this.input.addEventListener('input', () => { clearTimeout(t); this.query = this.input.value.trim(); this.fileHits = null; this.filter(); t = setTimeout(() => this.searchFiles(), 250); });
    this.input.addEventListener('keydown', (e) => { if (e.key === 'ArrowDown') { e.preventDefault(); this.list.focus(); this.move(1); } });
    this.scope = el('select', { class: 'hv-scope', 'aria-label': 'Which branches' },
      el('option', { value: 'all', text: 'All branches' }), el('option', { value: 'head', text: 'This branch' }));
    this.scope.addEventListener('change', () => { this.all = this.scope.value === 'all'; this.load(); });
    this.spacer = el('div', { class: 'hv-spacer' });
    this.list = el('div', { class: 'hv-list', role: 'listbox', tabindex: '0', 'aria-label': 'Commits' }, this.spacer);
    this.list.addEventListener('scroll', () => { this.draw(); this.maybeMore(); });
    this.list.addEventListener('keydown', (e) => this.onKey(e));
    this.empty = el('div', { class: 'hv-empty', role: 'status' });
    this.foot = el('div', { class: 'hv-foot', hidden: true });
    this.detail = el('div', { class: 'hv-detail', hidden: true, 'aria-live': 'polite' });
    this.node = el('div', { class: 'history' },
      el('div', { class: 'hv-bar' }, el('label', { class: 'hv-search' }, icon('search'), this.input), this.scope,
        el('button', { type: 'button', class: 'icon-btn ghost small', title: 'Refresh', 'aria-label': 'Refresh the history', onclick: () => this.load() }, icon('refresh'))),
      el('div', { class: 'hv-head', 'aria-hidden': 'true' }, el('span', { text: 'Branches' }), el('span', { text: 'Graph' }), el('span', { text: 'Message' }), el('span', { text: 'Time' }), el('span', { text: 'Commit' })),
      this.list, this.empty, this.foot, this.detail);
    new ResizeObserver(() => this.draw()).observe(this.list);
  }

  get git() { return this.ctx.adapter.git; }

  // Read the first page again (a new folder, a commit, a branch switch, the Refresh button).
  async load() {
    const gen = ++this.gen;
    const root = this.ctx.getRoot();
    this.commits = []; this.rows = []; this.state = null; this.more = false; this.fileHits = null;
    if (!root) return this.calm('Open a folder to see its history.');
    if (!this.git || this.git.unavailable) return this.calm(this.git && this.git.unavailable ? this.git.unavailable : 'History needs git, which is not available here.');
    if (typeof this.git.graph !== 'function') return this.calm('History is not available for this folder.');
    this.calm('Reading the history...');
    try {
      if (!(await this.git.isRepo(root))) { if (gen === this.gen) this.calm('This folder is not a git repository.'); return; }
      await this.page(gen);
      if (gen !== this.gen) return;
      if (!this.commits.length) { this.calm('No commits yet. The history starts with the first commit.'); return; }
      this.empty.hidden = true;
      if (this.sel && !this.commits.some((c) => c.hash === this.sel)) this.sel = null;
      this.filter();
      if (this.sel) this.showDetail(this.commitOf(this.sel));
    } catch (e) { if (gen === this.gen) this.calm(`The history could not be read: ${e.message || e}`); }
  }
  calm(text) { this.empty.textContent = text; this.empty.hidden = false; this.shown = []; this.spacer.style.height = '0px'; this.spacer.replaceChildren(); this.detail.hidden = true; this.foot.hidden = true; }

  async page(gen) {
    if (this.loading) return; this.loading = true;
    try {
      const got = await this.git.graph(this.ctx.getRoot(), { skip: this.commits.length, max: GRAPH_PAGE, all: this.all });
      if (gen !== this.gen) return;
      const r = layout(got, this.state || undefined);
      this.state = r.state; this.commits.push(...got); this.rows.push(...r.rows);
      this.more = got.length === GRAPH_PAGE && this.commits.length < GRAPH_MAX;
      const lanes = Math.min(MAX_LANES + 1, Math.max(1, ...this.rows.map((x) => x.width)));
      this.node.style.setProperty('--hv-graph-w', `${laneX(lanes - 1) + 12}px`);
      this.foot.hidden = this.more || this.commits.length < GRAPH_MAX;
      this.foot.textContent = `Showing the newest ${GRAPH_MAX.toLocaleString('en')} commits.`;
    } finally { this.loading = false; }
  }
  async maybeMore() {
    if (!this.more || this.loading || this.query) return;
    if (this.list.scrollTop + this.list.clientHeight < this.spacer.offsetHeight - ROW * 40) return;
    const gen = this.gen;
    await this.page(gen).catch((e) => toast(e.message || String(e), 'bad'));
    if (gen === this.gen) this.filter();
  }

  commitOf(hash) { return this.commits.find((c) => c.hash === hash) || null; }

  // The search: message, author, hash prefix here; file names ask git (filesMatch) a moment later.
  matches(c) {
    const q = this.query.toLowerCase(); if (!q) return true;
    return c.subject.toLowerCase().includes(q) || c.author.toLowerCase().includes(q) || c.hash.startsWith(q) || (this.fileHits && this.fileHits.has(c.hash))
      || c.refs.some((r) => r.name.toLowerCase().includes(q));
  }
  async searchFiles() {
    const q = this.query; const root = this.ctx.getRoot();
    if (!q || q.length < 2 || !root || typeof this.git.filesMatch !== 'function') return;
    try { const hits = await this.git.filesMatch(root, q, { all: this.all }); if (q === this.query) { this.fileHits = hits; this.filter(); } } catch { /* the search keeps the other matches */ }
  }
  filter() {
    this.shown = this.commits.map((c, i) => i).filter((i) => this.matches(this.commits[i]));
    this.node.classList.toggle('filtered', !!this.query);
    this.spacer.style.height = `${this.shown.length * ROW}px`;
    if (this.commits.length && !this.shown.length) { this.empty.textContent = `No commit matches "${this.query}".`; this.empty.hidden = false; } else if (this.commits.length) this.empty.hidden = true;
    this.spacer.replaceChildren(); this.drawn = new Map();
    this.draw();
  }
  // Only the rows on screen (and a few around them) are in the page.
  draw() {
    if (!this.shown.length) return;
    const top = this.list.scrollTop; const h = this.list.clientHeight || 600;
    const from = Math.max(0, Math.floor(top / ROW) - 8); const to = Math.min(this.shown.length, Math.ceil((top + h) / ROW) + 8);
    const keep = new Map();
    for (let k = from; k < to; k++) {
      const i = this.shown[k];
      let n = this.drawn && this.drawn.get(i);
      if (!n) { n = this.rowNode(i); this.spacer.append(n); }
      n.style.top = `${k * ROW}px`;
      keep.set(i, n);
    }
    if (this.drawn) for (const [i, n] of this.drawn) if (!keep.has(i)) n.remove();
    this.drawn = keep;
  }
  rowNode(i) {
    const c = this.commits[i]; const row = this.rows[i];
    const head = c.refs.some((r) => r.head);
    const refs = c.refs.slice(0, 3).map((r) => el('span', { class: `hv-ref ${r.kind}${r.head ? ' head' : ''}`, title: r.kind === 'tag' ? `Tag ${r.name}` : r.kind === 'remote' ? `Remote branch ${r.name}` : r.head ? `${r.name} (checked out)` : `Branch ${r.name}`,
      style: r.head || r.kind === 'remote' ? null : `--ref:${laneColor(row.color)}`, text: r.name }));
    if (c.refs.length > 3) refs.push(el('span', { class: 'hv-ref more', text: `+${c.refs.length - 3}`, title: c.refs.slice(3).map((r) => r.name).join(', ') }));
    return el('div', { class: `hv-row${this.sel === c.hash ? ' sel' : ''}${head ? ' is-head' : ''}`, role: 'option', 'aria-selected': String(this.sel === c.hash), id: `hv-${c.hash}`, dataset: { hash: c.hash },
      title: `${c.subject}\n${c.author}, ${new Date(c.at * 1000).toLocaleString()}`, onclick: () => this.select(c.hash, true), ondblclick: () => this.ctx.onShowChanges(c) },
    el('span', { class: 'hv-refs' }, ...refs),
    el('span', { class: 'hv-gcell' }, graphCell(row, { head, merge: c.parents.length > 1, lines: !this.query })),
    el('span', { class: 'hv-msg', text: c.subject }),
    el('span', { class: 'hv-time', text: when(c.at) }),
    el('span', { class: 'hv-hash', text: short(c.hash) }));
  }

  onKey(e) {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); this.move(e.key === 'ArrowDown' ? 1 : -1); }
    else if (e.key === 'Home' || e.key === 'End') { e.preventDefault(); this.move(e.key === 'Home' ? -Infinity : Infinity); }
    else if (e.key === 'Enter' && this.sel) { e.preventDefault(); this.ctx.onShowChanges(this.commitOf(this.sel)); }
  }
  move(d) {
    if (!this.shown.length) return;
    const k = this.shown.findIndex((i) => this.commits[i].hash === this.sel);
    const next = Math.max(0, Math.min(this.shown.length - 1, k < 0 ? 0 : k + (Number.isFinite(d) ? d : d > 0 ? this.shown.length : -this.shown.length)));
    this.select(this.commits[this.shown[next]].hash, false);
    const y = next * ROW;
    if (y < this.list.scrollTop) this.list.scrollTop = y; else if (y + ROW > this.list.scrollTop + this.list.clientHeight) this.list.scrollTop = y + ROW - this.list.clientHeight;
  }
  select(hash, fromClick) {
    this.sel = hash;
    for (const n of this.spacer.children) { const on = n.dataset.hash === hash; n.classList.toggle('sel', on); n.setAttribute('aria-selected', String(on)); }
    this.list.setAttribute('aria-activedescendant', `hv-${hash}`);
    if (fromClick) this.list.focus({ preventScroll: true });
    this.showDetail(this.commitOf(hash));
  }

  async showDetail(c) {
    if (!c) { this.detail.hidden = true; return; }
    const stats = el('span', { class: 'hv-stats', text: 'Reading the files...' });
    const files = el('div', { class: 'hv-files' });
    this.detail.replaceChildren(
      el('div', { class: 'hv-d1' }, el('span', { class: 'hv-dhash', text: short(c.hash), title: c.hash }), el('span', { class: 'hv-dmsg', text: c.subject })),
      el('div', { class: 'hv-d2' }, stats, el('span', { class: 'hv-dwho', text: `${c.author}, ${new Date(c.at * 1000).toLocaleString()}` }), el('span', { class: 'grow' }),
        el('button', { type: 'button', class: 'btn small', id: 'hv-show', text: 'Show changes', onclick: () => this.ctx.onShowChanges(c) }),
        el('button', { type: 'button', class: 'btn small', id: 'hv-ask', text: 'Ask AI about it', onclick: () => this.ctx.onAsk(c) }),
        el('button', { type: 'button', class: 'btn small ghost', id: 'hv-checkout', text: 'Check out', onclick: () => this.ctx.onCheckout(c) })),
      files);
    this.detail.hidden = false;
    try {
      const info = await this.git.commitFiles(this.ctx.getRoot(), c.hash);
      if (this.sel !== c.hash) return;
      c.info = info;
      const n = info.files.length;
      stats.replaceChildren(`${n} ${n === 1 ? 'file' : 'files'} changed`, el('span', { class: 'add', text: `+${info.add}` }), el('span', { class: 'del', text: `-${info.del}` }));
      files.replaceChildren(...info.files.slice(0, 8).map((f) => el('button', { type: 'button', class: 'hv-file', title: `Open ${f.path}`, onclick: () => this.ctx.onOpenFile(f.path) }, f.path.split('/').pop(),
        el('span', { class: 'add', text: f.binary ? 'binary' : `+${f.add}` }), f.binary ? null : el('span', { class: 'del', text: `-${f.del}` }))),
      ...(n > 8 ? [el('span', { class: 'hv-more', text: `and ${n - 8} more` })] : []));
    } catch (e) { if (this.sel === c.hash) stats.textContent = `Files could not be read: ${e.message || e}`; }
  }
}

// One commit's changes, read-only: the patch with added and removed lines marked, a file at a time.
export function commitView({ commit, patch }) {
  const lines = String(patch || '').split('\n');
  const LIMIT = 8000;
  const body = el('div', { class: 'cv-body', role: 'document', 'aria-label': `Changes in ${short(commit.hash)}` });
  let block = null;
  for (const l of lines.slice(0, LIMIT)) {
    if (l.startsWith('diff --git ')) {
      const m = / b\/(.+)$/.exec(l);
      block = el('pre', { class: 'cv-file' });
      body.append(el('div', { class: 'cv-fname', text: m ? m[1] : l.slice(11) }), block);
      continue;
    }
    if (!block) { block = el('pre', { class: 'cv-file' }); body.append(block); }
    if (/^(index |--- |\+\+\+ |new file mode|deleted file mode|similarity |rename |old mode|new mode)/.test(l)) continue;
    const kind = l.startsWith('@@') ? 'hunk' : l.startsWith('+') ? 'add' : l.startsWith('-') ? 'del' : 'ctx';
    block.append(el('div', { class: `dl ${kind}`, text: l || ' ' }));
  }
  if (lines.length > LIMIT) body.append(el('p', { class: 'cv-cut', text: `Only the first ${LIMIT} lines are shown.` }));
  if (!patch || !patch.trim()) body.append(el('p', { class: 'cv-cut', text: 'This commit changes no file contents.' }));
  return el('div', { class: 'cview' },
    el('div', { class: 'cv-head' }, el('span', { class: 'hv-dhash', text: short(commit.hash) }), el('span', { class: 'hv-dmsg', text: commit.subject })),
    body);
}
