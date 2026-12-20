// Teknik Code workbench: file tree + search, tabs + editor, terminal, AI panel, status bar.
import { createTauriAdapter } from './adapter-tauri.js';
import { createMockAdapter } from './adapter-mock.js';
import { EditorManager } from './editor.js';
import { FileTree, SearchPanel } from './tree.js';
import { TerminalPanel } from './terminal.js';
import { AiPanel } from './ai.js';
import { LspManager } from './lsp.js';
import { loadSettings, saveSettings, openSettings, providerFrom, aiConfigured, initAi } from './settings.js';
import { el, icon, dialog, toast, relPath, baseName } from './ui.js';
import { GitPanel } from './git-panel.js';
import { commandPalette, picker, listProjectFiles, shortcutsDialog } from './palette.js';
import { isFarewell, startFarewell } from './farewell.js';
import { loadShared } from './ai-config.js';

const adapter = window.__TAURI__ ? createTauriAdapter() : createMockAdapter();
// The old Teknik Code app's farewell build has one window and opens folders in place (no Code windows).
if (isFarewell()) delete adapter.openFolderWindow;
let settings = loadSettings();
let root = null;
const $ = (id) => document.getElementById(id);

function applyTheme() {
  const t = settings.editor.theme;
  if (t === 'system') document.documentElement.removeAttribute('data-theme'); else document.documentElement.dataset.theme = t;
  if (terminal) terminal.applyTheme();
}

const lsp = new LspManager({ adapter, root: () => root, settings: () => settings, onStatus: (s) => { $('st-lsp').textContent = s.message; $('st-lsp').dataset.state = s.state; } });
const editor = new EditorManager({ host: $('editor-host'), adapter, lsp, onChange: (e) => onEditorChange(e) });
editor.confirmDiscard = (tab) => dialog({ title: `Close ${baseName(tab.path)}?`, message: 'It has changes that are not saved. They will be lost.', okText: 'Close without saving', danger: true });
const tree = new FileTree({ host: $('tree'), adapter, onOpen: (p) => openFile(p), onRenamed: (a, b) => { editor.renamed(a, b); gitRefreshSoon(); }, onRemoved: (p) => { editor.removed(p); gitRefreshSoon(); }, decorate: (p, dir) => git.badgeFor(p, dir) });
const git = new GitPanel({ host: $('git'), adapter, getRoot: () => root, onOpenDiff: (p, f) => openDiff(p, f), onChanged: () => { tree.render(); updateGitStatus(); } });
let gitTimer = null;
function gitRefreshSoon() { clearTimeout(gitTimer); gitTimer = setTimeout(() => git.refresh(), 250); }
function updateGitStatus() {
  const n = git.repo ? git.status.files.length : 0;
  $('git-count').hidden = !n; $('git-count').textContent = String(n);
  const br = git.repo && git.branches ? git.branches.current : null;
  $('st-branch').hidden = !br; $('st-branch').textContent = br ? `${br}${n ? ` (${n} changed)` : ''}` : '';
}
async function openDiff(path, f) {
  try {
    if (f && f.index === 'D' || (f && f.work === 'D')) { toast('The file was deleted; nothing to show'); return; }
    await editor.open(path);
    const head = await adapter.git.headText(root, relPath(root, path).replace(/\\/g, '/'));
    if (head === null) { toast('New file: every line is new'); }
    if (editor.inReview()) { toast('Finish the AI review in this file first', 'bad'); return; }
    editor.showDiff(head === null ? '' : head);
  } catch (e) { toast(e.message || String(e), 'bad'); }
}
const search = new SearchPanel({ host: $('search'), adapter, getRoot: () => root, onOpen: (p, line, col) => openFile(p, line, col) });
let terminal = null;
const ai = new AiPanel({ host: $('ai'), editor, adapter, getSettings: () => settings, getRoot: () => root, openSettings: () => showSettings(),
  openFile: (p) => openFile(p), onFilesChanged: () => { tree.render(); gitRefreshSoon(); } });

for (const [id, name] of [['btn-palette', 'command'], ['btn-open', 'open'], ['btn-terminal', 'terminal'], ['btn-ai', 'ai'], ['btn-settings', 'gear'], ['tree-new-file', 'plus'], ['tree-new-folder', 'newfolder'], ['tree-refresh', 'refresh'], ['term-close', 'x']]) $(id).append(icon(name));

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

async function openFile(path, line, col) {
  try { await editor.open(path); if (line) editor.goto(line, col); } catch (e) { toast(e.message || String(e), 'bad'); }
}

async function openFolder(path) {
  if (!path) return;
  for (const t of [...editor.tabs]) if (!(await editor.close(t.path))) return;
  await lsp.stopAll();
  root = path;
  settings.recent = [path, ...(settings.recent || []).filter((p) => p !== path)].slice(0, 8); saveSettings(settings);
  document.body.classList.add('has-folder');
  $('folder-name').textContent = baseName(path);
  $('folder-name').title = path;
  document.title = `${baseName(path)} - Teknik Code`;
  quickFiles = null;
  await tree.setRoot(path);
  git.refresh();
  if (terminal) await terminal.restart();
  updateStatus();
}

// In the desktop app each Code window shows one folder (label code-<hash of its path>), so opening another folder
// asks Rust for that folder's own window instead of reusing this one. The browser demo opens in place.
async function pickFolder() {
  try {
    if (adapter.openFolderWindow) { await adapter.openFolderWindow(root, true); return; }
    const p = await adapter.pickFolder(); if (p) await openFolder(p);
  } catch (e) { toast(e.message || String(e), 'bad'); }
}
function openRecentFolder(p) {
  if (adapter.openFolderWindow) adapter.openFolderWindow(p, false).catch((e) => toast(e.message || String(e), 'bad'));
  else openFolder(p);
}

function renderTabs() {
  const bar = $('tabs');
  bar.replaceChildren(...editor.tabs.map((t) => {
    const dirty = editor.isDirty(t.path === editor.active ? { ...t, state: editor.view.state } : t);
    return el('div', { class: `tab${t.path === editor.active ? ' active' : ''}${dirty ? ' dirty' : ''}`, role: 'tab', 'aria-selected': String(t.path === editor.active), title: t.path,
      onclick: () => editor.activate(t.path), onauxclick: (e) => { if (e.button === 1) editor.close(t.path); } },
      el('span', { class: 'tab-name', text: baseName(t.path) }),
      el('button', { class: 'tab-close', 'aria-label': `Close ${baseName(t.path)}`, onclick: (e) => { e.stopPropagation(); editor.close(t.path); } }, el('span', { class: 'dot' }), icon('x')));
  }));
  $('editor-empty').hidden = editor.tabs.length > 0;
}

function updateDiff() {
  const on = editor.inDiff();
  $('diff-bar').hidden = !on;
  if (on) { const t = editor.activeTab(); $('diff-text').textContent = `Changes in ${relPath(root, t.path)} since the last commit (${editor.chunks()} ${editor.chunks() === 1 ? 'change' : 'changes'})`; }
}

function updateReview() {
  updateDiff();
  const on = editor.inReview();
  $('review-bar').hidden = !on;
  if (on) { const n = editor.chunks(); $('review-text').textContent = `AI change ready: ${n} ${n === 1 ? 'change' : 'changes'} to review. Accept or reject each one inline.`; }
}

function updateStatus() {
  const t = editor.activeTab();
  $('st-path').textContent = t ? relPath(root, t.path) : (root ? baseName(root) : 'No folder open');
  $('st-lang').textContent = t ? t.lang.name : '';
  const c = t ? editor.cursorInfo() : null;
  $('st-pos').textContent = c ? `Ln ${c.line}, Col ${c.col}` : '';
  $('st-ai').textContent = aiConfigured(settings.ai) ? `AI: ${providerFrom(settings.ai).label}` : 'AI: not set up';
  const lg = editor.isLarge(); $('st-large').hidden = !lg;
  if (lg) $('st-large').title = lg === 'plain' ? 'Large file mode: no syntax highlighting, bracket matching, autocomplete, folding or language server for this file' : 'Large file mode: bracket matching, autocomplete, folding and the language server are off for this file';
}

let autosaveTimer = null;
function onEditorChange(e) {
  if (e.type === 'tabs' || e.type === 'dirty' || e.type === 'saved' || e.type === 'saved-quiet') renderTabs();
  if (e.type === 'saved') { toast(`Saved ${baseName(e.path)}`); gitRefreshSoon(); }
  if (e.type === 'review' || e.type === 'dirty' || e.type === 'diff' || e.type === 'tabs') updateReview();
  if (e.type === 'review') ai.onReviewChange();
  if (e.type === 'dirty' && settings.editor.autosave === 'delay') {
    clearTimeout(autosaveTimer);
    autosaveTimer = setTimeout(() => { if (editor.active && !editor.inReview() && editor.isDirty({ ...editor.activeTab(), state: editor.view.state })) editor.save(); }, 1200);
  }
  updateStatus();
}
window.addEventListener('blur', () => {
  if (settings.editor.autosave !== 'focus') return;
  for (const t of editor.tabs) { const st = t.path === editor.active ? editor.view.state : t.state; if (st.doc.toString() !== t.saved && !(t.review && !t.diff)) editor.save(t.path); }
});

// sidebar tabs
function showSide(which) {
  for (const b of document.querySelectorAll('.side-tab')) b.setAttribute('aria-selected', String(b.dataset.side === which));
  $('tree').hidden = which !== 'files'; $('search').hidden = which !== 'search'; $('git').hidden = which !== 'git'; $('tree-actions').hidden = which !== 'files';
  if (which === 'search') search.focus(editor.selection() ? editor.selection().text.split('\n')[0] : '');
  if (which === 'git') git.refresh();
}
async function toggleTerminal(force) {
  const panel = $('terminal-panel');
  const show = force !== undefined ? force : panel.hidden;
  panel.hidden = !show;
  if (show) { if (!terminal) terminal = new TerminalPanel({ host: $('terminal'), adapter, getCwd: () => root }); await terminal.start(); terminal.fit(); terminal.focus(); }
}
function toggleAi(force) { const p = $('ai'); p.hidden = force !== undefined ? !force : !p.hidden; document.body.classList.toggle('ai-open', !p.hidden); }

document.querySelectorAll('.side-tab').forEach((b) => b.addEventListener('click', () => showSide(b.dataset.side)));
$('btn-open').addEventListener('click', pickFolder);
$('welcome-open').addEventListener('click', pickFolder);
$('btn-terminal').addEventListener('click', () => toggleTerminal());
$('btn-ai').addEventListener('click', () => toggleAi());
$('btn-settings').addEventListener('click', showSettings);
$('term-restart').addEventListener('click', () => terminal && terminal.restart());
$('term-close').addEventListener('click', () => toggleTerminal(false));
$('tree-new-file').addEventListener('click', () => tree.newFile());
$('tree-new-folder').addEventListener('click', () => tree.newFolder());
$('tree-refresh').addEventListener('click', () => tree.render());
$('review-accept').addEventListener('click', () => { editor.acceptAll(); updateReview(); });
$('review-reject').addEventListener('click', () => { editor.rejectAll(); updateReview(); });
$('diff-close').addEventListener('click', () => editor.closeDiff());
$('btn-palette').addEventListener('click', () => commandPalette(COMMANDS));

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
  { id: 'open-folder', title: 'Open folder', keys: 'Ctrl+O', run: pickFolder },
  { id: 'save', title: 'Save', keys: 'Ctrl+S', when: () => !!editor.active, run: () => editor.save() },
  { id: 'save-all', title: 'Save all', keys: 'Ctrl+Alt+S', when: () => editor.tabs.length > 0, run: async () => { for (const t of editor.tabs) { const st = t.path === editor.active ? editor.view.state : t.state; if (st.doc.toString() !== t.saved) await editor.save(t.path); } } },
  { id: 'close-tab', title: 'Close tab', keys: 'Ctrl+W', when: () => !!editor.active, run: () => editor.close(editor.active) },
  { id: 'new-file', title: 'New file', keys: 'Ctrl+N', when: () => !!root, run: () => tree.newFile() },
  { id: 'find-files', title: 'Search in files', keys: 'Ctrl+Shift+F', run: () => showSide('search') },
  { id: 'show-files', title: 'Show files', keys: 'Ctrl+Shift+E', run: () => showSide('files') },
  { id: 'show-git', title: 'Show source control (Git)', keys: 'Ctrl+Shift+G', run: () => showSide('git') },
  { id: 'git-commit', title: 'Git: Commit', when: () => git.repo, run: () => { showSide('git'); git.msg.focus(); } },
  { id: 'git-stage-all', title: 'Git: Stage all changes', when: () => git.repo, run: () => git.stageAll() },
  { id: 'git-switch', title: 'Git: Switch branch', when: () => git.repo, run: switchBranchPicker },
  { id: 'git-diff', title: 'Git: Show changes in this file', when: () => git.repo && !!editor.active, run: () => openDiff(editor.active, git.byPath.get(relPath(root, editor.active).replace(/\\/g, '/'))) },
  { id: 'terminal', title: 'Toggle terminal', keys: 'Ctrl+`', run: () => toggleTerminal() },
  { id: 'ai', title: 'Ask the AI', keys: 'Ctrl+L', run: () => { toggleAi(true); ai.input.focus(); } },
  { id: 'ai-project', title: 'AI: Change the project (multi-file)', run: () => { toggleAi(true); ai.setMode('project'); ai.input.focus(); } },
  { id: 'settings', title: 'Open settings', keys: 'Ctrl+,', run: () => showSettings() },
  { id: 'wrap', title: 'Toggle word wrap', keys: 'Alt+Z', run: () => { settings.editor.wrap = !settings.editor.wrap; saveSettings(settings); applyEditorPrefs(); } },
  { id: 'theme', title: 'Toggle light and dark theme', run: () => { settings.editor.theme = document.documentElement.dataset.theme === 'light' || (!document.documentElement.dataset.theme && matchMedia('(prefers-color-scheme: light)').matches) ? 'dark' : 'light'; saveSettings(settings); applyTheme(); } },
  { id: 'shortcuts', title: 'Keyboard shortcuts', keys: 'Ctrl+K', run: () => shortcutsDialog(COMMANDS) },
  { id: 'updates', title: 'Check for updates', when: () => typeof adapter.checkUpdates === 'function', run: () => adapter.checkUpdates() },
];
function matchKeys(e, spec) {
  const parts = spec.split('+'); const key = parts.pop();
  const want = { ctrl: parts.includes('Ctrl'), shift: parts.includes('Shift'), alt: parts.includes('Alt') };
  if ((e.ctrlKey || e.metaKey) !== want.ctrl || e.shiftKey !== want.shift || e.altKey !== want.alt) return false;
  if (key === '`') return e.key === '`' || e.code === 'Backquote';
  if (key === ',') return e.key === ',';
  return e.key.toLowerCase() === key.toLowerCase() || e.code === `Key${key.toUpperCase()}`;
}

// Capture phase: workbench shortcuts win over the editor's own keymap (e.g. Ctrl+Shift+F is project search, not find).
document.addEventListener('keydown', (e) => {
  if (document.querySelector('.pal-overlay, .dlg-overlay')) return; // a dialog or picker has the keyboard
  if (!(e.ctrlKey || e.metaKey || e.altKey)) return;
  for (const c of COMMANDS) {
    if (!c.keys || !matchKeys(e, c.keys)) continue;
    if (c.when && !c.when()) return;
    e.preventDefault(); e.stopPropagation(); c.run(); return;
  }
}, true);
window.addEventListener('beforeunload', (e) => { if (editor.tabs.some((t) => editor.isDirty(t.path === editor.active ? { ...t, state: editor.view.state } : t))) { e.preventDefault(); e.returnValue = ''; } });

// welcome screen
const recent = $('welcome-recent');
const renderRecent = () => recent.replaceChildren(...(settings.recent || []).map((p) => el('button', { class: 'recent', title: p, onclick: () => openRecentFolder(p) }, icon('folder'), el('span', { text: baseName(p) }), el('small', { text: p }))));
renderRecent();
// The folder this window was opened for (Rust builds the address as code/index.html?folder=<path>).
const startFolder = new URLSearchParams(location.search).get('folder');
if (startFolder) openFolder(startFolder);
if (adapter.kind === 'mock') $('welcome-note').textContent = 'You are running Teknik Code in a browser, so it opens a demo project. The desktop app opens real folders.';
document.body.classList.toggle('ai-open', !$('ai').hidden);
renderTabs(); updateStatus();
// The Teknik Core sign-in is read from the app (not localStorage), so the AI label settles a moment after start.
const aiReady = initAi(adapter, settings).then(() => { ai.refresh(); updateStatus(); }).catch(() => {});

// Farewell build of the old Teknik Code app only: hand the settings over to Teknik and show the banner.
// After initAi: a Core key an older version kept in localStorage is in the credentials file by then.
if (isFarewell()) aiReady.then(() => startFarewell({ invoke: window.__TAURI__.core.invoke, getSettings: () => settings, loadShared, toast })).catch(() => {});

// test and debugging hook
window.__teknik = { adapter, editor, openFolder, openFile, toggleTerminal, ai, git, commands: COMMANDS, showSide, settings: () => settings };
