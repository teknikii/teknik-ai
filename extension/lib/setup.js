// First run and settings: the same equal choices as every Teknik app (packages/connect, copied here as
// lib/connect.js), used by the side panel and the options page. Nothing is preselected and no server is built in:
//   Just chat                  the user's own provider key or a model server on their computer (lib/local.js)
//   Connect to a Teknik Core   any address the user types; sign in by approving this browser in Teknik
//                              (device link, docs/contracts.md section 25), or paste an API key (older Cores)
// Keys stay in this browser's extension storage.
'use strict';

// Choice ids from packages/connect mapped to the extension's stored mode.
const CHOICE_MODE = { chat: 'local', core: 'core' };

async function renderSetup(container, opts = {}) {
  const choices = TeknikConnect.choices({ desktop: false });
  container.innerHTML = `
    <div class="setup choose">
      <h2>How do you want to use Teknik?</h2>
      <div class="choices" role="radiogroup" aria-label="How do you want to use Teknik?"></div>
    </div>
    <div id="mode-body"></div>`;
  const group = container.querySelector('.choices');
  const body = container.querySelector('#mode-body');
  const buttons = {};
  for (const c of choices) {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'choice'; b.id = `choice-${c.id}`;
    b.setAttribute('role', 'radio'); b.setAttribute('aria-checked', 'false');
    const t = document.createElement('strong'); t.textContent = c.title;
    const d = document.createElement('span'); d.className = 'muted small'; d.textContent = c.blurb;
    b.append(t, d);
    b.addEventListener('click', () => show(c.id));
    group.append(b);
    buttons[c.id] = b;
  }
  function show(id) {
    for (const [k, b] of Object.entries(buttons)) b.setAttribute('aria-checked', String(k === id));
    if (CHOICE_MODE[id] === 'local') renderLocalSetup(body, opts); else renderCoreSetup(body, opts);
  }
  // Only a choice the person already made is shown open; a first run starts with none picked.
  const saved = await TeknikApi.savedMode();
  if (saved) show(saved === 'local' ? 'chat' : 'core');
}

// Your own AI: an OpenAI-compatible server or Anthropic, called straight from the extension.
async function renderLocalSetup(container, { onSaved } = {}) {
  const presets = await TeknikLocal.presets();
  container.innerHTML = `
    <div class="setup">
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

function renderCoreSetup(container, { onSaved } = {}) {
  container.innerHTML = `
    <div class="setup">
      <p class="muted small" id="setup-intro">You sign in by approving this browser in Teknik. No key to copy.</p>
      <label for="setup-url">Teknik Core address</label>
      <input id="setup-url" type="url" spellcheck="false" autocomplete="off" placeholder="https://teknik.example.com">
      <div class="row">
        <button class="primary" id="setup-connect">Connect</button>
        <button id="setup-local" title="Find Teknik Core running on this computer (127.0.0.1)">On this computer</button>
        <span class="msg-line" id="setup-msg" role="status"></span>
      </div>
      <div class="link-box hidden" id="link-box">
        <p class="small" id="link-text">Approve this browser in Teknik. Check that Teknik shows this code:</p>
        <p class="link-code" id="link-code"></p>
        <div class="row">
          <a class="button primary" id="link-open" target="_blank" rel="noopener">Open Teknik to approve</a>
          <button class="ghost" id="link-cancel">Cancel</button>
        </div>
      </div>
      <p class="small"><button class="linkish" id="use-key">Use an API key instead</button></p>
      <div class="key-box hidden" id="key-box">
        <label for="setup-key">API key</label>
        <input id="setup-key" type="password" spellcheck="false" autocomplete="off" placeholder="tk_...">
        <p class="muted small">Make one in Teknik: Settings, then API keys. It stays in this browser only.</p>
        <div class="row"><button class="primary" id="setup-save">Test and save</button></div>
      </div>
    </div>`;
  const $ = (id) => container.querySelector(`#${id}`);
  const url = $('setup-url'); const key = $('setup-key'); const msg = $('setup-msg');
  const connectBtn = $('setup-connect'); const saveBtn = $('setup-save');
  const linkBox = $('link-box'); const keyBox = $('key-box');
  let ctrl = null;
  const say = (text, kind = '') => { msg.className = `msg-line ${kind}`.trim(); msg.textContent = text; };
  const showKey = () => { keyBox.classList.remove('hidden'); $('use-key').parentElement.classList.add('hidden'); };
  TeknikApi.settings().then(async (s) => {
    url.value = s.coreUrl;
    key.value = s.apiKey;
    if (s.coreUrl) return;
    // Nothing typed yet: look for the Teknik app's Core on this computer by itself (Core allows any origin, so this
    // needs no site permission). Found: the address is filled in and one press of Connect asks the Teknik app.
    const found = await TeknikSetupLocal.find();
    if (!found || url.value.trim() || ctrl) return;
    url.value = found;
    $('setup-intro').textContent = 'Teknik is running on this computer. Press Connect, then allow this browser in the Teknik app.';
    say('Found Teknik on this computer.', 'ok');
  });

  // Checks the typed address and asks the browser for access to that one site. The permission prompt must
  // come straight from the click, so nothing is awaited before it.
  async function prepare() {
    const n = TeknikConnect.normalizeAddress(url.value);
    if (!n) { say('Type the address of your Teknik Core.', 'err'); return null; }
    if (n.error) { say(n.error, 'err'); return null; }
    url.value = n.url;
    // Teknik Core on this computer answers any origin (CORS), so it needs no site permission prompt.
    if (['127.0.0.1', 'localhost', '[::1]'].includes(new URL(n.url).hostname)) return n.url;
    let granted = false;
    try {
      const origins = [`${new URL(n.url).protocol}//${new URL(n.url).hostname}/*`];
      granted = await chrome.permissions.contains({ origins }) || await chrome.permissions.request({ origins });
    } catch (e) { say(e.message, 'err'); return null; }
    if (!granted) { say('Teknik needs permission to talk to your Teknik Core.', 'err'); return null; }
    return n.url;
  }

  const connected = (who) => {
    say(`Connected as ${typeof who === 'string' ? who : (who && who.name) || 'owner'}.`, 'ok'); // Core sends {user:{name}}
  };

  async function connect() {
    if (ctrl) return;
    say('');
    const core = await prepare();
    if (!core) return;
    connectBtn.disabled = true; say('Checking...');
    try {
      await TeknikConnect.checkCore(core);
    } catch (e) {
      say(TeknikConnect.checkMessage(e, core), 'err'); connectBtn.disabled = false; return;
    }
    ctrl = new AbortController();
    say('Waiting for approval...');
    try {
      const got = await TeknikApi.signIn(core, {
        signal: ctrl.signal,
        onCode: (c) => {
          $('link-code').textContent = c.user_code;
          // The Teknik app on this computer asks the owner itself ("Firefox wants to connect"): nothing to open here.
          const inApp = !!c.approve_in_app;
          $('link-text').textContent = inApp ? 'Allow this in the Teknik app on this computer. Check that it shows this code:'
            : 'Approve this browser in Teknik. Check that Teknik shows this code:';
          $('link-open').classList.toggle('hidden', inApp);
          // Open the address this browser already reaches, not the Core's own idea of its address.
          $('link-open').href = `${core}/link?code=${encodeURIComponent(c.user_code)}`;
          linkBox.classList.remove('hidden');
          say(inApp ? 'Waiting for you to allow it in the Teknik app...' : 'Waiting for approval...');
        },
      });
      connected(got.user);
      if ((await chrome.storage.local.get('browserToken')).browserToken) msg.textContent += ' Teknik can use this browser too.';
      if (onSaved) onSaved(got);
    } catch (e) {
      const stopped = ctrl.signal.aborted;
      say(stopped ? 'Sign-in stopped.' : TeknikConnect.deviceLinkMessage(e), stopped ? '' : 'err');
      if (e.code === 'not_supported') showKey();
    } finally {
      ctrl = null; linkBox.classList.add('hidden'); connectBtn.disabled = false;
    }
  }

  async function saveKey() {
    say('');
    const apiKey = key.value.trim();
    if (!/^tk_\S+$/.test(apiKey)) {
      const n = TeknikConnect.normalizeAddress(url.value);
      say(n && n.error ? n.error : 'API keys start with tk_', 'err'); return;
    }
    const core = await prepare();
    if (!core) return;
    saveBtn.disabled = true; say('Checking...');
    try {
      const me = await TeknikApi.check(core, apiKey);
      await TeknikApi.saveSettings(core, apiKey);
      await chrome.storage.local.set({ mode: 'core' });
      connected(me.user);
      if (onSaved) onSaved(me);
    } catch (e) {
      say(e.status === 401 ? 'That key was not accepted.' : e.message, 'err');
    } finally { saveBtn.disabled = false; }
  }

  // Teknik Core on this computer: the desktop app's Core (port 47320) or a Core started by hand (3420), on 127.0.0.1.
  // Sign-in is the same approval by code as for any Core.
  async function useThisComputer() {
    if (ctrl) return;
    say('Looking for Teknik Core on this computer...');
    const found = await TeknikSetupLocal.find();
    if (!found) { say('No Teknik Core answered on this computer. Start Teknik Core (or the Teknik app with Core on), or type its address.', 'err'); return; }
    url.value = found;
    connect();
  }

  connectBtn.addEventListener('click', connect);
  $('setup-local').addEventListener('click', useThisComputer);
  url.addEventListener('keydown', (e) => { if (e.key === 'Enter' && keyBox.classList.contains('hidden')) connect(); });
  $('link-cancel').addEventListener('click', () => { if (ctrl) ctrl.abort(); });
  $('use-key').addEventListener('click', showKey);
  saveBtn.addEventListener('click', saveKey);
  key.addEventListener('keydown', (e) => { if (e.key === 'Enter') saveKey(); });
}

// Where a Teknik Core on this computer listens: the Teknik app's Core, then a Core started by hand.
// devLocalCorePorts in extension storage replaces the list (automated tests use a free port).
const TeknikSetupLocal = {
  PORTS: [47320, 3420],
  async find() {
    const { devLocalCorePorts } = await chrome.storage.local.get('devLocalCorePorts');
    const ports = Array.isArray(devLocalCorePorts) && devLocalCorePorts.length ? devLocalCorePorts : this.PORTS;
    for (const p of ports) {
      const addr = `http://127.0.0.1:${Number(p)}`;
      try { await TeknikConnect.checkCore(addr, { timeoutMs: 1500 }); return addr; } catch { /* not here */ }
    }
    return null;
  },
};

self.renderSetup = renderSetup;
self.TeknikSetupLocal = TeknikSetupLocal;
