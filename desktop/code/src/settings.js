// Settings: stored in localStorage (works in the Tauri webview and in browsers). No keys are stored here:
// own-AI providers are the chat app's (ai-config.js) and the Teknik Core key is in the desktop app's credentials file
// (core-link.js).
import { PRESETS, listModels } from './providers.js';
import { el, toast } from './ui.js';
import { migrateLegacy, resolveOwn, loadShared, saveShared, newProviderId } from './ai-config.js';
import { session, loadCredentials, saveCredentials, clearCredentials, signIn, normCore, validCore } from './core-link.js';

const KEY = 'teknik.code.settings';
const DEFAULTS = {
  ai: { mode: 'own', providerId: null, model: '', coreUrl: '', coreModel: 'coder' },
  editor: { fontSize: 14, wrap: false, theme: 'system', tabSize: 2, insertSpaces: true, fontFamily: '', autosave: 'off' },
  lsp: true, servers: {}, recent: [],
};
let legacyCoreKey = null; // a key pasted into older versions, moved to the credentials file by initAi()

export function loadSettings() {
  let s;
  try { const raw = JSON.parse(localStorage.getItem(KEY) || '{}'); s = { ...DEFAULTS, ...raw, ai: { ...DEFAULTS.ai, ...(raw.ai || {}) }, editor: { ...DEFAULTS.editor, ...(raw.editor || {}) } }; } catch { return structuredClone(DEFAULTS); }
  if (s.ai.coreKey) { legacyCoreKey = String(s.ai.coreKey); delete s.ai.coreKey; }
  // Older versions kept their own provider here. A configured one moves into the shared list; an untouched default goes.
  if (s.ai.baseUrl && s.ai.model) {
    try { const cfg = loadShared(); if (migrateLegacy(s.ai, cfg)) { saveShared(cfg); saveSettings(s); } } catch { /* storage off: keep using it this time */ }
  }
  for (const k of ['preset', 'kind', 'baseUrl', 'apiKey']) if (k in s.ai && !s.ai.baseUrl) delete s.ai[k];
  return s;
}
export function saveSettings(s) {
  const out = { ...s, ai: { ...s.ai } };
  delete out.ai.coreKey; delete out.ai.apiKey;
  try { localStorage.setItem(KEY, JSON.stringify(out)); } catch { /* storage off */ }
}

// At start: read the Teknik Core sign-in, and move a key an older version kept in localStorage into it.
export async function initAi(adapter, settings) {
  await loadCredentials(adapter);
  if (legacyCoreKey) {
    const key = legacyCoreKey; legacyCoreKey = null;
    try {
      if (!session.creds && validCore(settings.ai.coreUrl) && /^tk_/.test(key)) await saveCredentials(adapter, { core: settings.ai.coreUrl, api_key: key });
      saveSettings(settings); // rewrites the stored settings without the key
    } catch { /* keep it in localStorage until it can be moved */ }
  }
}

// One app (WP-U1): the Code view uses the AI the chat uses, with no setup of its own. In the main window Rust adds
// to this page's address which one that is: ai=own (the chat app's own providers, shared on this origin) or
// ai=core&core=<origin> (the Teknik Core the chat is signed in to), plus link=<device code> once when the chat page
// has just approved a Code sign-in for that Core (the chat page has the session; this page collects the key).
// Returns 'own', 'core', or null when the address says nothing (an older build, a browser demo).
export async function followApp(adapter, settings, params, fetchImpl = fetch) {
  const ai = params.get('ai');
  if (ai === 'own') {
    if (settings.ai.mode !== 'own') { settings.ai.mode = 'own'; saveSettings(settings); }
    return 'own';
  }
  const core = normCore(params.get('core'));
  if (ai !== 'core' || !validCore(core)) return null;
  settings.ai.mode = 'core'; settings.ai.coreUrl = core;
  saveSettings(settings);
  const link = params.get('link');
  if (link && /^tkd_[\w-]+$/.test(link) && !session.keyFor(core)) {
    try {
      const r = await fetchImpl(`${core}/api/device/token`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ device_code: link }) });
      const tok = r.ok ? await r.json() : null;
      if (tok && /^tk_/.test(tok.api_key || '')) await saveCredentials(adapter, { core, api_key: tok.api_key, key_id: tok.key_id, name: tok.name, user: tok.user && tok.user.name });
    } catch { /* the panel says it is not signed in; opening Code from the chat again tries again */ }
  }
  // The link is used once: keep it out of reloads and the history.
  if (link) { params.delete('link'); try { history.replaceState(history.state, '', `${location.pathname}?${params}${location.hash}`); } catch { /* fine */ } }
  return 'core';
}

// The models the chat offers, for the AI panel's model picker. Core: the chat's model menu (/api/status models);
// own AI: the chat app's providers and their models. -> [{value, label}]
export async function appModels(ai, fetchImpl = fetch) {
  if (ai.mode === 'core') {
    const core = normCore(ai.coreUrl); const key = session.keyFor(core);
    if (!key) return [];
    try {
      const r = await fetchImpl(`${core}/api/status`, { headers: { authorization: `Bearer ${key}` } });
      const j = r.ok ? await r.json() : {};
      return (j.models || []).filter((m) => !m.deprecated).map((m) => ({ value: m.id, label: (m.label || m.id) + (m.available === false ? ' (offline)' : '') }));
    } catch { return []; }
  }
  let cfg = null; try { cfg = loadShared(); } catch { cfg = null; }
  const out = [];
  for (const p of (cfg && cfg.providers) || []) {
    const names = [...new Set([...(p.models || []).map((m) => (typeof m === 'string' ? m : m && m.id)).filter(Boolean), p.model].filter(Boolean))];
    for (const m of names) out.push({ value: `${p.id}::${m}`, label: `${p.name || 'AI'}, ${m}` });
  }
  return out;
}

// The provider object packages/providers expects, from the AI settings.
export function providerFrom(ai) {
  if (ai.mode === 'core') {
    const core = normCore(ai.coreUrl);
    return { provider: { kind: 'openai', baseUrl: `${core}/v1`, apiKey: session.keyFor(core) || '', name: 'Teknik Core' }, model: ai.coreModel || 'coder', label: `Teknik Core, ${ai.coreModel || 'coder'}` };
  }
  let own = null;
  try { own = resolveOwn(ai, loadShared()); } catch { own = null; }
  if (!own) return { provider: null, model: '', label: 'Not set up' };
  return own;
}
export const aiConfigured = (ai) => (ai.mode === 'core' ? !!(validCore(ai.coreUrl) && session.keyFor(ai.coreUrl)) : !!providerFrom(ai).provider);

export function openSettings({ settings, onSave, adapter = null }) {
  const s = structuredClone(settings);
  const web = !!(adapter && adapter.web);
  const field = (label, input, hint) => el('label', { class: 'field' }, el('span', { class: 'field-label', text: label }), input, hint ? el('span', { class: 'field-hint', text: hint }) : null);
  const modeOwn = el('button', { type: 'button', class: 'seg', 'aria-pressed': String(s.ai.mode !== 'core'), text: 'Your own AI' });
  const modeCore = el('button', { type: 'button', class: 'seg', 'aria-pressed': String(s.ai.mode === 'core'), text: 'Teknik Core' });

  // Own AI: the chat app's providers. Picking one here only chooses what the Code view uses.
  const cfg = (() => { try { return loadShared(); } catch { return { providers: [], activeProvider: null, settings: {} }; } })();
  const current = resolveOwn(s.ai, cfg);
  const providerSel = el('select', { name: 'providerId' },
    ...cfg.providers.map((p) => el('option', { value: p.id, text: p.name || p.baseUrl, selected: current && current.providerId === p.id })),
    el('option', { value: 'new', text: 'Add a provider', selected: !cfg.providers.length }));
  const preset = el('select', { name: 'preset' }, ...PRESETS.map((p) => el('option', { value: p.id, text: p.name, selected: p.id === 'ollama' })));
  const baseUrl = el('input', { name: 'baseUrl', type: 'url', value: '', spellcheck: 'false', placeholder: 'https://example.com/v1' });
  const apiKey = el('input', { name: 'apiKey', type: 'password', value: '', placeholder: 'Leave empty if your server has no key', autocomplete: 'off' });
  const model = el('input', { name: 'model', type: 'text', value: current ? current.model : '', list: 'model-list', spellcheck: 'false', placeholder: 'Model name' });
  const modelList = el('datalist', { id: 'model-list' });
  const loadBtn = el('button', { type: 'button', class: 'btn', text: 'Load models' });
  const help = el('p', { class: 'field-hint' });
  const newBox = el('div', { class: 'stack' }, field('Provider type', preset), field('Address (base URL)', baseUrl), field('API key', apiKey, 'Stored on this computer only and sent only to this provider.'), help);
  const ownBox = el('div', { class: 'stack' },
    el('p', { class: 'field-hint', text: 'These are the same providers Teknik uses for chat on this computer. Add or change one here or in Teknik, Settings, Providers.' }),
    field('Provider', providerSel), newBox, field('Model', el('div', { class: 'row' }, model, loadBtn)), modelList);
  const chosen = () => cfg.providers.find((p) => p.id === providerSel.value) || null;
  const fillModels = (ids) => modelList.replaceChildren(...ids.slice(0, 300).map((id) => el('option', { value: id })));
  const syncProvider = (first) => {
    const p = chosen(); newBox.hidden = !!p;
    fillModels(p && Array.isArray(p.models) ? p.models : []);
    if (first !== true) model.value = p ? (current && current.providerId === p.id ? current.model : p.model || '') : '';
  };
  const syncPreset = () => { const p = PRESETS.find((x) => x.id === preset.value); if (p && p.baseUrl) baseUrl.value = p.baseUrl; help.textContent = p && p.help ? p.help.replace(/\{ORIGIN\}/g, location.origin) : ''; };
  providerSel.onchange = () => syncProvider();
  preset.onchange = syncPreset;
  loadBtn.onclick = async () => {
    loadBtn.disabled = true; loadBtn.textContent = 'Loading';
    try {
      const p = chosen();
      const x = PRESETS.find((y) => y.id === preset.value);
      const ids = await listModels(p ? { kind: p.kind, baseUrl: String(p.baseUrl).replace(/\/+$/, ''), apiKey: p.apiKey || '' } : { kind: x ? x.kind : 'openai', baseUrl: baseUrl.value.replace(/\/+$/, ''), apiKey: apiKey.value });
      fillModels(ids);
      if (!model.value && ids[0]) model.value = ids[0];
      toast(`${ids.length} models found`);
    } catch (e) { toast(`Could not load models: ${e.message || e}`, 'bad'); }
    loadBtn.disabled = false; loadBtn.textContent = 'Load models';
  };

  // Teknik Core: sign in by approving this computer in Teknik (device link). The key never touches localStorage.
  const coreUrl = el('input', { name: 'coreUrl', type: 'url', value: s.ai.coreUrl, placeholder: 'https://core.example.com', spellcheck: 'false' });
  const coreKey = el('input', { name: 'coreKey', type: 'password', value: '', placeholder: 'tk_...', autocomplete: 'off' });
  const coreModel = el('input', { name: 'coreModel', type: 'text', value: s.ai.coreModel, spellcheck: 'false' });
  const coreStatus = el('p', { class: 'core-status', role: 'status' });
  const signInBtn = el('button', { type: 'button', class: 'btn primary', text: 'Sign in' });
  const signOutBtn = el('button', { type: 'button', class: 'btn', text: 'Sign out' });
  const linkCode = el('strong', { class: 'link-code' });
  const linkOpen = el('a', { class: 'btn', target: '_blank', rel: 'noopener noreferrer', text: 'Open the approval page' });
  const linkWait = el('p', { class: 'field-hint', role: 'status' });
  let linkAbort = null;
  const linkCancel = el('button', { type: 'button', class: 'btn', text: 'Cancel', onclick: () => { if (linkAbort) linkAbort.abort(); } });
  const linkBox = el('div', { class: 'link-box stack', hidden: true },
    el('p', { text: 'Approve this computer in Teknik: open Settings, API keys, or the approval page, and check that it shows this code.' }),
    el('div', { class: 'row wrap' }, linkCode, el('button', { type: 'button', class: 'btn', text: 'Copy code', onclick: () => navigator.clipboard.writeText(linkCode.textContent).then(() => toast('Copied')).catch(() => {}) }), linkOpen, linkCancel),
    linkWait);
  const showCore = () => {
    const c = session.creds;
    const same = c && normCore(c.core) === normCore(coreUrl.value);
    coreStatus.textContent = same ? `Signed in${c.user ? ` as ${c.user}` : ''}. Revoke this computer any time in Teknik, Settings, API keys.`
      : c ? `Signed in to ${c.core}, not to this address. Sign in again to use it.` : 'Not signed in.';
    signOutBtn.hidden = !c; signInBtn.textContent = same ? 'Sign in again' : 'Sign in';
  };
  coreUrl.addEventListener('input', showCore);
  signInBtn.onclick = async () => {
    if (!validCore(coreUrl.value)) { toast('Enter the address of your Teknik Core first, starting with http:// or https://', 'bad'); coreUrl.focus(); return; }
    linkAbort = new AbortController(); signInBtn.disabled = true; linkBox.hidden = false; linkCode.textContent = ''; linkWait.textContent = 'Asking your Core for a code';
    const host = adapter && typeof adapter.hostName === 'function' ? await adapter.hostName().catch(() => '') : '';
    try {
      await signIn({ adapter, core: coreUrl.value, host, signal: linkAbort.signal,
        onCode: (st) => { linkCode.textContent = st.user_code; linkOpen.href = st.verify_url_complete || st.verify_url; linkWait.textContent = 'Waiting for your approval'; },
        onWait: (w) => { linkWait.textContent = w === 'offline' ? 'Cannot reach your Core right now. Still trying.' : 'Waiting for your approval'; } });
      s.ai.coreUrl = normCore(coreUrl.value); s.ai.mode = 'core';
      toast('Signed in to your Teknik Core');
      linkBox.hidden = true;
    } catch (e) {
      if (e.name === 'AbortError') linkBox.hidden = true;
      else { linkWait.textContent = e.message || String(e); if (e.type === 'not_supported') keyBox.open = true; }
    }
    linkAbort = null; signInBtn.disabled = false; showCore();
  };
  signOutBtn.onclick = async () => {
    try { await clearCredentials(adapter); toast('Signed out. The key stays valid until you revoke it in Teknik, Settings, API keys.'); } catch (e) { toast(e.message || String(e), 'bad'); }
    showCore();
  };
  const keyBox = el('details', { class: 'key-box' }, el('summary', { text: 'Paste an API key instead' }),
    field('API key', coreKey, 'For a Core that cannot link devices. Create a key in Teknik, Settings, API keys. It is kept in the app, not in this page.'));
  const coreBox = el('div', { class: 'stack' }, field('Core address', coreUrl), coreStatus, el('div', { class: 'row wrap' }, signInBtn, signOutBtn), linkBox, keyBox,
    field('Model', coreModel, 'coder, main, quick or any model your Core lists.'));
  const syncMode = () => { const core = s.ai.mode === 'core'; modeOwn.setAttribute('aria-pressed', String(!core)); modeCore.setAttribute('aria-pressed', String(core)); ownBox.hidden = core; coreBox.hidden = !core; };
  modeOwn.onclick = () => { s.ai.mode = 'own'; syncMode(); };
  modeCore.onclick = () => { s.ai.mode = 'core'; syncMode(); };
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
    el('p', { class: 'field-hint', text: 'Teknik only checks for a new version. It always asks before installing anything.' }),
    typeof adapter.checkUpdates === 'function' ? el('button', { type: 'button', class: 'btn', text: 'Check for updates', onclick: () => adapter.checkUpdates() }) : null) : null;

  const close = () => { if (linkAbort) linkAbort.abort(); overlay.remove(); };
  // Own AI: a new provider goes into the shared list (chat sees it too). Returns false when something is missing.
  const saveOwn = () => {
    if (s.ai.mode === 'core') return true; // own-AI fields are left as they were
    if (providerSel.value === 'new') {
      const x = PRESETS.find((y) => y.id === preset.value) || PRESETS[PRESETS.length - 1];
      const untouched = !model.value.trim() && !apiKey.value.trim() && baseUrl.value.trim() === (x.baseUrl || '');
      if (untouched) return true; // the user only changed other settings
      if (!baseUrl.value.trim()) { toast('Enter the address of your AI provider', 'bad'); baseUrl.focus(); return false; }
      if (!model.value.trim()) { toast('Enter a model name, or press Load models', 'bad'); model.focus(); return false; }
      const p = { id: newProviderId(), preset: x.id, kind: x.kind, name: x.id === 'custom' ? 'Other (OpenAI-compatible)' : x.name, baseUrl: baseUrl.value.trim().replace(/\/+$/, ''),
        apiKey: apiKey.value.trim(), model: model.value.trim(), tools: true, thinking: false, models: [...modelList.children].map((o) => o.value) };
      cfg.providers.push(p); if (!cfg.activeProvider) cfg.activeProvider = p.id;
      try { saveShared(cfg); } catch (e) { toast(e.message || String(e), 'bad'); return false; }
      s.ai.providerId = p.id;
    } else s.ai.providerId = providerSel.value;
    s.ai.model = model.value.trim();
    return true;
  };
  const saveCore = async () => {
    s.ai.coreUrl = normCore(coreUrl.value); s.ai.coreModel = coreModel.value.trim() || 'coder';
    const k = coreKey.value.trim();
    if (!k) return true;
    if (!/^tk_[\w-]+$/.test(k)) { toast('That is not a Teknik API key (they start with tk_)', 'bad'); return false; }
    if (!validCore(s.ai.coreUrl)) { toast('Enter the address of your Teknik Core first', 'bad'); return false; }
    try { await saveCredentials(adapter, { core: s.ai.coreUrl, api_key: k }); } catch (e) { toast(`Could not keep the key: ${e.message || e}`, 'bad'); return false; }
    return true;
  };
  const save = el('button', { class: 'btn primary', text: 'Save', onclick: async () => {
    if (!saveOwn() || !(await saveCore())) return;
    if (canUpdate) adapter.setAutoUpdates(autoUpdates.checked).catch((e) => toast(`Could not save the update setting: ${e.message || e}`, 'bad'));
    s.editor.fontSize = Math.min(28, Math.max(10, Number(fontSize.value) || 14)); s.editor.wrap = wrap.checked; s.editor.theme = theme.value; s.lsp = lsp.checked;
    s.editor.tabSize = Number(tabSize.value) || 2; s.editor.insertSpaces = insertSpaces.value === 'spaces'; s.editor.fontFamily = fontFamily.value.trim().replace(/[;{}<>]/g, '').slice(0, 80); s.editor.autosave = autosave.value;
    saveSettings(s); onSave(s); close();
  } });
  const overlay = el('div', { class: 'dlg-overlay', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Settings', onmousedown: (e) => { if (e.target === overlay) close(); } },
    el('div', { class: 'dlg settings' },
      el('h3', { text: 'Settings' }),
      // WP-W1: in a browser the AI is the Teknik Core this page comes from, with the person's sign-in.
      web ? el('section', {}, el('h4', { text: 'AI' }), el('p', { class: 'field-hint', text: 'The AI is your Teknik Core\'s, the same as in your conversations. Providers and models are in Teknik, Settings, AI and models.' }),
        field('Model', coreModel, 'coder, main, quick or any model your Core lists.'))
        : el('section', {}, el('h4', { text: 'AI' }), el('div', { class: 'segs' }, modeOwn, modeCore), ownBox, coreBox),
      el('section', {}, el('h4', { text: 'Editor' }),
        el('div', { class: 'row wrap' }, field('Font size', fontSize), field('Theme', theme), field('Tab size', tabSize), field('Indent with', insertSpaces)),
        el('div', { class: 'row wrap' }, field('Font', fontFamily), field('Save automatically', autosave)),
        el('label', { class: 'check' }, wrap, 'Wrap long lines')),
      web ? el('section', {}, el('h4', { text: 'Language servers' }), el('p', { class: 'field-hint', text: 'Language servers are programs, so they run in the Teknik desktop app, not in a browser. Here the editor has highlighting, search and the AI.' }))
        : el('section', {}, el('h4', { text: 'Language servers' }), el('label', { class: 'check' }, lsp, 'Start language servers for go to definition, rename and errors'),
        el('p', { class: 'field-hint', text: 'Uses servers already installed on this computer (for a remote folder, on that computer): typescript-language-server, rust-analyzer, pyright-langserver, gopls, clangd.' })),
      updatesSection,
      el('div', { class: 'dlg-actions' }, el('button', { class: 'btn', text: 'Cancel', onclick: close }), save)));
  overlay.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });
  document.body.append(overlay);
  syncMode(); syncPreset(); syncProvider(true); showCore();
  (web ? coreModel : s.ai.mode === 'core' ? coreUrl : providerSel).focus();
}
