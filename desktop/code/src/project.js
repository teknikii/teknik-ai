// RD3: the project page. A project is a folder (on this computer, a linked computer or over SSH) plus its
// conversations, files and terminals. This module is the frame around the editor and the coding agent: the project
// sidebar (its conversations, other conversations, Waiting for you, files), the title bar crumbs and chips, the
// editor pane beside the conversation, the AI terminal, the agent's changes to review, Search everything and the
// Open a project sheet. main.js owns the editor, the file tree, git, the terminal and the AI panel and hands them in.
//
// Security: this page is bundled (tauri://localhost) and is the only page with code, file and terminal IPC. Moving
// to the chat or another project goes through window.teknikNative (navigation only); Rust opens a folder directly
// only when it is already in the person's Projects list (contract section 40).
import { el, icon, toast, relPath, baseName, dialog } from './ui.js';
import { picker } from './palette.js';
import { session } from './core-link.js';
import { approvalCard, questionFor, approvalPreview } from '../../../app/js/approval-card.js';
import { openProjectSheet, splitSsh } from '../../../app/js/open-project.js';

const $ = (id) => document.getElementById(id);
export const native = () => (window.teknikNative && window.teknikNative.apiVersion >= 2 ? window.teknikNative : null);
// WP-W1: in a browser (the Code view served by Teknik Core at /code/) the web app on the same Core stands in for the
// desktop app: web-host.js createWebHost(), plain navigation only. host() is whichever this page has.
let webHost = null;
export function setWebHost(h) { webHost = h || null; }
export const host = () => native() || webHost;

// The sidebar and title bar use <span class="ps-ico" data-icon="..."> so the page needs no inline SVG.
export function fillIcons(root = document) {
  for (const s of root.querySelectorAll('.ps-ico[data-icon]')) if (!s.firstChild) s.append(icon(s.dataset.icon));
}

const TOUCHED = (root) => `teknik.code.touched:${root}`;
const MAX_TOUCHED = 400;

export class ProjectShell {
  // ctx: { adapter, editor, getRoot, getSettings, getAi, openFile(path, opts), openTerminal(tab), isDirty(),
  //        setLeaving(), commands(), files(), showSide(which), git, openRemoteDialog, keySetupDialog, pickFolder,
  //        openRecentFolder(path) }
  constructor(ctx) {
    this.ctx = ctx;
    this.pending = new Map(); // path -> the agent's change waiting for Keep or Undo {before, title, created, sessionID}
    this.ran = []; // the AI terminal: commands the agent ran
    this.core = { project: [], other: [] }; // Core conversations: this folder's, and the rest
    this.waitingCore = [];
    fillIcons();
    $('ps-new-keys').textContent = /Mac|iPhone|iPad/.test(navigator.platform || '') ? 'Cmd N' : 'Ctrl N';
    $('ps-home').addEventListener('click', () => this.toChat());
    $('ps-back').addEventListener('click', () => this.toChat());
    $('ps-new').addEventListener('click', () => this.newConversation());
    $('ps-conv-new').addEventListener('click', () => this.newConversation());
    $('ps-search').addEventListener('click', () => this.searchEverything());
    $('ps-waiting').addEventListener('click', () => this.openWaiting());
    $('ps-computer').addEventListener('click', () => this.leave(() => host().openComputer('home')));
    $('pane-close').append(icon('x'));
    $('pane-close').addEventListener('click', () => this.showEditor(false));
    $('chip-branch').addEventListener('click', () => { this.showEditor(true); ctx.showSide('git'); });
    $('ask-pill-btn').addEventListener('mousedown', (e) => e.preventDefault());
    $('ask-pill-btn').addEventListener('click', () => this.quoteSelection());
    for (const b of document.querySelectorAll('.term-tab')) b.addEventListener('click', () => ctx.openTerminal(b.dataset.term));
    const n = host();
    $('ps-back').hidden = !n; $('ps-home').disabled = !n;
    $('ps-computer').hidden = !(n && n.features && n.features.coreHere);
    this.renderConversations();
    this.renderWaitingCount();
  }

  /* ---------- leaving the page (to the chat, This computer, another project) ---------- */

  async leave(go) {
    if (!host()) return;
    const ok = !this.ctx.isDirty() || await dialog({ title: 'Leave with unsaved changes?', message: 'Some files have changes that are not saved. They will be lost.', okText: 'Leave without saving', danger: true });
    if (!ok) return;
    this.ctx.setLeaving();
    go();
  }
  toChat(id) { this.leave(() => host().openChat(id)); }

  /* ---------- the project ---------- */

  // A folder was opened: name it in the sidebar and title bar, and read the Core's conversations about it.
  opened(root) {
    const a = this.ctx.adapter;
    const host = a.kind === 'remote' ? a.host : a.where && a.kind !== 'browser' ? a.where : '';
    const name = (a.displayName && root === a.folder ? a.displayName : baseName(root)) || root;
    $('folder-name').textContent = name;
    $('folder-name').title = a.kind === 'remote' ? `${a.remote}:${root}` : root;
    $('ps-where').textContent = host ? host : (a.kind === 'mock' ? 'demo' : a.kind === 'browser' ? 'This browser' : 'This computer');
    $('ps-where').dataset.place = a.kind === 'computer' ? 'computer' : host ? 'ssh' : 'local';
    $('crumb-project').textContent = name;
    const chip = $('chip-folder');
    chip.hidden = false;
    const shown = a.shownFolder && root === a.folder ? a.shownFolder : a.kind === 'computer' || a.kind === 'browser' ? root.replace(/^\//, '') : shortPath(root);
    chip.replaceChildren(icon(host ? 'globe' : 'folder'), el('span', { text: `${shown}${host ? ` on ${host}` : a.kind === 'browser' ? ' in this browser' : ''}` }));
    chip.title = a.kind === 'remote' ? `${a.remote}:${root}` : a.kind === 'computer' ? `${a.computer}, ${shown}` : root;
    document.body.classList.add('has-folder');
    this.touched = readTouched(root);
    this.loadCore();
  }

  branch(name, changed) {
    const chip = $('chip-branch');
    chip.hidden = !name;
    if (name) chip.replaceChildren(icon('branch'), el('span', { text: changed ? `${name}, ${changed} changed` : name }));
  }

  /* ---------- conversations ---------- */

  newConversation() {
    const ai = this.ctx.getAi();
    if (!this.ctx.getRoot()) { this.openSheet(); return; }
    if (ai.newSession) ai.newSession(); else ai.clear();
    ai.input.focus();
  }

  // The agent's sessions (or the one simple conversation), then the Core's chats about this folder; the rest of
  // the Core's chats fold under "Other conversations".
  renderConversations(list, title) {
    const ai = this.ctx.getAi && this.ctx.getAi();
    if (!list) list = ai && ai.sessionList ? ai.sessionList() : [{ id: '', title: 'This conversation', current: true }];
    if (title === undefined) title = ai && ai.title ? ai.title() : 'This conversation';
    $('crumb-conv').textContent = title;
    const rows = list.map((s) => el('button', { type: 'button', class: `ps-conv agent${s.current ? ' cur' : ''}`, 'aria-current': s.current ? 'true' : null, title: s.title,
      'data-session': s.id || '', onclick: () => { if (!s.current && ai && ai.pick) ai.pick(s.id); ai && ai.input && ai.input.focus(); } },
    icon('spark'), el('span', { class: 't', text: s.title }), s.busy ? el('span', { class: 'ps-spin', 'aria-label': 'Working' }) : null));
    for (const c of this.core.project) {
      rows.push(el('button', { type: 'button', class: 'ps-conv chat', title: `${c.title || 'Untitled'} (opens in the chat)`, 'data-conv': c.id,
        onclick: () => this.toChat(c.id) }, icon('chat'), el('span', { class: 't', text: c.title || 'Untitled' })));
    }
    $('ps-convs').replaceChildren(...rows);
    const other = this.core.other;
    $('ps-other').hidden = !other.length;
    $('ps-other-list').replaceChildren(...other.map((c) => el('button', { type: 'button', class: 'ps-conv chat', title: c.title || 'Untitled', 'data-conv': c.id,
      onclick: () => this.openConversation(c) }, icon(c.meta && c.meta.folder ? 'folder' : 'chat'), el('span', { class: 't', text: c.title || 'Untitled' }),
    c.meta && c.meta.folder ? el('span', { class: 'ps-conv-where', text: baseName(c.meta.folder) }) : null)));
  }

  // A conversation from another project opens that project; any other conversation opens in the chat.
  openConversation(c) {
    const n = host(); if (!n) return;
    const f = c.meta && c.meta.folder;
    if (f && c.source === 'editor' && n.openProject) this.leave(() => n.openProject({ folder: f, remote: c.meta.remote || undefined }));
    else this.toChat(c.id);
  }

  coreKey() {
    const ai = this.ctx.getSettings().ai;
    if (ai.mode !== 'core' || !ai.coreUrl) return null;
    const key = session.keyFor(ai.coreUrl);
    return key ? { core: ai.coreUrl.replace(/\/+$/, ''), key } : null;
  }

  // Only in Teknik's main window: elsewhere (the browser demo) there is no chat to open these in.
  async loadCore() {
    const k = host() ? this.coreKey() : null; if (!k) { this.renderConversations(); return; }
    const root = this.ctx.getRoot();
    const a = this.ctx.adapter;
    const remote = a.kind === 'remote' ? a.remote : null;
    try {
      const r = await fetch(`${k.core}/api/conversations?limit=60`, { headers: { authorization: `Bearer ${k.key}` } });
      const j = r.ok ? await r.json() : null;
      const rows = (Array.isArray(j) ? j : (j && j.data) || []).filter((c) => c && typeof c.id === 'string' && !c.project_id);
      const here = (c) => c.meta && c.meta.folder === root && (c.meta.remote || null) === (remote || null);
      // The agent's own conversations are mirrored into the Core as source "editor": the agent list shows them.
      this.core.project = root ? rows.filter((c) => here(c) && c.source !== 'editor').slice(0, 20) : [];
      this.core.other = rows.filter((c) => !here(c)).slice(0, 30);
    } catch { /* the sidebar keeps the agent's list */ }
    this.renderConversations();
    this.loadWaiting();
  }

  /* ---------- the editor beside the conversation ---------- */

  showEditor(on) {
    const split = $('split');
    const show = on === undefined ? split.dataset.editor !== '1' : !!on;
    split.dataset.editor = show ? '1' : '0';
    $('btn-ai').setAttribute('aria-pressed', String(show));
    document.body.classList.toggle('editor-open', show);
    if (show && this.ctx.editor.view) requestAnimationFrame(() => this.ctx.editor.view.requestMeasure());
  }
  editorShown() { return $('split').dataset.editor === '1'; }

  // Ctrl+L: the selection (or the line at the cursor) goes into the conversation as a quote.
  quoteSelection() {
    const { editor } = this.ctx;
    const ai = this.ctx.getAi();
    const t = editor.activeTab && editor.activeTab();
    const sel = t ? editor.selection() : null;
    if (!t || !sel || !sel.text.trim()) { ai.input.focus(); return false; }
    const st = editor.view.state;
    const r = st.selection.main;
    const from = st.doc.lineAt(r.from).number; const to = st.doc.lineAt(Math.max(r.from, r.to - (r.to > r.from && st.doc.lineAt(r.to).from === r.to ? 1 : 0))).number;
    const file = relPath(this.ctx.getRoot(), t.path).replace(/\\/g, '/');
    const q = { file, from, to, text: sel.text.replace(/\r?\n$/, '').slice(0, 20000) };
    if (ai.quote) ai.quote(q);
    else { // the simple assistant: the quote goes into the message box
      const where = from === to ? `line ${from}` : `lines ${from} to ${to}`;
      ai.input.value = `[${file}, ${where}]\n\`\`\`\n${q.text}\n\`\`\`\n\n${ai.input.value}`;
      ai.input.focus();
    }
    $('ask-pill').hidden = true;
    toast(`Added ${file} ${from === to ? `line ${from}` : `lines ${from} to ${to}`} to the conversation`);
    return true;
  }
  selectionChanged() {
    const { editor } = this.ctx;
    const sel = editor.active && editor.selection ? editor.selection() : null;
    const pill = $('ask-pill');
    const show = !!(sel && sel.text.trim() && sel.text.length > 1);
    pill.hidden = !show;
    if (!show) return;
    const c = editor.view.coordsAtPos(editor.view.state.selection.main.head);
    const box = pill.parentElement.getBoundingClientRect();
    if (c) { pill.style.top = `${Math.max(4, Math.min(box.height - 36, c.bottom - box.top + 6))}px`; pill.style.left = `${Math.max(8, Math.min(box.width - 260, c.left - box.left))}px`; }
  }

  /* ---------- the AI terminal: the commands the agent ran, with the conversation that ran them ---------- */

  aiRan(r) {
    if (this.ran.some((x) => x.id === r.id)) return;
    this.ran.push(r);
    if (this.ran.length > 60) this.ran.shift();
    const log = $('ai-terminal');
    const out = String(r.output || '').slice(-20000);
    log.append(el('div', { class: 'ait-run', 'data-run': r.id },
      el('div', { class: 'ait-who', text: `The AI ran this for "${r.title}".` }),
      el('div', { class: 'ait-cmd' }, el('span', { class: 'ait-prompt', text: `${baseName(this.ctx.getRoot() || '')}$ ` }), r.command || ''),
      out ? el('pre', { class: 'ait-out', text: out }) : null,
      typeof r.exit === 'number' && r.exit !== 0 ? el('div', { class: 'ait-exit', text: `Exited with code ${r.exit}` }) : null));
    while (log.children.length > 60) log.firstChild.remove();
    if (!log.hidden) log.scrollTop = log.scrollHeight;
    $('term-tab-ai').dataset.count = String(this.ran.length);
  }
  showRun(id) {
    this.showEditor(true);
    this.ctx.openTerminal('ai');
    const node = document.querySelector(`#ai-terminal [data-run="${CSS.escape(id)}"]`);
    if (node) { node.scrollIntoView({ block: 'nearest' }); node.classList.add('flash'); setTimeout(() => node.classList.remove('flash'), 1200); }
  }

  /* ---------- the agent's changes: review in place, remember which conversation touched which file ---------- */

  agentChanged(ch) {
    const root = this.ctx.getRoot();
    const rel = relPath(root, ch.path).replace(/\\/g, '/');
    const list = (this.touched[rel] || []).filter((x) => x.session !== ch.sessionID);
    list.unshift({ session: ch.sessionID || '', title: ch.title, at: Date.now() });
    this.touched[rel] = list.slice(0, 6);
    writeTouched(root, this.touched);
    // Changes not yet kept or undone add up: the review shows them all against the file as it was before the first.
    const was = this.pending.get(ch.path);
    this.pending.set(ch.path, was ? { ...ch, before: was.before, created: was.created } : ch);
    const t = this.ctx.editor.activeTab();
    if (t && t.path === ch.path && this.editorShown()) setTimeout(() => this.reviewIfPending(ch.path), 0);
  }
  // After a file is opened or rewritten: mark the agent's change, if one waits for this file.
  reviewIfPending(path) {
    const ch = this.pending.get(path); if (!ch) return false;
    const t = this.ctx.editor.activeTab();
    if (!t || t.path !== path) return false;
    return this.ctx.editor.showAgentChange(ch.before, { title: ch.title, created: ch.created, path });
  }
  async keep() {
    const { editor } = this.ctx;
    const info = editor.agentReview(); if (!info) return;
    editor.acceptAll();
    this.pending.delete(info.path);
  }
  async undo() {
    const { editor, adapter } = this.ctx;
    const info = editor.agentReview(); if (!info) return;
    try {
      if (info.created && adapter.remove) {
        await editor.close(info.path, { force: true });
        await adapter.remove(info.path);
        toast(`Removed ${baseName(info.path)}, which the AI created`);
      } else { editor.rejectAll(); await editor.save(info.path); }
      this.pending.delete(info.path);
      this.ctx.afterUndo();
    } catch (e) { toast(`Could not undo: ${e.message || e}`, 'bad'); }
  }
  conversationsFor(path) {
    const rel = relPath(this.ctx.getRoot(), path).replace(/\\/g, '/');
    return this.touched ? this.touched[rel] || [] : [];
  }
  // The file menu in the tree: ask about the file, quote it, and the conversations that changed it.
  fileMenuItems(path, dir) {
    if (dir) return [];
    const ai = this.ctx.getAi();
    const rel = relPath(this.ctx.getRoot(), path).replace(/\\/g, '/');
    const items = [
      { label: 'Ask about this file', run: () => { ai.input.value = `About ${rel}: ${ai.input.value}`; ai.input.focus(); ai.input.setSelectionRange(ai.input.value.length, ai.input.value.length); } },
      { label: 'Add to the conversation', run: async () => {
        try {
          const text = String(await this.ctx.adapter.readFile(path));
          const lines = text.split('\n').length;
          const q = { file: rel, from: 1, to: lines, text: text.slice(0, 20000) };
          if (ai.quote) ai.quote(q); else { ai.input.value = `[${rel}, lines 1 to ${lines}]\n\`\`\`\n${q.text}\n\`\`\`\n\n${ai.input.value}`; ai.input.focus(); }
        } catch (e) { toast(e.message || String(e), 'bad'); }
      } },
    ];
    const convs = this.conversationsFor(path);
    if (convs.length && ai.pick) items.push({ label: `Conversations that changed it (${convs.length})`, run: () => picker({ placeholder: `Conversations that changed ${rel}`, empty: 'None',
      items: convs.map((c) => ({ label: c.title, detail: new Date(c.at).toLocaleString(), session: c.session })), onPick: (it) => ai.pick(it.session) }) });
    return items;
  }

  /* ---------- Search everything (Ctrl+K): commands, files, this project's conversations, others, projects ---------- */

  async searchEverything() {
    const items = [];
    const ai = this.ctx.getAi();
    const list = ai.sessionList ? ai.sessionList() : [];
    for (const s of list) if (s.id) items.push({ label: s.title, detail: 'Conversation here', run: () => ai.pick(s.id) });
    for (const c of this.core.project) items.push({ label: c.title || 'Untitled', detail: 'Conversation', run: () => this.toChat(c.id) });
    for (const c of this.core.other) items.push({ label: c.title || 'Untitled', detail: c.meta && c.meta.folder ? `Conversation in ${baseName(c.meta.folder)}` : 'Conversation', run: () => this.openConversation(c) });
    const n = host();
    if (n && Array.isArray(n.recentFolders)) n.recentFolders.forEach((f, i) => {
      if (f.name === baseName(this.ctx.getRoot() || '') && !f.host === (this.ctx.adapter.kind !== 'remote')) return;
      const detail = f.where === 'ssh' ? `Project on ${f.host || 'ssh'}` : f.where === 'computer' ? `Project on ${f.host}` : f.where === 'browser' ? 'Project in this browser' : 'Project';
      items.push({ label: f.name, detail, run: () => this.leave(() => n.openRecent(i)) });
    });
    for (const c of this.ctx.commands()) if (!c.when || c.when()) items.push({ label: c.title, detail: 'Command', keys: c.keys, run: c.run });
    let files = [];
    if (this.ctx.getRoot()) { try { files = await this.ctx.files(); } catch { files = []; } }
    for (const p of files.slice(0, 5000)) items.push({ label: relPath(this.ctx.getRoot(), p).replace(/\\/g, '/'), detail: 'File', run: () => this.ctx.openFile(p, { beside: true }) });
    picker({ placeholder: 'Search everything: conversations, projects, files and commands', empty: 'Nothing matches', items, onPick: (it) => it.run() });
  }

  /* ---------- Waiting for you: the agent's questions here, and the Core's (other conversations, Crew, sessions) ---------- */

  async loadWaiting() {
    const k = host() ? this.coreKey() : null; if (!k) { this.waitingCore = []; this.renderWaitingCount(); return; }
    try {
      const r = await fetch(`${k.core}/api/approvals`, { headers: { authorization: `Bearer ${k.key}` } });
      const j = r.ok ? await r.json() : null;
      this.waitingCore = Array.isArray(j) ? j : (j && j.data) || [];
    } catch { this.waitingCore = []; }
    this.renderWaitingCount();
  }
  agentWaiting() { const ai = this.ctx.getAi(); return ai && ai.pendingApprovals ? ai.pendingApprovals() : []; }
  renderWaitingCount() {
    const n = this.agentWaiting().length + this.waitingCore.length;
    const b = $('ps-waiting-count');
    b.hidden = !n; b.textContent = String(n);
    $('ps-waiting').setAttribute('aria-label', n ? `Waiting for you, ${n}` : 'Waiting for you');
    if (this.ctx.onWaitingCount) this.ctx.onWaitingCount(n, this.agentWaiting(), this.waitingCore); // WP-W1: badge, notifications
    if (this.waitingSheet) this.waitingSheet.render();
  }
  openWaiting() {
    if (this.waitingSheet) { this.waitingSheet.close(); return; }
    this.loadWaiting();
    const body = el('div', { class: 'waiting-list' });
    const close = () => { scrim.remove(); document.removeEventListener('keydown', onKey, true); this.waitingSheet = null; $('ps-waiting').focus(); };
    const onKey = (e) => { if (e.key === 'Escape' && !e.target.closest('.ap-card')) { e.preventDefault(); close(); } };
    const sheet = el('div', { class: 'op-sheet waiting-sheet', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'waiting-h' },
      el('div', { class: 'op-head' }, el('h2', { id: 'waiting-h', text: 'Waiting for you' }),
        el('button', { type: 'button', class: 'icon-btn ghost', 'aria-label': 'Close', onclick: close }, icon('x'))),
      el('p', { class: 'op-sub', text: 'Every question waiting for an answer: this project\'s agent, your other conversations, Crew and live sessions.' }), body);
    const scrim = el('div', { class: 'op-scrim', onmousedown: (e) => { if (e.target === scrim) close(); } }, sheet);
    const render = () => {
      const groups = [];
      const mine = this.agentWaiting();
      if (mine.length) groups.push(['In this project', mine.map((p) => item(p.question, p.resources, p.where, ['once', 'always', 'refuse'], (d) => p.decide(d)))]);
      const byKind = { conversation: [], crew_task: [], live: [] };
      for (const a of this.waitingCore) (byKind[a.kind] || byKind.conversation).push(a);
      const label = { conversation: 'Conversations', crew_task: 'Crew', live: 'Terminal sessions' };
      for (const kind of Object.keys(byKind)) {
        if (byKind[kind].length) groups.push([label[kind], byKind[kind].map((a) => { const what = approvalPreview(a.arguments);
          return item(questionFor(a), what ? [what] : [], a.title ? `In ${a.title}` : '', Array.isArray(a.decisions) && a.decisions.length ? a.decisions : undefined, (d) => this.decideCore(a, d), () => this.openCoreItem(a)); })]);
      }
      body.replaceChildren(...(groups.length ? groups.map(([h, rows]) => el('section', { class: 'waiting-group' }, el('h3', { text: h }), ...rows))
        : [el('p', { class: 'waiting-empty', text: 'Nothing is waiting for you.' })]));
    };
    const item = (question, resources, where, decisions, decide, open) => {
      const card = approvalCard({ question, resources, where, decisions, keys: false, onDecide: async (d) => { await decide(d); setTimeout(() => { this.loadWaiting(); }, 50); } });
      return el('div', { class: 'waiting-item' }, card.node, open ? el('button', { type: 'button', class: 'btn small waiting-open', text: 'Open', onclick: () => { close(); open(); } }) : null);
    };
    document.addEventListener('keydown', onKey, true);
    document.body.append(scrim);
    this.waitingSheet = { render, close };
    render();
    const first = sheet.querySelector('.ap-card button');
    (first || sheet.querySelector('button')).focus();
  }
  async decideCore(a, d) {
    const k = this.coreKey(); if (!k) throw new Error('Not signed in to a Teknik Core');
    const r = await fetch(`${k.core}/api/approvals/${encodeURIComponent(a.id)}/decide`, { method: 'POST', headers: { authorization: `Bearer ${k.key}`, 'content-type': 'application/json' }, body: JSON.stringify({ decision: d }) });
    if (r.status === 404) { toast('Already answered or no longer waiting'); return; }
    if (!r.ok) { const j = await r.json().catch(() => ({})); throw new Error((j.error && j.error.message) || `HTTP ${r.status}`); }
  }
  openCoreItem(a) {
    const conv = a.conversation_id || (String(a.id).startsWith('conv:') ? String(a.id).split(':')[1] : null);
    if (conv) this.toChat(conv); else this.toChat();
  }

  /* ---------- Open a project (Ctrl+O): this computer, a linked computer, over SSH ---------- */

  openSheet(start = 'local', ssh = {}) {
    if (this.ctx.openSheetWeb) return this.ctx.openSheetWeb(start); // WP-W1: the browser's own places
    const n = native();
    const a = this.ctx.adapter;
    const recent = n && Array.isArray(n.recentFolders) ? n.recentFolders.map((f, i) => ({ name: f.name, where: f.where === 'ssh' ? `${f.host || 'ssh'}, ssh` : 'this computer', open: () => this.leave(() => n.openRecent(i)) }))
      : (this.ctx.getSettings().recent || []).map((p) => ({ name: baseName(p), where: p, open: () => this.ctx.openRecentFolder(p) }));
    openProjectSheet({
      start,
      local: { recent, choose: () => this.ctx.pickFolder() },
      linked: n ? { computers: [], empty: 'Linked computers are in Teknik, under This computer. Open one there to browse its folders.', browse: () => this.leave(() => n.openComputer('home')) } : null,
      ssh: a.openRemote ? {
        target: ssh.target || (a.kind === 'remote' ? a.remote : ''), folder: ssh.folder || '',
        note: 'Uses your own ssh: your keys and ~/.ssh/config. Passwords and new host keys are asked for here, never stored.',
        keySetup: (t) => this.ctx.keySetupDialog({ target: t }),
        open: async ({ target, folder }) => { await a.openRemote(splitSsh(target).target || target, folder); },
      } : null,
      notes: n ? () => this.toChat('new') : null,
    });
  }
}

function shortPath(p) {
  const s = String(p).replace(/\\/g, '/');
  const m = /^\/(?:home|Users)\/[^/]+(\/.*)?$/.exec(s);
  return m ? `~${m[1] || ''}` : s;
}
function readTouched(root) {
  try { const v = JSON.parse(localStorage.getItem(TOUCHED(root)) || '{}'); return v && typeof v === 'object' && !Array.isArray(v) ? v : {}; } catch { return {}; }
}
function writeTouched(root, map) {
  const keys = Object.keys(map);
  if (keys.length > MAX_TOUCHED) for (const k of keys.sort((x, y) => (map[x][0] ? map[x][0].at : 0) - (map[y][0] ? map[y][0].at : 0)).slice(0, keys.length - MAX_TOUCHED)) delete map[k];
  try { localStorage.setItem(TOUCHED(root), JSON.stringify(map)); } catch { /* full: the menu just shows less */ }
}
