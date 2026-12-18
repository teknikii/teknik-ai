// Connection form (core URL + API key), used by the side panel's first run and the options page.
'use strict';

function renderSetup(container, { onSaved, intro } = {}) {
  container.innerHTML = `
    <div class="setup">
      <h2>Connect to Teknik</h2>
      <p class="muted small">${intro || 'Paste an API key from the Teknik App (Settings, then API keys). It stays in this browser only.'}</p>
      <label for="setup-url">Core URL</label>
      <input id="setup-url" type="url" spellcheck="false" autocomplete="off">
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
    btn.disabled = true; msg.textContent = 'Checking...';
    try {
      const me = await TeknikApi.check(coreUrl, apiKey);
      await TeknikApi.saveSettings(coreUrl, apiKey);
      msg.className = 'msg-line ok';
      msg.textContent = `Connected as ${me.user}.`;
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
