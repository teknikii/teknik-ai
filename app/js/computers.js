// Computers and models (RD2): one page for everything that answers you. On the left, This computer (desktop app),
// the computers linked to this Teknik Core and the providers; on the right, the one you picked. "Add a computer or
// provider" connects a Teknik Core, pairs a computer, or adds a provider. Replaces Settings > Computers and
// Providers and the separate This computer window.
//
// Addresses: /models, /models/this[/<section>], /models/pc/<name>[/<tab>], /models/provider/<id>, /models/add.
// The page renders into the thread like the other pages (crew, images, files) and closes itself when another page
// replaces the thread.
import { api, backendKind, localData } from './api.js';
import { el, ICONS, copyText } from './render.js';
import * as localCfg from './local/config.js';
import { providerForm } from './local/provider-form.js';
import { hereAvailable, hereStatus, mountHere, sectionOf } from './here.js';
import { phoneText, phoneComputer, phoneCoreHere } from './android-core.js';
import { computerModels, modelsText } from './model-count.js';
import { isThisComputer } from './this-computer.js';
import { listEngines, engineDetail } from './engines.js';
import { sheet as openSheet } from './models-ui.js';
import { connectCore, isBundled, currentChoice, savedChoice } from './connect.js';

const ALIASES = ['main', 'coder', 'quick']; // model roles a provider can stand in for (Core mode)
const enc = encodeURIComponent;

export function createComputers(ctx) {
  let view = null; // {kind, id, sub, detail}
  let pageEl = null; let listEl = null; let detailEl = null; let detail = null;
  let engines = []; let providers = []; let browsers = null; let here = null; let hereState = null; let enabled = true;
  const local = () => backendKind() === 'local';
  const toast = (m, k) => ctx.toast(m, k);
  const isOpen = () => document.body.classList.contains('models-view');

  function pathOf(v) {
    if (!v || !v.kind) return '/models';
    if (v.kind === 'this') return `/models/this${v.sub && v.sub !== 'home' ? `/${v.sub}` : ''}`;
    if (v.kind === 'pc') return `/models/pc/${enc(v.id)}${v.sub && v.sub !== 'overview' ? `/${v.sub}` : ''}`;
    if (v.kind === 'provider') return `/models/provider/${enc(v.id)}`;
    if (v.kind === 'add') return '/models/add';
    return '/models';
  }
  function parse(path) {
    const m = String(path || '').replace(/^#/, '').match(/^\/models(?:\/([^/?#]+))?(?:\/([^/?#]+))?(?:\/([^/?#]+))?\/?$/);
    if (!m) return null;
    const dec = (x) => { try { return decodeURIComponent(x); } catch { return null; } };
    if (!m[1]) return { kind: null };
    if (m[1] === 'this') return { kind: 'this', sub: m[2] || 'home' };
    if (m[1] === 'pc' && m[2]) return { kind: 'pc', id: dec(m[2]), sub: m[3] || 'overview' };
    if (m[1] === 'provider' && m[2]) return { kind: 'provider', id: dec(m[2]) };
    if (m[1] === 'add') return { kind: 'add' };
    return { kind: null };
  }

  function leave() {
    if (!isOpen()) return;
    document.body.classList.remove('models-view');
    closeDetail();
    pageEl = null;
  }
  function closeDetail() { if (detail && detail.close) detail.close(); detail = null; if (here) { here.close(); here = null; } }

  /** Open the page at a /models address. Returns false when the address is not one of its own. */
  function open(path = '/models', { push = true } = {}) {
    const v = parse(path);
    if (!v || !enabled) return false;
    ctx.setDrawer(false);
    if (!isOpen() || !pageEl || !pageEl.isConnected) {
      ctx.onEnter();
      document.body.classList.add('models-view');
      build();
    }
    select(v, { push });
    return true;
  }

  function build() {
    listEl = el('nav', { class: 'cm-list', 'aria-label': 'Computers and providers' });
    detailEl = el('section', { class: 'cm-detail', 'aria-live': 'polite' });
    const add = el('button', { type: 'button', class: 'btn btn-sm', 'data-action': 'add-computer', html: `${ICONS.plus}<span>Add</span>`, title: 'Add a computer or provider', onclick: () => openAdd() });
    pageEl = el('div', { class: 'cm-page' },
      el('div', { class: 'cm-col' }, el('div', { class: 'cm-col-head' }, el('span', { text: 'Where your AI runs' }), add), listEl),
      detailEl);
    ctx.thread.replaceChildren(pageEl);
    ctx.setTitle('Computers and models');
    const gone = new MutationObserver(() => { if (pageEl && !pageEl.isConnected) { gone.disconnect(); leave(); } });
    gone.observe(ctx.thread, { childList: true });
    renderList();
    load();
  }

  async function load() {
    if (!local()) {
      // Paired browsers only when this Core has the extension endpoint (status features.browser_endpoints).
      const pairedBrowsers = async () => {
        const st = ctx.getStatus() || await api.get('/api/status').catch(() => null);
        return st && st.features && st.features.browser_endpoints ? api.get('/api/browser/endpoints').catch(() => null) : null;
      };
      const [e, p, b] = await Promise.all([listEngines().catch(() => null), api.get('/api/providers').catch(() => null), pairedBrowsers()]);
      // Browsers paired through the Teknik extension (core/browser-endpoint.js); null when this Core has none.
      browsers = b && Array.isArray(b.data) ? b.data : null;
      // Not the owner, or an older Core: the computers it reports in its status, still openable.
      if (!e && !ctx.getStatus() && !load.retried) { load.retried = true; setTimeout(() => { if (pageEl && pageEl.isConnected) load(); }, 800); }
      engines = (e && e.data) || ((ctx.getStatus() || {}).nodes || []).map((n) => ({ name: n.name, version: n.version, models: n.models || [], installed: n.installed || (n.capabilities && n.capabilities.installed) || null, local: !!(n.local || (n.capabilities && n.capabilities.local)) })); providers = (p && p.data) || [];
    } else {
      providers = localCfg.load().providers.map((x) => ({ ...x, local: true }));
      engines = []; browsers = null;
    }
    if (hereAvailable() && !hereState) { const st = await hereStatus(); hereState = st ? { status: st } : null; }
    renderList();
    // /models with nothing picked: the first thing in the list.
    if (view && !view.kind && pageEl && firstView().kind !== 'add') select(firstView(), { push: false, replace: true });
  }
  function firstView() {
    if (hereAvailable()) return { kind: 'this', sub: 'home' };
    if (engines.length) return { kind: 'pc', id: engines[0].name, sub: 'overview' };
    if (providers.length) return { kind: 'provider', id: String(providers[0].id) };
    return { kind: 'add' };
  }

  function row({ kind, id, title, badge, sub, state, icon, here = false }) {
    const on = view && view.kind === kind && (kind === 'this' || String(view.id) === String(id));
    const a = el('a', { class: `cm-row${on ? ' on' : ''}`, href: pathOf({ kind, id }), 'aria-current': on ? 'page' : null, 'data-kind': kind, 'data-id': id || '' },
      el('span', { class: 'cm-ico', html: icon }),
      el('span', { class: 'cm-txt' }, el('span', { class: 'cm-t' }, el('span', { class: 'cm-name', text: title }), here ? el('span', { class: 'cm-here', text: phoneText('this computer') }) : null, badge ? el('span', { class: 'cm-badge', text: badge }) : null),
        el('span', { class: 'cm-sub' }, state ? el('span', { class: `cm-dot ${state}` }) : null, el('span', { text: sub || '' }))));
    a.addEventListener('click', (e) => { e.preventDefault(); select({ kind, id, sub: kind === 'this' ? 'home' : kind === 'pc' ? 'overview' : undefined }); });
    return a;
  }
  const nativeHere = () => { const n = window.teknikNative; return !!(n && n.apiVersion >= 2 && typeof n.openComputer === 'function' && ['windows', 'macos', 'linux'].includes(n.platform) && !(n.features && n.features.coreHere === false)); };
  function renderList() {
    if (!listEl) return;
    const rows = [];
    if (hereAvailable()) {
      const st = hereState && hereState.status; const s = hereState && hereState.state;
      const n = s ? s.models.installed.length : null;
      const sub = s ? (s.mode === 'attach' ? `Lends its GPU${n != null ? `, ${n} ${n === 1 ? 'model' : 'models'}` : ''}` : s.mode ? `Teknik Core, ${n} ${n === 1 ? 'model' : 'models'}` : 'Setting up')
        : st ? (st.on ? (st.phase === 'downloading' ? 'Downloading Teknik Core' : 'Teknik Core') : st.supported === false ? 'Cannot run Teknik Core' : 'Teknik Core is off') : 'Teknik Core';
      const state = s ? (s.engine.status === 'running' ? 'on' : s.engine.status === 'error' ? 'bad' : '') : st && st.on ? 'on' : '';
      rows.push(row({ kind: 'this', title: phoneText('This computer'), badge: null, sub, state, icon: ICONS.pc }));
    }
    else if (nativeHere()) {
      // A Teknik Core page in the desktop app: This computer opens in the app's own page (it alone may control it).
      const a = el('a', { class: 'cm-row', href: '#', 'data-kind': 'this-native', 'data-id': '' },
        el('span', { class: 'cm-ico', html: ICONS.pc }),
        el('span', { class: 'cm-txt' }, el('span', { class: 'cm-t' }, el('span', { class: 'cm-name', text: 'This computer' })), el('span', { class: 'cm-sub' }, el('span', { text: 'Teknik Core on this computer' }))));
      a.addEventListener('click', (e) => { e.preventDefault(); window.teknikNative.openComputer('home'); });
      rows.push(a);
    }
    else if (phoneComputer()) {
      // A Teknik Core page in the Android app, with Teknik Core on the phone: This phone is in the app's own page.
      const a = el('a', { class: 'cm-row', href: '#', 'data-kind': 'this-native', 'data-id': '' },
        el('span', { class: 'cm-ico', html: ICONS.pc }),
        el('span', { class: 'cm-txt' }, el('span', { class: 'cm-t' }, el('span', { class: 'cm-name', text: 'This phone' })), el('span', { class: 'cm-sub' }, el('span', { text: 'Teknik Core on this phone' }))));
      a.addEventListener('click', (e) => { e.preventDefault(); phoneComputer().openComputer('home'); });
      rows.push(a);
    }
    for (const e of engines) {
      // Model files on that computer (js/model-count.js): the same count as the sidebar and Settings.
      rows.push(row({ kind: 'pc', id: e.name, title: e.name, here: isThisComputer(e), sub: e.offline ? 'Offline' : `${modelsText(computerModels(e))}${e.update_available ? ', update available' : ''}`, state: e.offline ? '' : 'on', icon: ICONS.server }));
    }
    if (!local() && !engines.length && !hereAvailable() && !nativeHere()) rows.push(el('p', { class: 'cm-empty', text: 'No computer is linked to this Teknik Core yet.' }));
    if (browsers && browsers.length) {
      rows.push(el('div', { class: 'cm-sh', text: 'Your browsers' }));
      for (const b of browsers) {
        const forget = el('button', { type: 'button', class: 'cm-forget', text: 'Unpair', title: `Unpair ${b.name}: it can no longer be used by Teknik until you pair it again` });
        forget.addEventListener('click', async () => {
          if (!confirm(`Unpair ${b.name}? Teknik can no longer use this browser until you pair the extension again.`)) return;
          try { await api.del(`/api/browser/endpoints/${encodeURIComponent(b.id)}`); toast(`${b.name} unpaired`); load(); } catch (err) { toast(err.message, 'error'); }
        });
        rows.push(el('div', { class: 'cm-row cm-browser', 'data-kind': 'browser', 'data-id': String(b.id) },
          el('span', { class: 'cm-ico', html: ICONS.globe }),
          el('span', { class: 'cm-txt' }, el('span', { class: 'cm-t' }, el('span', { class: 'cm-name', text: b.name })),
            el('span', { class: 'cm-sub' }, b.connected ? el('span', { class: 'cm-dot on' }) : null, el('span', { text: b.connected ? 'Connected' : 'Not connected' }))),
          forget));
      }
    }
    rows.push(el('div', { class: 'cm-sh', text: 'Providers' }));
    for (const p of providers) {
      const sub = p.local ? `${p.model || 'no model'}${p.apiKey ? ', your key' : ''}` : `${p.default_model || 'no model'}${p.has_key ? `, key ending ${p.key_last4}` : ''}${p.enabled === false ? ', off' : ''}`;
      rows.push(row({ kind: 'provider', id: String(p.id), title: p.name, sub, icon: ICONS.globe }));
    }
    if (!providers.length) rows.push(el('p', { class: 'cm-empty', text: 'None yet.' }));
    rows.push(el('button', { type: 'button', class: 'cm-add', html: `${ICONS.plus}<span>Add a computer or provider</span>`, onclick: () => openAdd() }));
    listEl.replaceChildren(...rows);
  }

  function select(v, { push = true, replace = false } = {}) {
    if (!v.kind) {
      view = v; renderList();
      if (engines.length || providers.length || hereAvailable()) { select(firstView(), { push: false, replace: true }); return; }
      closeDetail(); detailEl.replaceChildren(addPanel());
      if (location.pathname !== '/models') history[push ? 'pushState' : 'replaceState']({ models: '/models' }, '', '/models');
      return;
    }
    if (v.kind === 'add') { view = { kind: null }; const f = firstView(); if (f.kind !== 'add') select(f, { push: false }); else detailEl.replaceChildren(addPanel()); openAdd(); return; }
    const same = view && view.kind === v.kind && String(view.id) === String(v.id);
    view = v;
    const target = pathOf(v);
    if (location.pathname !== target) { if (replace || !push) history.replaceState({ models: target }, '', target); else history.pushState({ models: target }, '', target); }
    renderList();
    if (v.kind === 'this') {
      if (same && here) { here.go(sectionOf(v.sub).page, sectionOf(v.sub).anchor); return; }
      closeDetail();
      if (!hereAvailable()) { detailEl.replaceChildren(el('div', { class: 'cm-pane' }, el('h1', { text: 'This computer' }), el('p', { class: 'mmuted', text: 'Teknik Core on this computer is set up in the Teknik desktop app.' }))); return; }
      const box = el('div', { class: 'cm-pane cm-here' });
      detailEl.replaceChildren(box);
      here = mountHere(box, {
        section: v.sub, toast,
        onStartOver: () => { closeDetail(); select({ kind: 'this', sub: 'home' }, { replace: true }); if (ctx.openSetup) ctx.openSetup('here'); },
        onState: (s) => { hereState = { ...(hereState || {}), state: s }; renderList(); if (ctx.onHereState) ctx.onHereState(s); },
        onSection: (sec) => { view = { kind: 'this', sub: sec }; const t = pathOf(view); if (location.pathname !== t) history.replaceState({ models: t }, '', t); },
      });
      return;
    }
    closeDetail();
    const box = el('div', { class: 'cm-pane' });
    detailEl.replaceChildren(box);
    if (v.kind === 'pc') {
      detail = engineDetail(box, v.id, { toast, tab: v.sub, openFiles: ctx.openFiles,
        onTab: (t) => { view = { kind: 'pc', id: v.id, sub: t }; const p = pathOf(view); if (location.pathname !== p) history.replaceState({ models: p }, '', p); } });
    } else if (v.kind === 'provider') {
      providerPane(box, v.id);
    }
  }

  // ---------- providers (moved from Settings > Providers) ----------
  async function loadSettings() { return api.get('/api/settings'); }
  async function saveSettings(patch) { const s = await api.patch('/api/settings', patch); if (ctx.onSettingsChanged) ctx.onSettingsChanged(s); return s; }
  const changed = async () => { if (ctx.onProvidersChanged) ctx.onProvidersChanged(); await load(); };

  async function providerPane(box, id) {
    if (local()) return localProviderPane(box, id);
    const testModels = async (c) => {
      const body = c.coreId ? { id: c.coreId, base_url: c.baseUrl, ...(c.apiKey ? { api_key: c.apiKey } : {}) } : { kind: c.kind, base_url: c.baseUrl, api_key: c.apiKey, name: c.name };
      const r = await api.post('/api/providers/test', body);
      if (!r.ok) throw new Error(r.error || 'Could not connect');
      return r.models;
    };
    let p = null; let s = {};
    if (id !== 'new') {
      try { const [r, st] = await Promise.all([api.get('/api/providers'), loadSettings()]); p = r.data.find((x) => String(x.id) === String(id)) || null; s = st; } catch (e) { box.replaceChildren(el('div', { class: 'notice', text: e.message })); return; }
      if (!p) { box.replaceChildren(el('div', { class: 'notice', text: 'That provider is gone.' })); return; }
    }
    const aliases = s.aliases || {};
    const usedBy = p ? ALIASES.filter((a) => aliases[a] && String(aliases[a].provider_id) === String(p.id)) : [];
    const initial = p ? { id: String(p.id), coreId: p.id, preset: p.preset || 'custom', kind: p.kind, name: p.name, baseUrl: p.base_url, apiKey: '', model: p.default_model || '', thinking: p.thinking, models: p.models || [] } : null;
    const head = [el('h1', { text: p ? p.name : 'Add a provider' }),
      el('p', { class: 'cm-lead', text: p ? `${p.base_url}. ${p.has_key ? `Key ending in ${p.key_last4}, encrypted on your Teknik Core.` : 'No key.'} Model ids: ${p.slug}:<model>` : 'An API key (OpenAI, Anthropic, OpenRouter, Gemini and more) or any OpenAI-compatible server, like Ollama or LM Studio on your network. Your computers are used first when they are online; providers take over when they are not.' })];
    const actions = [];
    if (p) {
      const on = el('input', { type: 'checkbox', 'aria-label': `Use ${p.name}`, checked: p.enabled !== false });
      on.addEventListener('change', async () => { try { await api.patch(`/api/providers/${p.id}`, { enabled: on.checked }); await changed(); } catch (e) { on.checked = !on.checked; toast(e.message, 'error'); } });
      actions.push(el('label', { class: 'cm-switch' }, el('span', { class: 'switch' }, on, el('span')), el('span', { text: 'On' })));
      if (usedBy.length !== ALIASES.length && p.default_model) {
        actions.push(el('button', { type: 'button', class: 'btn', text: 'Use for Teknik', onclick: async () => {
          try { await saveSettings({ aliases: Object.fromEntries(ALIASES.map((a) => [a, { provider_id: p.id, model: p.default_model }])) }); await changed(); toast(`Teknik uses ${p.name} when your computers are off`); providerPane(box, id); } catch (e) { toast(e.message, 'error'); }
        } }));
      } else if (usedBy.length) actions.push(el('span', { class: 'badge', text: 'Used for Teknik' }));
      actions.push(el('button', { type: 'button', class: 'btn btn-danger', text: 'Remove', onclick: async () => {
        if (!confirm(`Remove ${p.name}? Its saved API key is deleted from your Core.`)) return;
        try {
          if (usedBy.length) await saveSettings({ aliases: Object.fromEntries(usedBy.map((a) => [a, null])) });
          await api.del(`/api/providers/${p.id}`); await changed(); select({ kind: null });
        } catch (e) { toast(e.message, 'error'); }
      } }));
    }
    box.replaceChildren(...head, actions.length ? el('div', { class: 'cm-actions' }, ...actions) : null,
      providerForm({ initial, mode: 'core', keyLast4: p && p.has_key ? p.key_last4 : null, testModels, toast, saveLabel: p ? 'Save' : 'Add provider',
        onCancel: () => (p ? providerPane(box, id) : select({ kind: null })),
        onSave: async (np) => {
          const body = { name: np.name, kind: np.kind, preset: np.preset, base_url: np.baseUrl, default_model: np.model, thinking: !!np.thinking, models: np.models || [] };
          if (np.apiKey) body.api_key = np.apiKey;
          const saved = p ? await api.patch(`/api/providers/${p.id}`, body) : await api.post('/api/providers', body);
          const st = await loadSettings();
          if (!p && !Object.keys(st.aliases || {}).length && saved.default_model) {
            await saveSettings({ aliases: Object.fromEntries(ALIASES.map((a) => [a, { provider_id: saved.id, model: saved.default_model }])) });
          }
          toast(`${np.name} saved`); await changed(); select({ kind: 'provider', id: String(saved.id) }, { push: !p });
        } }));
  }
  function localProviderPane(box, id) {
    const cfg = localCfg.load();
    const p = id === 'new' ? null : cfg.providers.find((x) => String(x.id) === String(id));
    if (id !== 'new' && !p) { box.replaceChildren(el('div', { class: 'notice', text: 'That provider is gone.' })); return; }
    const active = localCfg.activeProvider(cfg);
    const st = (ctx.getStatus() || {}); const reach = p && (st.providers || []).find((x) => x.id === p.id);
    const actions = [];
    if (p) {
      if (!(active && active.id === p.id)) actions.push(el('button', { type: 'button', class: 'btn', text: 'Use for new conversations', onclick: async () => { localCfg.update((c) => { c.activeProvider = p.id; c.settings.default_model = localCfg.modelId(p.id, p.model); }); await changed(); toast(`New conversations use ${p.name}`); localProviderPane(box, id); } }));
      else actions.push(el('span', { class: 'badge', text: 'Default' }));
      actions.push(el('button', { type: 'button', class: 'btn btn-danger', text: 'Remove', onclick: async () => {
        if (!confirm(`Remove ${p.name}? Its API key is deleted from this app.`)) return;
        localCfg.update((c) => { c.providers = c.providers.filter((x) => x.id !== p.id); if (c.activeProvider === p.id) c.activeProvider = c.providers[0] ? c.providers[0].id : null; if (c.settings.default_model && c.settings.default_model.startsWith(`${p.id}::`)) c.settings.default_model = null; });
        localData.forgetProbe(p.id); await changed(); select({ kind: null });
      } }));
    }
    box.replaceChildren(el('h1', { text: p ? p.name : 'Add a provider' }),
      el('p', { class: 'cm-lead', text: p ? `${p.model || 'no model'} at ${p.baseUrl}${reach ? `. ${reach.ok ? 'Connected' : 'Not reachable'}` : ''}. The key stays in this app and goes only to this provider.` : 'The AI that answers you: an API key from any provider, or a model server on your computer or network (Ollama, llama.cpp, LM Studio). Keys stay in this app and go only to the provider they belong to.' }),
      actions.length ? el('div', { class: 'cm-actions' }, ...actions) : null,
      providerForm({ initial: p, toast, saveLabel: p ? 'Save' : 'Add provider', onCancel: () => (p ? localProviderPane(box, id) : select({ kind: null })), onSave: async (np) => {
        localCfg.update((c) => {
          const i = c.providers.findIndex((x) => x.id === np.id);
          if (i >= 0) c.providers[i] = np; else c.providers.push(np);
          if (!c.activeProvider || !c.providers.some((x) => x.id === c.activeProvider)) c.activeProvider = np.id;
          if (c.activeProvider === np.id) c.settings.default_model = localCfg.modelId(np.id, np.model);
        });
        localData.forgetProbe(np.id); toast(`${np.name} saved`); await changed(); select({ kind: 'provider', id: String(np.id) }, { push: !p });
      } }));
  }

  // ---------- Add a computer or provider ----------
  function addPanel() {
    return el('div', { class: 'cm-pane' }, el('h1', { text: 'Computers and models' }),
      el('p', { class: 'cm-lead', text: 'Nothing answers you yet. Add a computer that runs Teknik Core, or a provider with your own key.' }),
      el('div', { class: 'cm-actions' }, el('button', { type: 'button', class: 'btn btn-primary', text: 'Add a computer or provider', onclick: () => openAdd() })));
  }
  function openAdd() {
    let s = null;
    const msg = el('p', { class: 'cm-msg', role: 'status' });
    const say = (t, bad) => { msg.textContent = t; msg.classList.toggle('bad', !!bad); };
    const parts = [];
    const n = window.teknikNative;
    // Connect this app to a Teknik Core. The desktop app keeps the address; a remote page asks the app to change it.
    const bundled = isBundled(ctx.coreServesThis && ctx.coreServesThis());
    if (bundled || local()) {
      const url = el('input', { class: 'input', id: 'add-core-url', type: 'url', inputmode: 'url', autocomplete: 'url', placeholder: 'https://core.example.com or http://192.168.1.20:3000', 'aria-label': 'Teknik Core address' });
      if (currentChoice() === 'core') url.value = savedChoice();
      const form = el('form', { class: 'cm-add-form' }, el('div', { class: 'mrow' }, url, el('button', { type: 'submit', class: 'btn btn-primary', id: 'add-core-go', text: 'Connect' })), msg);
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        if (bundled) { await connectCore(url.value, say); return; }
        // A browser: open that Core's own web app.
        const v = url.value.trim(); if (!v) return;
        const href = /^https?:\/\//i.test(v) ? v : `https://${v}`;
        say(`Opening ${href}...`); location.href = href;
      });
      parts.push(el('section', { class: 'cm-add-part' }, el('h3', { text: 'Connect to a Teknik Core' }),
        el('p', { class: 'mmuted', text: 'Your conversations, projects and tools move to that Teknik Core: one you run, or one someone gave you access to. Type its address.' }), form));
    } else if (n && n.apiVersion >= 2 && typeof n.changeServer === 'function') {
      parts.push(el('section', { class: 'cm-add-part' }, el('h3', { text: 'Use another Teknik Core' }),
        el('p', { class: 'mmuted', text: 'Switch this app to another Teknik Core, or to your own AI.' }),
        el('div', { class: 'mrow' }, el('button', { type: 'button', class: 'btn', text: 'Change server', onclick: () => n.changeServer() }))));
    }
    // Link a computer to this Teknik Core (it runs models for it).
    if (!local()) {
      const out = el('div', { class: 'pair-out' });
      const btn = el('button', { class: 'btn btn-primary', type: 'button', text: 'Make a pairing code' });
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        try {
          const r = await api.post('/api/nodes/pair-codes', {});
          const mins = Math.max(1, Math.round((new Date(r.expires_at) - Date.now()) / 60000));
          out.replaceChildren(el('p', { class: 'pair-code', text: r.code }),
            el('p', { class: 'mmuted', text: `In Teknik on that computer: Computers and models, This computer, Lend this computer's GPU to a Teknik Core. Enter ${r.core} and this code. It works once, for ${mins} minutes.` }));
        } catch (e) { out.replaceChildren(el('p', { class: 'merror', text: e.message })); } finally { btn.disabled = false; }
      });
      const cmd = `curl -fsSL ${location.origin}/install/core.sh | bash -s -- --token <computer token>`;
      parts.push(el('section', { class: 'cm-add-part' }, el('h3', { text: 'Link a computer to this Teknik Core' }),
        el('p', { class: 'mmuted', text: 'A computer with a GPU runs models for this Teknik Core. Install Teknik on it and pair it with a code.' }), btn, out,
        el('details', {}, el('summary', { text: 'A Linux machine without a desktop' }),
          el('p', { class: 'mmuted small', text: 'Run this on it (make the token on the server: node bin/teknik.js engine-token create my-computer).' }),
          el('div', { class: 'cmd' }, el('code', { text: cmd }), el('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Copy command', html: ICONS.copy, onclick: () => copyText(cmd) })))));
    }
    // This computer, when it is not set up yet.
    if (hereAvailable() && !(hereState && hereState.state && hereState.state.mode)) {
      parts.push(el('section', { class: 'cm-add-part' }, el('h3', { text: phoneText('Run Teknik Core on this computer') }),
        el('p', { class: 'mmuted', text: phoneCoreHere() ? 'This phone keeps your conversations and runs the models you pick. Teknik Core is already in the app, so only the models download.' : 'This computer keeps your conversations and runs the models you pick. About 60 MB, then the models.' }),
        el('div', { class: 'mrow' }, el('button', { type: 'button', class: 'btn', text: 'Set it up', onclick: () => { s.close(); if (ctx.openSetup) ctx.openSetup('here'); else select({ kind: 'this', sub: 'home' }); } }))));
    }
    parts.push(el('section', { class: 'cm-add-part' }, el('h3', { text: 'Add a provider' }),
      el('p', { class: 'mmuted', text: 'OpenAI, Anthropic, OpenRouter, Gemini, or Ollama and LM Studio on your network.' }),
      el('div', { class: 'mrow' }, el('button', { type: 'button', class: 'btn', 'data-action': 'add-provider', text: 'Add a provider', onclick: () => { s.close(); select({ kind: 'provider', id: 'new' }); } }))));
    s = openSheet('Add a computer or provider', el('div', { class: 'cm-add-sheet' }, ...parts));
    const first = s.node.querySelector('input'); if (first) setTimeout(() => first.focus(), 30);
  }

  function setEnabled(on) { enabled = on !== false; if (!enabled) leave(); }
  return { open, leave, isOpen, parse, pathOf, setEnabled, refresh: load, openAdd, select };
}
