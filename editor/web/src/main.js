// Teknik Code workbench: file tree + search, tabs + editor, terminal, AI panel, status bar.
import { createTauriAdapter } from './adapter-tauri.js';
import { createMockAdapter } from './adapter-mock.js';
import { EditorManager } from './editor.js';
import { FileTree, SearchPanel } from './tree.js';
import { TerminalPanel } from './terminal.js';
import { AiPanel } from './ai.js';
import { LspManager } from './lsp.js';
import { loadSettings, saveSettings, openSettings, providerFrom, aiConfigured } from './settings.js';
import { el, icon, dialog, toast, relPath, baseName } from './ui.js';

const adapter = window.__TAURI__ ? createTauriAdapter() : createMockAdapter();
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
const tree = new FileTree({ host: $('tree'), adapter, onOpen: (p) => openFile(p), onRenamed: (a, b) => editor.renamed(a, b), onRemoved: (p) => editor.removed(p) });
const search = new SearchPanel({ host: $('search'), adapter, getRoot: () => root, onOpen: (p, line, col) => openFile(p, line, col) });
let terminal = null;
const ai = new AiPanel({ host: $('ai'), editor, getSettings: () => settings, getRoot: () => root, openSettings: () => showSettings() });

for (const [id, name] of [['btn-open', 'open'], ['btn-terminal', 'terminal'], ['btn-ai', 'ai'], ['btn-settings', 'gear'], ['tree-new-file', 'plus'], ['tree-new-folder', 'newfolder'], ['tree-refresh', 'refresh'], ['term-close', 'x']]) $(id).append(icon(name));

applyTheme();
editor.setFontSize(settings.editor.fontSize);

function showSettings() {
  openSettings({ settings, onSave: (s) => {
    const lspChanged = s.lsp !== settings.lsp;
    settings = s; applyTheme(); editor.setFontSize(s.editor.fontSize); editor.setWrap(s.editor.wrap); ai.refresh(); updateStatus();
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
  await tree.setRoot(path);
  if (terminal) await terminal.restart();
  updateStatus();
}

async function pickFolder() {
  try { const p = await adapter.pickFolder(); if (p) await openFolder(p); } catch (e) { toast(e.message || String(e), 'bad'); }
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

function updateReview() {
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
}

function onEditorChange(e) {
  if (e.type === 'tabs' || e.type === 'dirty' || e.type === 'saved') renderTabs();
  if (e.type === 'saved') toast(`Saved ${baseName(e.path)}`);
  if (e.type === 'review' || e.type === 'dirty') updateReview();
  updateStatus();
}

// sidebar tabs
function showSide(which) {
  for (const b of document.querySelectorAll('.side-tab')) b.setAttribute('aria-selected', String(b.dataset.side === which));
  $('tree').hidden = which !== 'files'; $('search').hidden = which !== 'search'; $('tree-actions').hidden = which !== 'files';
  if (which === 'search') search.focus(editor.selection() ? editor.selection().text.split('\n')[0] : '');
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

document.addEventListener('keydown', (e) => {
  const mod = e.ctrlKey || e.metaKey;
  if (!mod) return;
  const k = e.key.toLowerCase();
  if (k === 'o' && !e.shiftKey) { e.preventDefault(); pickFolder(); }
  else if (k === 'f' && e.shiftKey) { e.preventDefault(); showSide('search'); }
  else if (k === '`' || e.code === 'Backquote') { e.preventDefault(); toggleTerminal(); }
  else if (k === 'w' && !e.shiftKey) { if (editor.active) { e.preventDefault(); editor.close(editor.active); } }
  else if (k === 'n' && !e.shiftKey && root) { e.preventDefault(); tree.newFile(); }
  else if (k === 'l' && !e.shiftKey) { e.preventDefault(); toggleAi(true); ai.input.focus(); }
  else if (k === 's' && !e.shiftKey && editor.active) { e.preventDefault(); editor.save(); }
});
window.addEventListener('beforeunload', (e) => { if (editor.tabs.some((t) => editor.isDirty(t.path === editor.active ? { ...t, state: editor.view.state } : t))) { e.preventDefault(); e.returnValue = ''; } });

// welcome screen
const recent = $('welcome-recent');
const renderRecent = () => recent.replaceChildren(...(settings.recent || []).map((p) => el('button', { class: 'recent', title: p, onclick: () => openFolder(p) }, icon('folder'), el('span', { text: baseName(p) }), el('small', { text: p }))));
renderRecent();
if (adapter.kind === 'mock') $('welcome-note').textContent = 'You are running Teknik Code in a browser, so it opens a demo project. The desktop app opens real folders.';
document.body.classList.toggle('ai-open', !$('ai').hidden);
renderTabs(); updateStatus();

// test and debugging hook
window.__teknik = { adapter, editor, openFolder, openFile, toggleTerminal, ai, settings: () => settings };
