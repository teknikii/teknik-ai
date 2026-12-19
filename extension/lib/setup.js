// Connection form (core URL + API key), used by the side panel's first run and the options page.
'use strict';

function renderSetup(container, opts = {}) {
  container.innerHTML = `
    <div class="mode-tabs" role="tablist">
      <button role="tab" id="tab-core" class="tab">Teknik Core</button>
      <button role="tab" id="tab-local" class="tab">Your own AI</button>
    </div>
    <div id="mode-body"></div>`;
  const body = container.querySelector('#mode-body');
  const tabs = { core: container.querySelector('#tab-core'), local: container.querySelector('#tab-local') };
  const show = (mode) => {
    for (const [k, b] of Object.entries(tabs)) b.setAttribute('aria-selected', String(k === mode));
    if (mode === 'local') renderLocalSetup(body, opts); else renderCoreSetup(body, opts);
  };
  tabs.core.addEventListener('click', () => show('core'));
  tabs.local.addEventListener('click', () => show('local'));
  TeknikApi.mode().then(show);
}

// Your own AI: an OpenAI-compatible server or Anthropic, called straight from the extension.
async function renderLocalSetup(container, { onSaved } = {}) {
  const presets = await TeknikLocal.presets();
  container.innerHTML = `
    <div class="setup">
      <h2>Use your own AI</h2>
      <p class="muted small">Teknik talks straight to the AI you pick: a model on your computer or a cloud provider with your key. Chats and keys stay in this browser.</p>
      <label for="loc-preset">Provider</label>
      <select id="loc-preset">${presets.map((p) => `<option value="${p.id}">${p.name}</option>`).join('')}</select>
      <label for="loc-url">Address (base URL)</label>
      <input id="loc-url" type="url" spellcheck="false" autocomplete="off">
      <label for="loc-key">API key</label>
      <input id="loc-key" type="password" spellcheck="false" autocomplete="off">
      <label for="loc-model">Model</label>
      <input id="loc-model" type="text" spellcheck="false" autocomplete="off" list="loc-models" placeholder="Model name">
      <datalist id="loc-models"></datalist>
      <label class="check"><input id="loc-thinking" type="checkbox"> Extended thinking</label>
      <p class="muted small" id="loc-help"></p>
      <div class="row">
        <button class="primary" id="loc-save">Test and save</button>
        <span class="msg-line" id="loc-msg"></span>
      </div>
    </div>`;
  const $ = (id) => container.querySelector(`#${id}`);
  const preset = $('loc-preset'); const url = $('loc-url'); const key = $('loc-key'); const model = $('loc-model');
  const thinking = $('loc-thinking'); const help = $('loc-help'); const msg = $('loc-msg'); const btn = $('loc-save');
  const cur = () => presets.find((p) => p.id === preset.value) || presets[presets.length - 1];
  const renderHelp = () => {
    const p = cur();
    help.textContent = p.help || (TeknikLocal.isLocalUrl(url.value) ? 'Your server must allow requests from this extension (CORS).' : `Your key is stored only in this browser and sent only to ${p.id === 'custom' ? 'this address' : p.name}.`);
    thinking.parentElement.classList.toggle('hidden', p.kind !== 'anthropic');
    key.placeholder = p.needsKey ? 'Required' : 'Leave empty if your server has no key';
  };
  preset.addEventListener('change', () => { url.value = cur().baseUrl; model.value = ''; renderHelp(); });
  url.addEventListener('input', renderHelp);
  TeknikLocal.config().then((c) => {
    if (c) { preset.value = c.preset || 'custom'; url.value = c.baseUrl; key.value = c.apiKey || ''; model.value = c.model || ''; thinking.checked = !!c.thinking; }
    else { url.value = cur().baseUrl; }
    renderHelp();
  });

  async function save() {
    const p = cur();
    const baseUrl = url.value.trim().replace(/\/+$/, '');
    msg.className = 'msg-line'; msg.textContent = '';
    let origin;
    try { const u = new URL(baseUrl); if (!/^https?:$/.test(u.protocol)) throw new Error(); origin = `${u.protocol}//${u.hostname}/*`; }
    catch { msg.className = 'msg-line err'; msg.textContent = 'Enter an address that starts with http:// or https://'; return; }
    if (p.needsKey && !key.value.trim()) { msg.className = 'msg-line err'; msg.textContent = 'This provider needs an API key.'; return; }
    // Ask for access to that one site; must happen straight from the click.
    let granted = false;
    try { granted = await chrome.permissions.request({ origins: [origin] }); } catch (e) { msg.className = 'msg-line err'; msg.textContent = e.message; return; }
    if (!granted) { msg.className = 'msg-line err'; msg.textContent = 'Teknik needs permission to talk to that address.'; return; }
    const cfg = { preset: p.id, kind: p.kind, name: p.id === 'custom' ? new URL(baseUrl).host : p.name, baseUrl, apiKey: key.value.trim(), model: model.value.trim(), thinking: p.kind === 'anthropic' && thinking.checked };
    btn.disabled = true; msg.textContent = 'Checking...';
    try {
      const list = await TeknikLocal.listModels(cfg);
      const dl = container.querySelector('#loc-models');
      dl.replaceChildren(...list.slice(0, 300).map((m) => { const o = document.createElement('option'); o.value = m; return o; }));
      if (!cfg.model && list.length) { cfg.model = list[0]; model.value = cfg.model; }
    } catch (e) {
      if (!cfg.model) { msg.className = 'msg-line err'; msg.textContent = e.message; btn.disabled = false; return; }
    }
    if (!cfg.model) { msg.className = 'msg-line err'; msg.textContent = 'Type a model name.'; btn.disabled = false; return; }
    await chrome.storage.local.set({ mode: 'local', local: cfg });
    msg.className = 'msg-line ok'; msg.textContent = `Saved. Using ${cfg.model}.`;
    btn.disabled = false;
    if (onSaved) onSaved({ mode: 'local' });
  }
  btn.addEventListener('click', save);
}

function renderCoreSetup(container, { onSaved, intro } = {}) {
  container.innerHTML = `
    <div class="setup">
      <h2>Connect to Teknik</h2>
      <p class="muted small">${intro || 'Paste an API key from Teknik (Settings, then API keys). It stays in this browser only.'}</p>
      <label for="setup-url">Core URL</label>
      <input id="setup-url" type="url" spellcheck="false" autocomplete="off" placeholder="https://your-core.example.com">
      <label for="setup-key">API key</label>
      <input id="setup-key" type="password" spellcheck="false" autocomplete="off" placeholder="tk_...">
      <div class="row">
        <button class="primary" id="setup-save">Test and save</button>
        <span class="msg-line" id="setup-msg"></span>
      </div>
    </div>`;
  const url = container.querySelector('#setup-url');
  const key = container.querySelector('#setup-key');
  const msg = container.querySelector('#setup-msg');
  const btn = container.querySelector('#setup-save');
  TeknikApi.settings().then((s) => { url.value = s.coreUrl; key.value = s.apiKey; });

  async function save() {
    const coreUrl = url.value.trim().replace(/\/+$/, '') || TEKNIK_DEFAULT_CORE;
    const apiKey = key.value.trim();
    msg.className = 'msg-line'; msg.textContent = '';
    if (!/^https?:\/\//.test(coreUrl)) { msg.className = 'msg-line err'; msg.textContent = 'The URL must start with https://'; return; }
    if (!/^tk_\S+$/.test(apiKey)) { msg.className = 'msg-line err'; msg.textContent = 'API keys start with tk_'; return; }
    // Ask for access to this one Core address (no Core is built in); must happen straight from the click.
    let granted = false;
    try { const u = new URL(coreUrl); granted = await chrome.permissions.request({ origins: [`${u.protocol}//${u.hostname}/*`] }); }
    catch (e) { msg.className = 'msg-line err'; msg.textContent = e.message; return; }
    if (!granted) { msg.className = 'msg-line err'; msg.textContent = 'Teknik needs permission to talk to your Core.'; return; }
    btn.disabled = true; msg.textContent = 'Checking...';
    try {
      const me = await TeknikApi.check(coreUrl, apiKey);
      await TeknikApi.saveSettings(coreUrl, apiKey);
      await chrome.storage.local.set({ mode: 'core' });
      msg.className = 'msg-line ok';
      const who = typeof me.user === 'string' ? me.user : (me.user && me.user.name) || 'owner'; // Core sends {user:{name}}
      msg.textContent = `Connected as ${who}.`;
      if (onSaved) onSaved(me);
    } catch (e) {
      msg.className = 'msg-line err';
      msg.textContent = e.status === 401 ? 'That key was not accepted.' : e.message;
    } finally { btn.disabled = false; }
  }
  btn.addEventListener('click', save);
  key.addEventListener('keydown', (e) => { if (e.key === 'Enter') save(); });
}

self.renderSetup = renderSetup;
