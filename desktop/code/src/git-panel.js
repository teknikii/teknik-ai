// Source control panel: branch switch, changed files (staged and not), stage / unstage, diff on click,
// commit, recent commits. Talks to adapter.git (native: real git; browser: an in-memory demo repo).
import { badge } from './git.js';
import { el, icon, toast, dialog } from './ui.js';

export class GitPanel {
  constructor({ host, adapter, getRoot, onOpenDiff, onChanged, onHistory }) {
    this.host = host; this.git = adapter.git; this.getRoot = getRoot; this.onOpenDiff = onOpenDiff; this.onChanged = onChanged || (() => {});
    this.onHistory = onHistory || (() => {});
    this.status = { branch: null, files: [] }; this.byPath = new Map(); this.repo = false; this.busy = false;
    this.branchSel = el('select', { class: 'git-branch', 'aria-label': 'Branch' });
    this.branchSel.addEventListener('change', () => this.switchTo(this.branchSel.value));
    this.msg = el('textarea', { class: 'git-msg', rows: '3', placeholder: 'Commit message', 'aria-label': 'Commit message' });
    this.msg.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); this.commit(); } });
    this.commitBtn = el('button', { class: 'btn primary small', text: 'Commit', onclick: () => this.commit() });
    this.list = el('div', { class: 'git-list' });
    this.logBox = el('div', { class: 'git-log' });
    this.empty = el('div', { class: 'git-empty' });
    host.append(
      el('div', { class: 'git-head' }, icon('branch'), this.branchSel,
        el('button', { class: 'icon-btn ghost small', id: 'git-history', title: 'History: every branch as a graph', 'aria-label': 'Show the history', onclick: () => this.onHistory() }, icon('history')),
        el('button', { class: 'icon-btn ghost small', title: 'Refresh', 'aria-label': 'Refresh git status', onclick: () => this.refresh() }, icon('refresh'))),
      el('div', { class: 'git-commit' }, this.msg, el('div', { class: 'git-commit-row' },
        el('button', { class: 'btn small', text: 'Stage all', onclick: () => this.stageAll() }), this.commitBtn)),
      this.empty, this.list, el('div', { class: 'git-sub git-sub-row' }, el('span', { text: 'Recent commits' }), el('button', { type: 'button', class: 'git-all', text: 'Show the history', onclick: () => this.onHistory() })), this.logBox);
  }

  rel(p) { const r = this.getRoot(); return r && p.startsWith(r) ? p.slice(r.length + 1).replace(/\\/g, '/') : p; }
  abs(rel) { const r = this.getRoot(); return `${r}/${rel}`; }
  badgeFor(absPath, isDir) {
    if (!this.repo) return null;
    const rel = this.rel(absPath);
    if (!isDir) return badge(this.byPath.get(rel));
    const inside = [...this.byPath.keys()].some((k) => k.startsWith(rel + '/'));
    return inside ? { letter: '', cls: 'dir', title: 'Contains changes' } : null;
  }

  async refresh() {
    const root = this.getRoot();
    if (!root || !this.git) { this.repo = false; this.render(); return; }
    try {
      this.repo = await this.git.isRepo(root);
      if (!this.repo) { this.byPath = new Map(); this.render(); this.onChanged(); return; }
      this.status = await this.git.status(root);
      this.byPath = new Map(this.status.files.map((f) => [f.path, f]));
      const br = await this.git.branches(root).catch(() => ({ current: this.status.branch, list: [] }));
      this.branches = br;
      this.log = await this.git.log(root, 8).catch(() => []);
    } catch (e) { this.error = e.message || String(e); }
    this.render(); this.onChanged();
  }

  render() {
    if (!this.repo) {
      this.empty.textContent = this.getRoot() ? 'This folder is not a git repository.' : 'Open a folder to see its changes.';
      this.empty.hidden = false; this.list.replaceChildren(); this.logBox.replaceChildren(); this.branchSel.replaceChildren(); return;
    }
    const br = this.branches || { current: this.status.branch, list: [] };
    const names = [...new Set([br.current, ...br.list].filter(Boolean))];
    this.branchSel.replaceChildren(...names.map((n) => el('option', { value: n, text: n, selected: n === br.current })));
    const staged = this.status.files.filter((f) => f.staged);
    const changed = this.status.files.filter((f) => f.unstaged);
    this.empty.hidden = this.status.files.length > 0;
    this.empty.textContent = 'No changes. Everything is committed.';
    const row = (f, isStaged) => {
      const b = badge(isStaged ? { ...f, unstaged: false } : f);
      const name = f.path.split('/').pop(); const dir = f.path.slice(0, -name.length).replace(/\/$/, '');
      return el('div', { class: 'git-row', dataset: { path: f.path, staged: isStaged ? '1' : '' } },
        el('button', { class: 'git-file', title: `Show changes in ${f.path}`, onclick: () => this.onOpenDiff(this.abs(f.path), f) },
          el('span', { class: 'git-name', text: name }), dir ? el('span', { class: 'git-dir', text: dir }) : null),
        el('button', { class: 'icon-btn ghost small', title: isStaged ? 'Unstage' : 'Stage', 'aria-label': `${isStaged ? 'Unstage' : 'Stage'} ${f.path}`, onclick: () => (isStaged ? this.unstage([f.path]) : this.stage([f.path])) }, icon(isStaged ? 'minus' : 'plus')),
        el('span', { class: `git-badge ${b.cls}`, text: b.letter, title: b.title }));
    };
    const group = (title, files, isStaged) => (files.length ? [el('div', { class: 'git-sub', text: `${title} (${files.length})` }), ...files.map((f) => row(f, isStaged))] : []);
    this.list.replaceChildren(...group('Staged', staged, true), ...group('Changes', changed, false));
    this.logBox.replaceChildren(...(this.log || []).map((c) => el('div', { class: 'git-commit-item', title: `${c.hash} by ${c.author}` },
      el('span', { class: 'git-hash', text: c.hash }), el('span', { class: 'git-subject', text: c.subject }), el('span', { class: 'git-when', text: c.when }))));
  }

  async act(fn, okText) {
    if (this.busy) return; this.busy = true;
    try { await fn(); if (okText) toast(okText); } catch (e) { toast(e.message || String(e), 'bad'); }
    this.busy = false; await this.refresh();
  }
  stage(rels) { return this.act(() => this.git.stage(this.getRoot(), rels)); }
  unstage(rels) { return this.act(() => this.git.unstage(this.getRoot(), rels)); }
  stageAll() { return this.act(() => this.git.stage(this.getRoot(), this.status.files.filter((f) => f.unstaged).map((f) => f.path))); }
  async commit() {
    if (!this.status.files.some((f) => f.staged)) {
      if (!this.status.files.length) { toast('Nothing to commit'); return; }
      const ok = await dialog({ title: 'Nothing is staged', message: 'Stage all changes and commit them?', okText: 'Stage all and commit' });
      if (!ok) return;
      await this.git.stage(this.getRoot(), this.status.files.filter((f) => f.unstaged).map((f) => f.path)).catch((e) => toast(e.message, 'bad'));
    }
    const msg = this.msg.value;
    await this.act(async () => { const h = await this.git.commit(this.getRoot(), msg); this.msg.value = ''; toast(`Committed ${h}`); });
  }
  async switchTo(name) {
    const cur = this.branches && this.branches.current;
    if (!name || name === cur) return;
    await this.act(() => this.git.switchBranch(this.getRoot(), name), `Switched to ${name}`);
  }
}
