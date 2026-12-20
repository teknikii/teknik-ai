// Settings: stored in localStorage (works in the Tauri webview and in browsers). Keys stay on this machine.
import { PRESETS, listModels } from './providers.js';
import { el, toast } from './ui.js';

const KEY = 'teknik.code.settings';
const DEFAULTS = {
  ai: { mode: 'own', preset: 'ollama', kind: 'openai', baseUrl: 'http://localhost:11434/v1', apiKey: '', model: '', coreUrl: '', coreKey: '', coreModel: 'coder' },
  editor: { fontSize: 14, wrap: false, theme: 'system', tabSize: 2, insertSpaces: true, fontFamily: '', autosave: 'off' },
  lsp: true, servers: {}, recent: [],
};

export function loadSettings() {
  try { const s = JSON.parse(localStorage.getItem(KEY) || '{}'); return { ...DEFAULTS, ...s, ai: { ...DEFAULTS.ai, ...(s.ai || {}) }, editor: { ...DEFAULTS.editor, ...(s.editor || {}) } }; } catch { return structuredClone(DEFAULTS); }
}
export function saveSettings(s) { try { localStorage.setItem(KEY, JSON.stringify(s)); } catch { /* storage off */ } }

// The provider object packages/providers expects, from the AI settings.
export function providerFrom(ai) {
  if (ai.mode === 'core') return { provider: { kind: 'openai', baseUrl: ai.coreUrl.replace(/\/+$/, '') + '/v1', apiKey: ai.coreKey, name: 'Teknik Core' }, model: ai.coreModel || 'coder', label: `Teknik Core, ${ai.coreModel || 'coder'}` };
  const preset = PRESETS.find((p) => p.id === ai.preset) || PRESETS[PRESETS.length - 1];
  return { provider: { kind: ai.kind || preset.kind, baseUrl: (ai.baseUrl || preset.baseUrl).replace(/\/+$/, ''), apiKey: ai.apiKey, name: preset.name }, model: ai.model, label: `${preset.name}${ai.model ? `, ${ai.model}` : ''}` };
}
export const aiConfigured = (ai) => (ai.mode === 'core' ? !!(ai.coreUrl && ai.coreKey) : !!((ai.baseUrl) && ai.model));

export function openSettings({ settings, onSave, adapter = null }) {
  const s = structuredClone(settings);
  const field = (label, input, hint) => el('label', { class: 'field' }, el('span', { class: 'field-label', text: label }), input, hint ? el('span', { class: 'field-hint', text: hint }) : null);
  const modeOwn = el('button', { type: 'button', class: 'seg', 'aria-pressed': String(s.ai.mode !== 'core'), text: 'Your own AI' });
  const modeCore = el('button', { type: 'button', class: 'seg', 'aria-pressed': String(s.ai.mode === 'core'), text: 'Teknik Core' });
  const preset = el('select', { name: 'preset' }, ...PRESETS.map((p) => el('option', { value: p.id, text: p.name, selected: p.id === s.ai.preset })));
  const baseUrl = el('input', { name: 'baseUrl', type: 'url', value: s.ai.baseUrl, spellcheck: 'false', placeholder: 'https://example.com/v1' });
  const apiKey = el('input', { name: 'apiKey', type: 'password', value: s.ai.apiKey, placeholder: 'Leave empty if your server has no key', autocomplete: 'off' });
  const model = el('input', { name: 'model', type: 'text', value: s.ai.model, list: 'model-list', spellcheck: 'false', placeholder: 'Model name' });
  const modelList = el('datalist', { id: 'model-list' });
  const loadBtn = el('button', { type: 'button', class: 'btn', text: 'Load models' });
  const help = el('p', { class: 'field-hint' });
  const coreUrl = el('input', { name: 'coreUrl', type: 'url', value: s.ai.coreUrl, placeholder: 'https://core.example.com', spellcheck: 'false' });
  const coreKey = el('input', { name: 'coreKey', type: 'password', value: s.ai.coreKey, placeholder: 'tk_...', autocomplete: 'off' });
  const coreModel = el('input', { name: 'coreModel', type: 'text', value: s.ai.coreModel, spellcheck: 'false' });
  const ownBox = el('div', { class: 'stack' }, field('Provider', preset), field('Address (base URL)', baseUrl), field('API key', apiKey, 'Stored on this computer only and sent only to this provider.'), field('Model', el('div', { class: 'row' }, model, loadBtn)), modelList, help);
  const coreBox = el('div', { class: 'stack' }, field('Core address', coreUrl), field('API key', coreKey, 'Create one in the Teknik app: Settings, API keys.'), field('Model', coreModel, 'coder, main, quick or any model your Core lists.'));
  const syncMode = () => { const core = s.ai.mode === 'core'; modeOwn.setAttribute('aria-pressed', String(!core)); modeCore.setAttribute('aria-pressed', String(core)); ownBox.hidden = core; coreBox.hidden = !core; };
  const syncPreset = () => { const p = PRESETS.find((x) => x.id === preset.value); if (p && p.baseUrl) baseUrl.value = p.baseUrl; s.ai.kind = p ? p.kind : 'openai'; help.textContent = p && p.help ? p.help.replace(/\{ORIGIN\}/g, location.origin) : ''; };
  modeOwn.onclick = () => { s.ai.mode = 'own'; syncMode(); };
  modeCore.onclick = () => { s.ai.mode = 'core'; syncMode(); };
  preset.onchange = syncPreset;
  loadBtn.onclick = async () => {
    loadBtn.disabled = true; loadBtn.textContent = 'Loading';
    try {
      const p = PRESETS.find((x) => x.id === preset.value);
      const ids = await listModels({ kind: p ? p.kind : 'openai', baseUrl: baseUrl.value.replace(/\/+$/, ''), apiKey: apiKey.value });
      modelList.replaceChildren(...ids.map((id) => el('option', { value: id })));
      if (!model.value && ids[0]) model.value = ids[0];
      toast(`${ids.length} models found`);
    } catch (e) { toast(`Could not load models: ${e.message || e}`, 'bad'); }
    loadBtn.disabled = false; loadBtn.textContent = 'Load models';
  };
  const fontSize = el('input', { type: 'number', min: '10', max: '28', value: String(s.editor.fontSize), name: 'fontSize' });
  const wrap = el('input', { type: 'checkbox', name: 'wrap', checked: s.editor.wrap });
  const theme = el('select', { name: 'theme' }, ...['system', 'dark', 'light'].map((t) => el('option', { value: t, text: t[0].toUpperCase() + t.slice(1), selected: s.editor.theme === t })));
  const lsp = el('input', { type: 'checkbox', name: 'lsp', checked: s.lsp });
  const tabSize = el('select', { name: 'tabSize' }, ...[2, 4, 8].map((n) => el('option', { value: String(n), text: String(n), selected: (s.editor.tabSize || 2) === n })));
  const insertSpaces = el('select', { name: 'insertSpaces' }, el('option', { value: 'spaces', text: 'Spaces', selected: s.editor.insertSpaces !== false }), el('option', { value: 'tabs', text: 'Tabs', selected: s.editor.insertSpaces === false }));
  const fontFamily = el('input', { name: 'fontFamily', type: 'text', value: s.editor.fontFamily || '', placeholder: 'Default (system monospace)', spellcheck: 'false' });
  const autosave = el('select', { name: 'autosave' }, ...[['off', 'Off'], ['delay', 'After a short pause'], ['focus', 'When the window loses focus']].map(([v, t]) => el('option', { value: v, text: t, selected: (s.editor.autosave || 'off') === v })));

  // Updates (desktop app only): the setting lives on the native side, read before every automatic check.
  const canUpdate = !!(adapter && typeof adapter.getAutoUpdates === 'function');
  const autoUpdates = el('input', { type: 'checkbox', name: 'autoUpdates', checked: true });
  if (canUpdate) adapter.getAutoUpdates().then((on) => { autoUpdates.checked = on !== false; }).catch(() => {});
  const updatesSection = canUpdate ? el('section', {}, el('h4', { text: 'Updates' }),
    el('label', { class: 'check' }, autoUpdates, 'Check for updates automatically'),
    el('p', { class: 'field-hint', text: 'Teknik Code only checks for a new version. It always asks before installing anything.' }),
    typeof adapter.checkUpdates === 'function' ? el('button', { type: 'button', class: 'btn', text: 'Check for updates', onclick: () => adapter.checkUpdates() }) : null) : null;

  const close = () => overlay.remove();
  const save = el('button', { class: 'btn primary', text: 'Save', onclick: () => {
    if (canUpdate) adapter.setAutoUpdates(autoUpdates.checked).catch((e) => toast(`Could not save the update setting: ${e.message || e}`, 'bad'));
    s.ai.preset = preset.value; s.ai.baseUrl = baseUrl.value.trim(); s.ai.apiKey = apiKey.value.trim(); s.ai.model = model.value.trim();
    s.ai.coreUrl = coreUrl.value.trim(); s.ai.coreKey = coreKey.value.trim(); s.ai.coreModel = coreModel.value.trim() || 'coder';
    s.editor.fontSize = Math.min(28, Math.max(10, Number(fontSize.value) || 14)); s.editor.wrap = wrap.checked; s.editor.theme = theme.value; s.lsp = lsp.checked;
    s.editor.tabSize = Number(tabSize.value) || 2; s.editor.insertSpaces = insertSpaces.value === 'spaces'; s.editor.fontFamily = fontFamily.value.trim().replace(/[;{}<>]/g, '').slice(0, 80); s.editor.autosave = autosave.value;
    saveSettings(s); onSave(s); close();
  } });
  const overlay = el('div', { class: 'dlg-overlay', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Settings', onmousedown: (e) => { if (e.target === overlay) close(); } },
    el('div', { class: 'dlg settings' },
      el('h3', { text: 'Settings' }),
      el('section', {}, el('h4', { text: 'AI' }), el('div', { class: 'segs' }, modeOwn, modeCore), ownBox, coreBox),
      el('section', {}, el('h4', { text: 'Editor' }),
        el('div', { class: 'row wrap' }, field('Font size', fontSize), field('Theme', theme), field('Tab size', tabSize), field('Indent with', insertSpaces)),
        el('div', { class: 'row wrap' }, field('Font', fontFamily), field('Save automatically', autosave)),
        el('label', { class: 'check' }, wrap, 'Wrap long lines')),
      el('section', {}, el('h4', { text: 'Language servers' }), el('label', { class: 'check' }, lsp, 'Start language servers for go to definition, rename and errors'),
        el('p', { class: 'field-hint', text: 'Uses servers already installed on this computer: typescript-language-server, rust-analyzer, pyright-langserver, gopls, clangd.' })),
      updatesSection,
      el('div', { class: 'dlg-actions' }, el('button', { class: 'btn', text: 'Cancel', onclick: close }), save)));
  overlay.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });
  document.body.append(overlay);
  syncMode(); if (!s.ai.baseUrl) syncPreset(); else { const p = PRESETS.find((x) => x.id === preset.value); help.textContent = p && p.help ? p.help.replace(/\{ORIGIN\}/g, location.origin) : ''; }
  (s.ai.mode === 'core' ? coreUrl : preset).focus();
}
