// The Code view as a project page (RD3): the project sidebar (conversations, files), the project conversation (the
// coding agent) with the editor pane beside it on demand, terminals, status bar. src/project.js is the frame.
import { createTauriAdapter } from './adapter-tauri.js';
import { createMockAdapter } from './adapter-mock.js';
import { createRemoteAdapter, expandHome } from './adapter-remote.js';
import { openRemoteDialog, browseRemoteFolder, remoteProblem, keySetupDialog } from './remote-dialog.js';
import { ProjectShell, native, host } from './project.js';
import { startWeb } from './web-start.js';
import { webWelcome, webProjectSheet, createWaitingWatch, sidebarDrawer } from './web-ui.js';
import { EditorManager } from './editor.js';
import { FileTree, SearchPanel } from './tree.js';
import { TerminalPanel } from './terminal.js';
import { createAiPanel } from './agent/index.js';
import { LspManager } from './lsp.js';
import { loadSettings, saveSettings, openSettings, providerFrom, aiConfigured, initAi, followApp } from './settings.js';
import { el, icon, dialog, toast, relPath, baseName } from './ui.js';
import { GitPanel } from './git-panel.js';
import { commandPalette, picker, listProjectFiles, shortcutsDialog } from './palette.js';
import { isFarewell, startFarewell } from './farewell.js';
import { loadShared } from './ai-config.js';
import { Workspace } from './workspace.js';
import { HistoryView, commitView } from './history-view.js';
import { forEachDiagnostic } from '@codemirror/lint';

// The folder this window was opened for: code/index.html?folder=<path>, or ?remote=<ssh target>&folder=<path> for a
// folder on another computer (contract section 33), where files, search, git, the terminal and language servers go
// through ssh and the AI stays here.
const params = new URLSearchParams(location.search);
// WP-W1: the web build (scripts/build-code.mjs --web), served by Teknik Core at /code/. Its adapters work on a folder
// on a linked computer (through the Core) or in this browser (File System Access API); see web-start.js.
// eslint-disable-next-line no-undef
const WEB_BUILD = typeof __CODE_TARGET__ !== 'undefined' && __CODE_TARGET__ === 'web';
// Phase 19: on a phone linked to a computer (contracts section 46.7) the app's own Code view (code/index.html?link=1)
// works like the web build, with every Core call going through the encrypted phone link instead of a cookie.
const OVER_LINK = !WEB_BUILD && params.get('link') === '1';
const WEB = WEB_BUILD || OVER_LINK;
const web = WEB ? await startWeb(params, { link: OVER_LINK }) : null;
if (WEB) document.documentElement.dataset.web = '1';
if (OVER_LINK) document.documentElement.dataset.link = '1';
const remoteTarget = window.__TAURI__ && !WEB ? params.get('remote') : null;
const adapter = WEB ? web.adapter : !window.__TAURI__ ? createMockAdapter()
  : remoteTarget ? createRemoteAdapter({ T: window.__TAURI__, target: remoteTarget, browse: browseRemoteFolder })
    : createTauriAdapter();
// The old Teknik Code app's farewell build has one window and opens folders in place (no Code windows).
if (isFarewell()) delete adapter.openFolderWindow;
let settings = loadSettings();
// In a browser the AI is the Teknik Core this page comes from, with the signed-in session (web-host.js).
if (WEB) { settings.ai.mode = 'core'; settings.ai.coreUrl = location.origin; }
let root = null;
const $ = (id) => document.getElementById(id);

function applyTheme() {
  const t = settings.editor.theme;
  const html = document.documentElement;
  // 'system': the OS reading from the app (data-os-theme, shell/frame.js keeps it current) or the media query.
  if (t === 'system') {
    html.removeAttribute('data-theme-own');
    const os = html.getAttribute('data-os-theme');
    if (os === 'light' || os === 'dark') html.dataset.theme = os; else html.removeAttribute('data-theme');
  } else {
    html.setAttribute('data-theme-own', '');
    html.dataset.theme = t;
  }
  if (terminal) terminal.applyTheme();
}
window.addEventListener('teknik-native-theme', () => { if (settings.editor.theme === 'system') applyTheme(); });

const lsp = new LspManager({ adapter, root: () => root, settings: () => settings, onStatus: (s) => { $('st-lsp').textContent = s.message; $('st-lsp').dataset.state = s.state; } });
// Two editor groups (workspace.js): group 1 is `editor` (AI reviews, diffs), group 2 has its own manager.
const editor = new EditorManager({ host: $('editor-host'), adapter, lsp, onChange: (e) => onEditorChange(e, editor) });
const editor2 = new EditorManager({ host: $('editor-host-2'), adapter, lsp, onChange: (e) => onEditorChange(e, editor2) });
const editors = [editor, editor2];
for (const m of editors) m.confirmDiscard = (tab) => dialog({ title: `Close ${baseName(tab.path)}?`, message: 'It has changes that are not saved. They will be lost.', okText: 'Close without saving', danger: true });
const tree = new FileTree({ host: $('tree'), adapter, onOpen: (p) => openFile(p), moreMenu: (p, dir) => (shell ? shell.fileMenuItems(p, dir) : []), onRenamed: (a, b) => { for (const m of editors) m.renamed(a, b); gitRefreshSoon(); }, onRemoved: (p) => { for (const m of editors) m.removed(p); gitRefreshSoon(); }, decorate: (p, dir) => git.badgeFor(p, dir) });
const git = new GitPanel({ host: $('git'), adapter, getRoot: () => root, onOpenDiff: (p, f) => openDiff(p, f), onChanged: () => { tree.render(); updateGitStatus(); }, onHistory: () => openHistory() });
let gitTimer = null;
function gitRefreshSoon() { clearTimeout(gitTimer); gitTimer = setTimeout(() => git.refresh(), 250); }
function updateGitStatus() {
  const n = git.repo ? git.status.files.length : 0;
  $('git-count').hidden = !n; $('git-count').textContent = String(n);
  const br = git.repo && git.branches ? git.branches.current : null;
  $('st-branch').hidden = !br; $('st-branch').textContent = br ? `${br}${n ? ` (${n} changed)` : ''}` : '';
  if (shell) shell.branch(br, n);
  // The History tab follows new commits, branch switches and check outs.
  const tip = `${br}:${git.log && git.log[0] ? git.log[0].hash : ''}`;
  if (tip !== lastTip) { const was = lastTip; lastTip = tip; if (was !== null && history && ws.hasView('history')) history.load(); }
}
let lastTip = null;
async function openDiff(path, f) {
  try {
    if (f && f.index === 'D' || (f && f.work === 'D')) { toast('The file was deleted; nothing to show'); return; }
    ws.setMode('code');
    await ws.openFile(path, { group: 1 });
    const head = await adapter.git.headText(root, relPath(root, path).replace(/\\/g, '/'));
    if (head === null) { toast('New file: every line is new'); }
    if (editor.inReview()) { toast('Finish the AI review in this file first', 'bad'); return; }
    editor.showDiff(head === null ? '' : head);
  } catch (e) { toast(e.message || String(e), 'bad'); }
}
const search = new SearchPanel({ host: $('search'), adapter, getRoot: () => root, onOpen: (p, line, col) => openFile(p, line, col) });
let terminal = null;
let shell = null;
// The project page's hooks into the coding agent (src/agent/panel.js): its sessions are the sidebar's
// conversations, its questions count in Waiting for you, its changes open for review beside it, its commands show in
// the AI terminal.
const projectHooks = {
  onSessions: (list, title) => { if (shell) shell.renderConversations(list, title); },
  onPending: () => { if (shell) shell.renderWaitingCount(); },
  onAgentChange: (ch) => { if (shell) shell.agentChanged(ch); },
  afterExternalWrite: (p) => { if (shell) shell.reviewIfPending(p); },
  aiTerminal: (r) => { if (shell) shell.aiRan(r); },
  showAiTerminal: (id) => { if (shell) shell.showRun(id); },
};
// The AI opens what it changed in group 1, where its reviews are.
const ai = createAiPanel({ host: $('ai'), editor, adapter, getSettings: () => settings, getRoot: () => root, openSettings: () => showSettings(),
  openFile: (p, o) => openFile(p, { ...(o && typeof o === 'object' ? o : {}), group: 1 }), onFilesChanged: () => { tree.render(); gitRefreshSoon(); }, project: projectHooks });

for (const [id, name] of [['btn-palette', 'search'], ['btn-open', 'open'], ['btn-settings', 'gear'], ['tree-new-file', 'plus'], ['tree-new-folder', 'newfolder'], ['tree-refresh', 'refresh'], ['term-close', 'x']]) $(id).append(icon(name));

// Chat | Code, the docks and the editor groups (workspace.js).
const ws = new Workspace({ editor, editor2, adapter, getRoot: () => root,
  onMode: (m) => { if (m === 'chat') document.body.classList.remove('side-open'); updateStatus(); if (terminal) requestAnimationFrame(() => terminal.fit()); },
  onDocks: () => { if (terminal) terminal.fit(); for (const m of editors) m.view.requestMeasure(); },
  onFocus: () => { updateStatus(); updateReview(); },
  toggleTerminal: (on, opts) => toggleTerminal(on, opts),
  toggleDrawer: (on) => { const open = on !== undefined ? !!on : !document.body.classList.contains('side-open'); document.body.classList.toggle('side-open', open); $('btn-side').setAttribute('aria-expanded', String(open)); },
  focusAi: () => { if (ai.input && document.body.classList.contains('has-folder')) ai.input.focus(); } });

// History (an editor tab) and one commit's changes.
const history = new HistoryView({ adapter, getRoot: () => root,
  onShowChanges: (c) => showCommit(c),
  onAsk: (c) => {
    ws.toggleDock('right', true);
    if (ws.mode !== 'code' || !ws.dockShown('right') || getComputedStyle($('convo')).display === 'none') ws.setMode('chat');
    const q = `About commit ${c.hash.slice(0, 7)} ("${c.subject}"): what does it change, and why?`;
    ai.input.value = ai.input.value.trim() ? `${q}\n\n${ai.input.value}` : q;
    ai.input.focus(); ai.input.setSelectionRange(ai.input.value.length, ai.input.value.length);
  },
  onCheckout: (c) => checkoutCommit(c),
  onOpenFile: (rel) => { const sep = /\\/.test(root) && adapter.kind !== 'remote' ? '\\' : '/'; openFile(`${root.replace(/[\\/]+$/, '')}${sep}${rel.replace(/\//g, sep)}`); } });
function openHistory() {
  if (!root) { toast('Open a project first', 'bad'); return; }
  ws.setMode('code');
  const fresh = !ws.hasView('history');
  // Beside the open files when there is room, as in a split; else as a tab where the focus is.
  const g1 = ws.group(1);
  const group = fresh && !ws.split && g1.order.some((id) => id.startsWith('f:')) && innerWidth > 1100 ? 2 : undefined;
  ws.openView('history', { title: 'History', icon: 'history', node: history.node }, { group });
  if (fresh) history.load();
  requestAnimationFrame(() => history.draw());
}
async function showCommit(c) {
  if (!c) return;
  const id = `c:${c.hash}`;
  try {
    const patch = await adapter.git.commitPatch(root, c.hash);
    const g = ws.groupOfView('history');
    ws.openView(id, { title: `Changes in ${c.hash.slice(0, 7)}`, icon: 'branch', node: commitView({ commit: c, patch }) }, { group: g ? g.n : undefined });
  } catch (e) { toast(e.message || String(e), 'bad'); }
}
async function checkoutCommit(c) {
  const branch = c.refs.find((r) => r.kind === 'branch' && !r.head);
  const cur = c.refs.find((r) => r.head);
  if (cur) { toast(`${cur.name === 'HEAD' ? 'This commit' : cur.name} is already checked out`); return; }
  const target = branch ? branch.name : c.hash;
  const changed = git.repo ? git.status.files.filter((f) => !f.untracked).length : 0;
  const ok = await dialog({ title: branch ? `Switch to ${branch.name}?` : `Check out ${c.hash.slice(0, 7)}?`,
    message: `${branch ? `Your files change to the branch ${branch.name}.` : 'Your files change to this commit, with no branch checked out (new commits here belong to no branch until you make one).'}${changed ? ` You have ${changed} changed ${changed === 1 ? 'file' : 'files'}; git stops if they would be overwritten.` : ''}`,
    okText: branch ? 'Switch branch' : 'Check out' });
  if (!ok) return;
  try { await adapter.git.checkout(root, target); toast(branch ? `Switched to ${branch.name}` : `Checked out ${c.hash.slice(0, 7)}`); }
  catch (e) { toast(e.message || String(e), 'bad'); }
  await git.refresh(); history.load();
  for (const m of editors) for (const t of [...m.tabs]) if (!m.isDirty(t.path === m.active ? { ...t, state: m.view.state } : t)) {
    const text = await adapter.readFile(t.path).catch(() => null); if (text !== null && text !== t.saved) m.externalWrite(t.path, text);
  }
}

applyTheme();
editor.setFontSize(settings.editor.fontSize);
applyEditorPrefs();

function applyEditorPrefs() {
  const e = settings.editor;
  const fam = String(e.fontFamily || '').replace(/["\\;{}<>]/g, '').trim();
  document.documentElement.style.setProperty('--editor-font', fam ? `"${fam}", var(--mono)` : 'var(--mono)');
  editor.setWrap(!!e.wrap); editor.setIndent(e.tabSize || 2, e.insertSpaces !== false);
}

function showSettings() {
  openSettings({ settings, adapter, onSave: (s) => {
    const lspChanged = s.lsp !== settings.lsp;
    settings = s; applyTheme(); editor.setFontSize(s.editor.fontSize); applyEditorPrefs(); ai.refresh(); updateStatus();
    if (lspChanged) lsp.stopAll();
    toast('Settings saved');
  } });
}

// Opening a file switches to Code; an agent change waiting for it is marked for review (in group 1).
async function openFile(path, line, col) {
  let group;
  if (line && typeof line === 'object') ({ line, col, group } = line);
  try {
    ws.setMode('code');
    if (narrowNow()) { document.body.classList.remove('side-open'); if (!$('terminal-panel').hidden) toggleTerminal(false); }
    const g = await ws.openFile(path, { group });
    if (line) g.mgr.goto(line, col);
    if (shell && g.n === 1) shell.reviewIfPending(path);
  } catch (e) { toast(e.message || String(e), 'bad'); }
}
const narrowNow = () => matchMedia('(max-width: 700px)').matches;

async function openFolder(path) {
  if (!path) return;
  for (const m of editors) for (const t of [...m.tabs]) if (!(await m.close(t.path))) return;
  await lsp.stopAll();
  root = path;
  ws.reset(); lastTip = null;
  // The welcome list is for folders on this computer; remote folders have their own list (Rust keeps it).
  if (adapter.kind !== 'remote' && !WEB) { settings.recent = [path, ...(settings.recent || []).filter((p) => p !== path)].slice(0, 8); saveSettings(settings); }
  document.body.classList.add('has-folder');
  const on = adapter.kind === 'remote' ? ` on ${adapter.host}` : adapter.kind === 'computer' ? ` on ${adapter.computer}` : '';
  shell.opened(path);
  document.title = `${(WEB && adapter.displayName) || baseName(path)}${on} - Teknik`;
  quickFiles = null;
  ws.load(path);
  await tree.setRoot(path);
  git.refresh();
  if (terminal) await terminal.restart();
  updateStatus();
  if (ai.activate) ai.activate(); // the coding agent starts for this folder: it is the project's conversation
}

// In the desktop app each Code window shows one folder (label code-<hash of its path>), so opening another folder
// asks Rust for that folder's own window instead of reusing this one. The browser demo opens in place.
async function pickFolder() {
  if (WEB) { shell.openSheet(canOpenLocal() ? 'local' : 'linked'); return; }
  try {
    if (adapter.openFolderWindow) { await adapter.openFolderWindow(root, true); return; }
    const p = await adapter.pickFolder(); if (p) await openFolder(p);
  } catch (e) { toast(e.message || String(e), 'bad'); }
}
function openRecentFolder(p) {
  if (adapter.openFolderWindow) adapter.openFolderWindow(p, false).catch((e) => toast(e.message || String(e), 'bad'));
  else openFolder(p);
}
// "Open remote folder": an ssh target and a folder there; Rust opens that folder's own window.
async function openRemoteFolder() {
  if (!adapter.openRemote) { toast('Remote folders need the Teknik desktop app', 'bad'); return; }
  const r = await openRemoteDialog({ target: adapter.kind === 'remote' ? adapter.remote : '' });
  if (r) adapter.openRemote(r.target, r.folder).catch((e) => toast(e.message || String(e), 'bad'));
}

function renderTabs() { ws.render(); }
// Group 1 shows a view (History) instead of its file: the file's review and diff bars wait.
const g1File = () => { const g = ws.group(1); return !!(g.active && g.active.startsWith('f:')); };

function updateDiff() {
  const on = editor.inDiff() && g1File();
  $('diff-bar').hidden = !on;
  if (on) { const t = editor.activeTab(); $('diff-text').textContent = `Changes in ${relPath(root, t.path)} since the last commit (${editor.chunks()} ${editor.chunks() === 1 ? 'change' : 'changes'})`; }
}

function updateReview() {
  updateDiff();
  const on = editor.inReview() && g1File();
  $('review-bar').hidden = !on;
  const agent = on ? editor.agentReview() : null;
  $('review-bar').classList.toggle('agent', !!agent);
  $('review-accept').replaceChildren(agent ? 'Keep' : 'Accept all', ...(agent ? [el('kbd', { text: 'Ctrl Enter' })] : []));
  $('review-reject').textContent = agent ? 'Undo' : 'Reject all';
  if (agent) {
    // The conversation that made the change, named in the bar (RD3).
    $('review-text').replaceChildren(icon('spark'), agent.created ? 'Created in ' : 'Changed in ', el('b', { text: agent.title || 'the conversation' }), '. Review it in place.');
  } else if (on) { const n = editor.chunks(); $('review-text').textContent = `AI change ready: ${n} ${n === 1 ? 'change' : 'changes'} to review. Accept or reject each one inline.`; }
}

function updateStatus() {
  // The file in focus; when the focused group shows a view (History), the other group's file.
  const isFile = (x) => !!(x.active && x.active.startsWith('f:'));
  const g = isFile(ws.cur()) ? ws.cur() : ws.groups.find(isFile);
  const ed = g ? g.mgr : editor;
  const t = g ? ed.activeTab() : null;
  $('st-path').textContent = t ? relPath(root, t.path) : (root ? baseName(root) : 'No folder open');
  $('st-lang').textContent = t ? t.lang.name : '';
  const c = t ? ed.cursorInfo() : null;
  $('st-pos').textContent = c ? `Ln ${c.line}, Col ${c.col}` : '';
  $('st-indent').textContent = t ? (settings.editor.insertSpaces !== false ? `Spaces: ${settings.editor.tabSize || 2}` : `Tab size: ${settings.editor.tabSize || 2}`) : '';
  $('st-ai').textContent = aiConfigured(settings.ai) ? `AI: ${providerFrom(settings.ai).label}` : 'AI: not set up';
  const lg = t ? ed.isLarge() : null; $('st-large').hidden = !lg;
  if (lg) $('st-large').title = lg === 'plain' ? 'Large file mode: no syntax highlighting, bracket matching, autocomplete, folding or language server for this file' : 'Large file mode: bracket matching, autocomplete, folding and the language server are off for this file';
}

// A save that fails (a file changed on a linked computer meanwhile, a folder gone) says why and keeps the edit.
// Save in whichever group has the file (the group in focus when no path is given).
async function saveTab(path) {
  const m = path ? editors.find((x) => x.tabs.some((t) => t.path === path)) || editor : ws.curEditor();
  try { await m.save(path || m.active); } catch (e) { toast(e.message || String(e), 'bad'); }
}
let autosaveTimer = null;
function onEditorChange(e, m = editor) {
  if (e.type === 'tabs' || e.type === 'dirty' || e.type === 'saved' || e.type === 'saved-quiet') renderTabs();
  if (e.type === 'saved') { toast(`Saved ${baseName(e.path)}`); gitRefreshSoon(); }
  if (m === editor && (e.type === 'review' || e.type === 'dirty' || e.type === 'diff' || e.type === 'tabs')) updateReview();
  if (m === editor && e.type === 'review') ai.onReviewChange();
  if (m === editor && shell && (e.type === 'cursor' || e.type === 'tabs')) shell.selectionChanged();
  if (e.type === 'dirty' && settings.editor.autosave === 'delay') {
    clearTimeout(autosaveTimer);
    autosaveTimer = setTimeout(() => { for (const x of editors) if (x.active && !x.inReview() && x.isDirty({ ...x.activeTab(), state: x.view.state })) saveTab(x.active); }, 1200);
  }
  if (e.type === 'effects' || e.type === 'tabs' || e.type === 'saved' || e.type === 'saved-quiet') problemsSoon();
  if (e.type !== 'effects') updateStatus();
}
window.addEventListener('blur', () => {
  if (settings.editor.autosave !== 'focus') return;
  for (const m of editors) for (const t of m.tabs) { const st = t.path === m.active ? m.view.state : t.state; if (st.doc.toString() !== t.saved && !(t.review && !t.diff)) saveTab(t.path); }
});

// Problems: what the language servers report for the open files, in the status bar and the terminal dock's tab.
let problemsTimer = null;
function problemsSoon() { clearTimeout(problemsTimer); problemsTimer = setTimeout(renderProblems, 150); }
function renderProblems() {
  const list = [];
  for (const m of editors) for (const t of m.tabs) {
    const st = t.path === m.active ? m.view.state : t.state;
    try { forEachDiagnostic(st, (d, from) => list.push({ path: t.path, line: st.doc.lineAt(from).number, col: from - st.doc.lineAt(from).from + 1, severity: d.severity, message: d.message })); } catch { /* no lint state */ }
  }
  const n = list.length;
  $('st-problems').hidden = !root; $('st-problems').textContent = `${n} ${n === 1 ? 'problem' : 'problems'}`;
  $('st-problems').classList.toggle('has', n > 0);
  $('problems-count').hidden = !n; $('problems-count').textContent = String(n);
  $('problems').replaceChildren(...(n ? list.slice(0, 500).map((p) => el('button', { type: 'button', class: `prob ${p.severity}`, role: 'listitem', onclick: () => openFile(p.path, p.line, p.col) },
    el('span', { class: 'prob-sev', text: p.severity === 'error' ? 'Error' : p.severity === 'warning' ? 'Warning' : 'Note' }),
    el('span', { class: 'prob-msg', text: p.message }), el('span', { class: 'prob-at', text: `${relPath(root, p.path)}:${p.line}` })))
    : [el('p', { class: 'prob-none', text: 'No problems in the open files. Language servers report them as you edit.' })]));
}

// sidebar tabs
function showSide(which) {
  if (root && ws.mode === 'code' && !ws.state.left && !narrowNow()) ws.toggleDock('left', true);
  for (const b of document.querySelectorAll('.side-tab')) b.setAttribute('aria-selected', String(b.dataset.side === which));
  $('tree').hidden = which !== 'files'; $('search').hidden = which !== 'search'; $('git').hidden = which !== 'git'; $('tree-actions').hidden = which !== 'files';
  if (which === 'search') search.focus(editor.selection() ? editor.selection().text.split('\n')[0] : '');
  if (which === 'git') git.refresh();
}
// The terminal sits under the editor pane: your own terminal, and the AI terminal (what the agent ran, and for
// which conversation).
let termTab = 'shell';
async function openTerminal(tab = 'shell', { keepMode = false } = {}) {
  if (!keepMode) ws.setMode('code');
  $('terminal-panel').hidden = false;
  ws.bottomShown(true);
  termTab = tab === 'ai' || tab === 'problems' ? tab : 'shell';
  for (const b of document.querySelectorAll('.term-tab')) b.setAttribute('aria-selected', String(b.dataset.term === termTab));
  $('terminal').hidden = termTab !== 'shell'; $('ai-terminal').hidden = termTab !== 'ai'; $('problems').hidden = termTab !== 'problems'; $('term-restart').hidden = termTab !== 'shell';
  if (termTab === 'ai') { const log = $('ai-terminal'); log.scrollTop = log.scrollHeight; return; }
  if (termTab === 'problems') { renderProblems(); return; }
  if (!terminal) terminal = new TerminalPanel({ host: $('terminal'), adapter, getCwd: () => root });
  await terminal.start(); terminal.fit(); if (!keepMode) terminal.focus();
}
async function toggleTerminal(force, opts) {
  const panel = $('terminal-panel');
  const show = force !== undefined ? force : (panel.hidden || ws.mode !== 'code');
  if (show) await openTerminal(termTab, opts); else { panel.hidden = true; ws.bottomShown(false); }
}
// Ctrl+L: the selection goes into the conversation as a quote (the AI dock opens for it). With nothing selected it
// puts the cursor in the AI dock's message box (showing the dock if hidden), and a second press from there hides
// the dock again. In Chat it puts the cursor in the message box.
function askAi() {
  const g1 = ws.group(1);
  const sel = ws.mode === 'code' && ws.cur() === g1 && g1File() && editor.selection();
  if (sel && sel.text.trim()) {
    if (narrowNow()) ws.setMode('chat'); else ws.toggleDock('right', true);
    shell.quoteSelection(); return;
  }
  if (ws.mode !== 'code' || narrowNow()) { ws.setMode('chat'); ai.input.focus(); return; }
  if (ws.dockShown('right') && $('convo').contains(document.activeElement)) { ws.toggleDock('right', false); ws.focusEditor(); return; }
  if (!ws.dockShown('right')) ws.toggleDock('right', true);
  ai.input.focus();
}

document.querySelectorAll('.side-tab').forEach((b) => b.addEventListener('click', () => showSide(b.dataset.side)));
$('btn-open').addEventListener('click', () => shell.openSheet('local'));
$('welcome-open').addEventListener('click', pickFolder);
$('welcome-remote').addEventListener('click', openRemoteFolder);
$('btn-terminal').addEventListener('click', () => toggleTerminal());
$('st-branch').addEventListener('click', () => openHistory());
$('st-problems').addEventListener('click', () => openTerminal('problems'));
$('btn-settings').addEventListener('click', showSettings);
$('term-restart').addEventListener('click', () => terminal && terminal.restart());
$('term-close').addEventListener('click', () => toggleTerminal(false));
$('tree-new-file').addEventListener('click', () => tree.newFile());
$('tree-new-folder').addEventListener('click', () => tree.newFolder());
$('tree-refresh').addEventListener('click', () => tree.render());
$('review-accept').addEventListener('click', () => { if (editor.agentReview()) shell.keep(); else editor.acceptAll(); updateReview(); });
$('review-reject').addEventListener('click', () => { if (editor.agentReview()) shell.undo(); else editor.rejectAll(); updateReview(); });
$('diff-close').addEventListener('click', () => editor.closeDiff());
$('btn-palette').addEventListener('click', () => shell.searchEverything());

// One registry for the palette, the shortcuts list and the key bindings.
let quickFiles = null;
async function quickOpen() {
  if (!root) { pickFolder(); return; }
  if (!quickFiles) quickFiles = await listProjectFiles(adapter, root);
  picker({ placeholder: 'Go to file', empty: 'No file matches', items: quickFiles.map((p) => ({ label: relPath(root, p).replace(/\\/g, '/'), path: p })), onPick: (it) => openFile(it.path) });
}
async function switchBranchPicker() {
  if (!root || !git.repo) { toast('Open a git repository first', 'bad'); return; }
  const br = await adapter.git.branches(root);
  picker({ placeholder: 'Switch to branch', items: br.list.map((b) => ({ label: b, detail: b === br.current ? 'current' : '' })), onPick: (it) => git.switchTo(it.label) });
}
const COMMANDS = [
  { id: 'palette', title: 'Show all commands', keys: 'Ctrl+Shift+P', run: () => commandPalette(COMMANDS) },
  { id: 'quick-open', title: 'Go to file', keys: 'Ctrl+P', run: quickOpen },
  { id: 'search-everything', title: 'Search everything', keys: 'Ctrl+K', run: () => shell.searchEverything() },
  { id: 'open-folder', title: 'Open a project', keys: 'Ctrl+O', run: () => shell.openSheet('local') },
  { id: 'open-remote', title: 'Open a project over SSH', when: () => !!adapter.openRemote, run: () => shell.openSheet('ssh') },
  { id: 'new-conversation', title: 'New conversation', keys: 'Ctrl+N', run: () => shell.newConversation() },
  { id: 'waiting', title: 'Waiting for you', run: () => shell.openWaiting() },
  { id: 'back', title: 'Back to all conversations', when: () => !!host(), run: () => shell.toChat() },
  { id: 'save', title: 'Save', keys: 'Ctrl+S', when: () => !!ws.curEditor().active, run: () => saveTab() },
  { id: 'save-all', title: 'Save all', keys: 'Ctrl+Alt+S', when: () => editors.some((m) => m.tabs.length > 0), run: async () => { for (const m of editors) for (const t of [...m.tabs]) { const st = t.path === m.active ? m.view.state : t.state; if (st.doc.toString() !== t.saved) await saveTab(t.path); } } },
  { id: 'close-tab', title: 'Close tab', keys: 'Ctrl+W', when: () => ws.mode === 'code' && !!ws.cur().active, run: () => ws.closeActive() },
  { id: 'new-file', title: 'New file', keys: 'Ctrl+Alt+N', when: () => !!root, run: () => tree.newFile() },
  { id: 'find-files', title: 'Search in files', keys: 'Ctrl+Shift+F', run: () => showSide('search') },
  { id: 'show-files', title: 'Show files', keys: 'Ctrl+Shift+E', run: () => showSide('files') },
  { id: 'show-git', title: 'Show source control (Git)', keys: 'Ctrl+Shift+G', run: () => showSide('git') },
  { id: 'git-history', title: 'Git: History', when: () => !!root, run: () => openHistory() },
  { id: 'git-commit', title: 'Git: Commit', when: () => git.repo, run: () => { showSide('git'); git.msg.focus(); } },
  { id: 'git-stage-all', title: 'Git: Stage all changes', when: () => git.repo, run: () => git.stageAll() },
  { id: 'git-switch', title: 'Git: Switch branch', when: () => git.repo, run: switchBranchPicker },
  { id: 'git-diff', title: 'Git: Show changes in this file', when: () => git.repo && !!ws.curEditor().active, run: () => { const p = ws.curEditor().active; openDiff(p, git.byPath.get(relPath(root, p).replace(/\\/g, '/'))); } },
  { id: 'mode', title: 'Switch between Chat and Code', keys: 'Ctrl+E', when: () => !!root, run: () => ws.toggleMode() },
  { id: 'files-dock', title: 'Show or hide the files dock', keys: 'Ctrl+B', when: () => !!root, run: () => ws.toggleDock('left') },
  { id: 'terminal', title: 'Show or hide the terminal dock', keys: 'Ctrl+`', run: () => toggleTerminal() },
  { id: 'ai', title: 'Show or hide the AI dock (with a selection: add it to the conversation)', keys: 'Ctrl+L', run: askAi },
  { id: 'ai-terminal', title: 'Show the AI terminal', run: () => openTerminal('ai') },
  { id: 'problems', title: 'Show the problems', run: () => openTerminal('problems') },
  { id: 'split-right', title: 'Split the editor right', when: () => !!root && !ws.split, run: () => { ws.setMode('code'); ws.splitRight(); } },
  { id: 'move-tab', title: 'Move the tab to the other group', when: () => ws.split && !!ws.cur().active, run: () => ws.moveActive(ws.cur()) },
  { id: 'close-group', title: 'Close the second editor group', when: () => ws.split, run: () => ws.unsplit() },
  { id: 'keep', title: 'Keep the AI\'s change', keys: 'Ctrl+Enter', when: () => !!editor.agentReview(), run: () => { shell.keep(); updateReview(); } },
  { id: 'ai-project', title: 'AI: Change the project (multi-file)', when: () => !ai.sessionList, run: () => { ai.setMode('project'); ai.input.focus(); } },
  { id: 'settings', title: 'Open settings', keys: 'Ctrl+,', run: () => showSettings() },
  { id: 'wrap', title: 'Toggle word wrap', keys: 'Alt+Z', run: () => { settings.editor.wrap = !settings.editor.wrap; saveSettings(settings); applyEditorPrefs(); } },
  { id: 'theme', title: 'Toggle light and dark theme', run: () => { settings.editor.theme = document.documentElement.dataset.theme === 'light' || (!document.documentElement.dataset.theme && matchMedia('(prefers-color-scheme: light)').matches) ? 'dark' : 'light'; saveSettings(settings); applyTheme(); } },
  { id: 'shortcuts', title: 'Keyboard shortcuts', keys: 'Ctrl+/', run: () => shortcutsDialog(COMMANDS) },
  { id: 'updates', title: 'Check for updates', when: () => typeof adapter.checkUpdates === 'function', run: () => adapter.checkUpdates() },
];
function matchKeys(e, spec) {
  const parts = spec.split('+'); const key = parts.pop();
  const want = { ctrl: parts.includes('Ctrl'), shift: parts.includes('Shift'), alt: parts.includes('Alt') };
  if ((e.ctrlKey || e.metaKey) !== want.ctrl || e.shiftKey !== want.shift || e.altKey !== want.alt) return false;
  if (key === '`') return e.key === '`' || e.code === 'Backquote';
  if (key === ',') return e.key === ',';
  if (key === '/') return e.key === '/' || e.code === 'Slash';
  if (key === 'Enter') return e.key === 'Enter';
  return e.key.toLowerCase() === key.toLowerCase() || e.code === `Key${key.toUpperCase()}`;
}

// Capture phase: workbench shortcuts win over the editor's own keymap (e.g. Ctrl+Shift+F is project search, not find).
document.addEventListener('keydown', (e) => {
  if (document.querySelector('.pal-overlay, .dlg-overlay, .op-scrim')) return; // a dialog or picker has the keyboard
  if (!(e.ctrlKey || e.metaKey || e.altKey)) return;
  for (const c of COMMANDS) {
    if (!c.keys || !matchKeys(e, c.keys)) continue;
    if (c.when && !c.when()) return;
    e.preventDefault(); e.stopPropagation(); c.run(); return;
  }
}, true);
let leaving = false; // the person already said yes in the sidebar's question
const anyDirty = () => editors.some((m) => m.tabs.some((t) => m.isDirty(t.path === m.active ? { ...t, state: m.view.state } : t)));
window.addEventListener('beforeunload', (e) => { if (!leaving && anyDirty()) { e.preventDefault(); e.returnValue = ''; } });

shell = new ProjectShell({ adapter, editor, workspace: ws, openHistory: () => openHistory(), getRoot: () => root, getSettings: () => settings, getAi: () => ai, openFile, openTerminal,
  isDirty: anyDirty, setLeaving: () => { leaving = true; }, commands: () => COMMANDS,
  files: async () => { if (!quickFiles) quickFiles = await listProjectFiles(adapter, root); return quickFiles; },
  showSide, keySetupDialog, pickFolder, openRecentFolder, afterUndo: () => { tree.render(); gitRefreshSoon(); renderTabs(); updateReview(); },
  // WP-W1: the browser's places, and the waiting count on the app icon (with notifications when turned on).
  openSheetWeb: WEB ? (start) => webProjectSheet({ start: start === 'local' ? 'local' : 'linked', computers: web.computers.list, reason: web.computers.reason, leave: (fn) => shell.leave(fn) }) : undefined,
  onWaitingCount: WEB ? createWaitingWatch() : undefined });

// welcome screen
const recent = $('welcome-recent');
const renderRecent = () => recent.replaceChildren(...(settings.recent || []).map((p) => el('button', { class: 'recent', title: p, onclick: () => openRecentFolder(p) }, icon('folder'), el('span', { text: baseName(p) }), el('small', { text: p }))));
// Recent remote folders: in every desktop window (Rust keeps the list, newest first).
async function renderRemotes() {
  const box = $('welcome-remotes');
  const list = adapter.recentRemotes ? await adapter.recentRemotes().catch(() => []) : [];
  box.hidden = !list.length || adapter.kind === 'mock';
  box.replaceChildren(...(list.length ? [el('h2', { text: 'Recent remotes' })] : []), ...list.map((r) => el('button', { class: 'recent', title: `${r.target}:${r.path}`,
    onclick: () => adapter.openRemote(r.target, r.path).catch((e) => toast(e.message || String(e), 'bad')) },
  icon('folder'), el('span', { text: `${baseName(r.path) || r.path} on ${r.target}` }), el('small', { text: `${r.target}:${r.path}` }))));
}
if (WEB) webWelcome({ start: web });
else if (adapter.kind === 'remote') { recent.hidden = true; } else { renderRecent(); }
if (!WEB) renderRemotes();
if (!WEB) $('welcome-remote').hidden = adapter.kind === 'mock';
function canOpenLocal() { return typeof window.showDirectoryPicker === 'function' && !web.computers.list.length; }
sidebarDrawer(); // the files drawer on narrow windows: phones (web and the Android app), a folded foldable
// Why the agent is not here (a computer with sessions off, a folder in the browser): one line above the conversation.
if (adapter.agentMissing) $('ai').prepend(el('div', { class: 'agent-note web-agent-note', role: 'note', text: adapter.agentMissing }));
const startFolder = params.get('folder');
// Opened at a file (a chat's file link, contract section 40): ?file=<path inside the folder>&line=<n>.
const startFile = (() => {
  const f = params.get('file');
  if (!f || f.length > 1024 || /^(\/|[A-Za-z]:|\\)/.test(f) || f.split(/[\\/]/).includes('..')) return null;
  const line = Number(params.get('line')) || 0;
  return { file: f, line: line > 0 && line < 1e7 ? line : 0 };
})();
async function openStartFile() {
  if (!startFile || !root) return;
  const sep = adapter.kind !== 'remote' && /\\/.test(root) ? '\\' : '/';
  await openFile(`${root.replace(/[\\/]+$/, '')}${sep}${startFile.file.replace(/[\\/]/g, sep)}`, startFile.line || undefined);
}

// A remote window: connect first, then open the folder there. On failure the welcome area explains why, with
// "Try again" and, when the helper is missing, the install offer (never installs without the click).
async function connectRemote() {
  const status = $('st-remote');
  status.hidden = false; status.textContent = `ssh: ${adapter.remote}`; status.dataset.state = 'connecting';
  $('welcome-note').textContent = `Connecting to ${adapter.remote}...`;
  $('remote-problem').replaceChildren(); $('remote-problem').hidden = true; $('welcome-main').hidden = false;
  try {
    const hello = await adapter.connect();
    status.textContent = `ssh: ${adapter.host}`; status.dataset.state = 'ready'; status.title = `Connected to ${adapter.remote} (${hello.hostname || adapter.host})`;
    $('welcome-note').textContent = '';
    const folder = expandHome(startFolder || '~', hello.home);
    if (root && root === folder) { await tree.setRoot(folder); git.refresh(); } else { await openFolder(folder); await openStartFile(); }
  } catch (e) {
    status.dataset.state = 'error'; status.textContent = `ssh: ${adapter.remote} (not connected)`;
    showRemoteProblem(e);
  }
}
function showRemoteProblem(e) {
  $('welcome-note').textContent = '';
  $('welcome-main').hidden = true;
  const box = $('remote-problem');
  box.hidden = false;
  box.replaceChildren(remoteProblem({ err: e, host: adapter.remote, onRetry: connectRemote,
    onInstall: async () => {
      const btn = $('remote-install'); if (btn) { btn.disabled = true; btn.textContent = 'Installing...'; }
      try { await adapter.install(); toast(`Installed teknik on ${(e && e.host) || adapter.remote}`); await connectRemote(); }
      catch (err) { toast(err && err.message ? err.message : String(err), 'bad'); if (btn) { btn.disabled = false; btn.textContent = `Install teknik on ${(e && e.host) || adapter.remote}`; } }
    } }));
}
if (adapter.kind === 'remote') {
  adapter.onClosed((p) => {
    const status = $('st-remote');
    status.dataset.state = 'error'; status.textContent = `ssh: ${adapter.host} (disconnected)`; status.title = (p.log || []).join('\n');
    toast(p.reason || `The connection to ${adapter.host} closed`, 'bad');
  });
  $('st-remote').addEventListener('click', () => { if ($('st-remote').dataset.state === 'error') connectRemote(); });
  connectRemote();
} else if (WEB) { if (adapter.folder) openFolder(adapter.folder).then(openStartFile); }
else if (startFolder) openFolder(startFolder).then(openStartFile);
if (adapter.kind === 'mock') $('welcome-note').textContent = 'You are running Teknik Code in a browser, so it opens a demo project. The desktop app opens real folders.';
renderTabs(); updateStatus();
// The Open a project sheet on its SSH tab (the chat's "Open a project", Over SSH: __native/code?sheet=ssh).
if (params.get('sheet') === 'ssh' && adapter.openRemote) shell.openSheet('ssh', { target: params.get('target') || '', folder: params.get('folder') || '' });
// The Teknik Core sign-in is read from the app (not localStorage), so the AI label settles a moment after start.
// In the main window the AI is the chat's own (settings.followApp): no separate setup.
const aiReady = initAi(adapter, settings).then(() => followApp(adapter, settings, params)).then(() => { ai.refresh(); updateStatus(); adoptModelPicker(); shell.loadCore(); }).catch(() => {});

// The model picker sits in the title bar, as in the chat (the AI panel's own header is hidden in the project page).
function adoptModelPicker() {
  const sel = document.querySelector('#ai .ai-model');
  if (sel && sel.parentElement && sel.parentElement.id !== 'title-model') $('title-model').append(sel);
}
// Waiting for you counts the Core's questions too: read them again now and then while the page is open.
setInterval(() => { if (!document.hidden && shell) shell.loadWaiting(); }, 20000);

// Farewell build of the old Teknik Code app only: hand the settings over to Teknik and show the banner.
// After initAi: a Core key an older version kept in localStorage is in the credentials file by then.
if (isFarewell()) aiReady.then(() => startFarewell({ invoke: window.__TAURI__.core.invoke, getSettings: () => settings, loadShared, toast })).catch(() => {});

// test and debugging hook
window.__teknik = { adapter, editor, editor2, ws, history, openHistory, openFolder, openFile, toggleTerminal, openTerminal, ai, git, commands: COMMANDS, showSide, settings: () => settings, shell };
