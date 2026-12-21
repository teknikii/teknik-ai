// Tabs + one CodeMirror view. Each open file keeps its own EditorState; switching tabs swaps the state.
import { EditorState, Compartment } from '@codemirror/state';
import { EditorView, keymap, lineNumbers, highlightActiveLine, highlightActiveLineGutter, drawSelection, dropCursor,
  rectangularSelection, crosshairCursor, highlightSpecialChars } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { indentOnInput, bracketMatching, foldGutter, foldKeymap, indentUnit } from '@codemirror/language';
import { closeBrackets, closeBracketsKeymap, autocompletion, completionKeymap } from '@codemirror/autocomplete';
import { highlightSelectionMatches, searchKeymap } from '@codemirror/search';
import { lintKeymap } from '@codemirror/lint';
import { unifiedMergeView, getChunks, acceptChunk, rejectChunk } from '@codemirror/merge';
import { teknikTheme, teknikHighlight } from './theme.js';
import { langFor } from './lang.js';

export class EditorManager {
  constructor({ host, adapter, onChange, lsp }) {
    this.host = host; this.adapter = adapter; this.onChange = onChange || (() => {}); this.lsp = lsp;
    this.tabs = []; this.active = null;
    this.langC = new Compartment(); this.mergeC = new Compartment(); this.lspC = new Compartment(); this.wrapC = new Compartment(); this.indentC = new Compartment();
    this.prefs = { wrap: false, tabSize: 2, insertSpaces: true };
    this.view = new EditorView({ parent: host, state: EditorState.create({ doc: '' }) });
    this.view.dom.hidden = true;
  }

  indentExt() { const n = this.prefs.tabSize; return [EditorState.tabSize.of(n), indentUnit.of(this.prefs.insertSpaces ? ' '.repeat(n) : '\t')]; }

  extensions(tab) {
    // Large-file mode: skip the per-keystroke extras (bracket matching, match highlighting, autocomplete,
    // folding, language server) so very big files stay smooth.
    const rich = tab.large ? [] : [foldGutter(), bracketMatching(), closeBrackets(), autocompletion(), highlightSelectionMatches(), highlightActiveLine()];
    return [
      lineNumbers(), highlightActiveLineGutter(), highlightSpecialChars(), history(), drawSelection(), dropCursor(),
      EditorState.allowMultipleSelections.of(true), indentOnInput(), rectangularSelection(), crosshairCursor(), ...rich,
      keymap.of([
        { key: 'Mod-s', preventDefault: true, run: () => { this.save(); return true; } },
        ...closeBracketsKeymap, ...defaultKeymap, ...searchKeymap, ...historyKeymap, ...foldKeymap, ...completionKeymap, ...lintKeymap, indentWithTab,
      ]),
      teknikTheme, teknikHighlight,
      this.langC.of(tab.plain ? [] : tab.lang.load()), this.mergeC.of([]), this.lspC.of(tab.lspExt || []),
      this.wrapC.of(this.prefs.wrap ? EditorView.lineWrapping : []), this.indentC.of(this.indentExt()),
      EditorView.updateListener.of((u) => {
        if (u.docChanged) { const t = this.tabs.find((x) => x.state === u.startState) || this.activeTab(); if (t) t.state = u.state; this.afterChange(); }
        if (u.selectionSet || u.docChanged) this.onChange({ type: 'cursor' });
        else if (u.transactions.some((tr) => tr.effects.length)) this.onChange({ type: 'effects' }); // e.g. a language server's problems
        // Accepting a change only moves the diff's original side (no doc change), so watch the chunk count itself.
        const tab = this.activeTab();
        if (tab && tab.review && !tab.diff) {
          const c = getChunks(u.state); const n = c ? c.chunks.length : -1;
          if (n !== tab.review.count) { tab.review.count = n; this.onChange({ type: 'review' }); if (n === 0) this.checkReviewDone(); }
        }
      }),
    ];
  }

  activeTab() { return this.tabs.find((t) => t.path === this.active) || null; }
  // Cheap for big files: same Text object or a different length decides it without building a string.
  isDirty(t) {
    const d = t.state.doc; const s = t.savedDoc;
    if (!s) return d.toString() !== t.saved;
    if (d === s) return false;
    if (d.length !== s.length) return true;
    return !d.eq(s);
  }

  // `preset` ({text, saved}): a file moved here from the other editor group, with its unsaved text.
  async open(path, preset) {
    let tab = this.tabs.find((t) => t.path === path);
    if (!tab) {
      const text = preset ? preset.text : await this.adapter.readFile(path);
      const lang = langFor(path);
      const lines = text.length ? text.split('\n').length : 1;
      // large: skip per-keystroke extras; plain: also no syntax highlighting (re-highlighting a multi-MB file on
      // every keystroke was 13 ms vs 5 ms without it, measured in tests/editor-e2e on a slow machine).
      tab = { path, lang, saved: text, review: null, diff: null, lspExt: null, large: text.length > 2_000_000 || lines > 30000, plain: text.length > 2_000_000 };
      tab.lspExt = this.lsp && !tab.large ? await this.lsp.extensionFor(path, lang).catch(() => null) : null;
      tab.state = EditorState.create({ doc: text, extensions: this.extensions(tab) });
      tab.savedDoc = tab.state.doc;
      if (preset && preset.saved !== text) { tab.saved = preset.saved; tab.savedDoc = null; }
      this.tabs.push(tab);
    }
    this.activate(path);
    return tab;
  }

  activate(path) {
    const tab = this.tabs.find((t) => t.path === path);
    if (!tab) return;
    if (this.activeTab()) this.activeTab().state = this.view.state;
    this.active = path;
    this.view.setState(tab.state);
    // tabs opened earlier may have older wrap/indent settings
    this.view.dispatch({ effects: [this.wrapC.reconfigure(this.prefs.wrap ? EditorView.lineWrapping : []), this.indentC.reconfigure(this.indentExt())] });
    this.view.dom.hidden = false;
    this.view.focus();
    this.onChange({ type: 'tabs' });
  }

  async close(path, { force = false } = {}) {
    const i = this.tabs.findIndex((t) => t.path === path);
    if (i < 0) return true;
    const tab = this.tabs[i];
    if (tab.path === this.active) tab.state = this.view.state;
    if (!force && this.isDirty(tab) && !(await this.confirmDiscard(tab))) return false;
    this.tabs.splice(i, 1);
    if (this.active === path) {
      const next = this.tabs[i] || this.tabs[i - 1];
      if (next) this.activate(next.path);
      else { this.active = null; this.view.setState(EditorState.create({ doc: '' })); this.view.dom.hidden = true; }
    }
    this.onChange({ type: 'tabs' });
    return true;
  }

  async confirmDiscard() { return true; } // replaced by the workbench with a real dialog

  // Take a tab out without asking (it moves to the other editor group): its text and what is saved on disk.
  async release(path) {
    const tab = this.tabs.find((t) => t.path === path); if (!tab) return null;
    if (tab.path === this.active) tab.state = this.view.state;
    if (tab.review || tab.diff) return null;
    const out = { text: tab.state.doc.toString(), saved: tab.saved };
    await this.close(path, { force: true });
    return out;
  }

  async save(path = this.active) {
    const tab = this.tabs.find((t) => t.path === path);
    if (!tab) return;
    if (tab.path === this.active) tab.state = this.view.state;
    if (tab.diff) { if (tab.path === this.active) this.closeDiff(); else { tab.diff = null; tab.review = null; } }
    else if (tab.review) this.acceptAll(); // saving accepts what is on screen
    const text = tab.state.doc.toString();
    await this.adapter.writeFile(tab.path, text);
    tab.saved = text; tab.savedDoc = (tab.path === this.active ? this.view.state : tab.state).doc;
    this.onChange({ type: 'saved', path: tab.path });
  }

  afterChange() { this.onChange({ type: 'dirty' }); }

  // A file was written outside the editor (e.g. an accepted AI proposal): update its tab if open.
  externalWrite(path, text) {
    const tab = this.tabs.find((t) => t.path === path); if (!tab) return;
    if (tab.path === this.active) { this.view.dispatch({ changes: { from: 0, to: this.view.state.doc.length, insert: text } }); tab.state = this.view.state; }
    else tab.state = tab.state.update({ changes: { from: 0, to: tab.state.doc.length, insert: text } }).state;
    tab.saved = text; tab.savedDoc = (tab.path === this.active ? this.view.state : tab.state).doc;
    this.onChange({ type: 'saved-quiet', path });
  }

  // Paths changed on disk (rename/delete from the tree).
  renamed(from, to) {
    for (const t of this.tabs) {
      if (t.path === from || t.path.startsWith(from + '/') || t.path.startsWith(from + '\\')) {
        const np = to + t.path.slice(from.length);
        if (this.active === t.path) this.active = np;
        t.path = np;
      }
    }
    this.onChange({ type: 'tabs' });
  }
  removed(path) {
    for (const t of [...this.tabs]) if (t.path === path || t.path.startsWith(path + '/') || t.path.startsWith(path + '\\')) this.close(t.path, { force: true });
  }

  text() { return this.view.state.doc.toString(); }
  selection() { const r = this.view.state.selection.main; return r.empty ? null : { from: r.from, to: r.to, text: this.view.state.sliceDoc(r.from, r.to) }; }
  cursorInfo() { const r = this.view.state.selection.main; const line = this.view.state.doc.lineAt(r.head); return { line: line.number, col: r.head - line.from + 1 }; }
  goto(line, col = 1) {
    const doc = this.view.state.doc; const l = doc.line(Math.min(Math.max(1, line), doc.lines));
    const pos = Math.min(l.from + col - 1, l.to);
    this.view.dispatch({ selection: { anchor: pos }, effects: EditorView.scrollIntoView(pos, { y: 'center' }) });
    this.view.focus();
  }

  /* ---------- AI review: show a proposed new text inline, per-change Accept / Reject ---------- */
  propose(newText) {
    const tab = this.activeTab(); if (!tab) return false;
    if (tab.diff) this.closeDiff();
    const original = this.view.state.doc.toString();
    if (newText === original) return false;
    tab.review = { original, count: -1 };
    this.view.dispatch({
      changes: { from: 0, to: this.view.state.doc.length, insert: newText },
      effects: this.mergeC.reconfigure(unifiedMergeView({ original, mergeControls: true, highlightChanges: true, gutter: true, syntaxHighlightDeletions: true })),
    });
    this.onChange({ type: 'review' });
    return true;
  }
  chunks() { const c = getChunks(this.view.state); return c ? c.chunks.length : 0; }
  acceptChunkAt(i = 0) { const c = getChunks(this.view.state); if (!c || !c.chunks[i]) return false; return acceptChunk(this.view, c.chunks[i].fromB); }
  rejectChunkAt(i = 0) { const c = getChunks(this.view.state); if (!c || !c.chunks[i]) return false; return rejectChunk(this.view, c.chunks[i].fromB); }
  endReview() {
    const tab = this.activeTab(); if (tab) tab.review = null;
    this.view.dispatch({ effects: this.mergeC.reconfigure([]) });
    this.onChange({ type: 'review' });
  }
  acceptAll() { this.endReview(); }
  rejectAll() {
    const tab = this.activeTab(); if (!tab || !tab.review) return;
    const { original } = tab.review;
    this.endReview();
    this.view.dispatch({ changes: { from: 0, to: this.view.state.doc.length, insert: original } });
  }
  checkReviewDone() {
    // all chunks accepted or rejected: leave review mode
    queueMicrotask(() => { const tab = this.activeTab(); if (tab && tab.review && tab.review.count === 0) this.endReview(); });
  }
  inReview() { const t = this.activeTab(); return !!(t && t.review && !t.diff); }
  isLarge() { const t = this.activeTab(); return t && t.large ? (t.plain ? 'plain' : 'large') : null; }

  setFontSize(px) { document.documentElement.style.setProperty('--editor-font-size', `${px}px`); this.view.requestMeasure(); }
  setWrap(on) { this.prefs.wrap = !!on; this.view.dispatch({ effects: this.wrapC.reconfigure(on ? EditorView.lineWrapping : []) }); }
  setIndent(tabSize, insertSpaces) { this.prefs.tabSize = tabSize; this.prefs.insertSpaces = insertSpaces; this.view.dispatch({ effects: this.indentC.reconfigure(this.indentExt()) }); }

  // RD3: a change the coding agent already wrote to disk, marked in place against what the file was before. Keep
  // ends the review (the file stays as the agent left it); Undo is rejectAll() then a save, which puts it back.
  showAgentChange(before, info) {
    const tab = this.activeTab(); if (!tab) return false;
    if (tab.diff) this.closeDiff();
    if (tab.review) return false;
    if (this.view.state.doc.toString() === before) return false;
    tab.review = { original: before, count: -1, agent: info || {} };
    this.view.dispatch({ effects: this.mergeC.reconfigure(unifiedMergeView({ original: before, mergeControls: true, highlightChanges: true, gutter: true, syntaxHighlightDeletions: true })) });
    this.onChange({ type: 'review' });
    return true;
  }
  agentReview() { const t = this.activeTab(); return t && t.review && !t.diff && t.review.agent ? t.review.agent : null; }

  /* ---------- Diff against the last commit (read-only view of what changed) ---------- */
  showDiff(original) {
    const tab = this.activeTab(); if (!tab) return false;
    if (tab.review && !tab.diff) return false;
    tab.diff = { original }; tab.review = { original, count: -1 };
    this.view.dispatch({ effects: this.mergeC.reconfigure(unifiedMergeView({ original, mergeControls: false, highlightChanges: true, gutter: true, syntaxHighlightDeletions: true })) });
    this.onChange({ type: 'diff' });
    return true;
  }
  inDiff() { const t = this.activeTab(); return !!(t && t.diff); }
  closeDiff() {
    const tab = this.activeTab(); if (!tab || !tab.diff) return;
    tab.diff = null; tab.review = null;
    this.view.dispatch({ effects: this.mergeC.reconfigure([]) });
    this.onChange({ type: 'diff' });
  }
}
