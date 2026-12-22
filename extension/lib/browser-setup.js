// "Let Teknik use this browser" (phase 18 B2), on the settings page and in the side panel's settings.
// Pairs this browser with a Teknik Core using a code from Teknik (Settings > Computers > Make a pairing code), like a
// computer. The token it gets back (tb_...) only lets this browser take browser commands from that Core; it is kept in
// this browser's extension storage. The background script (lib/endpoint.js) connects while it is turned on.
'use strict';

function browserKindHere() { return TeknikApi.browserKind(); }

async function renderBrowserSetup(container) {
  if (!container) return;
  const st = await chrome.storage.local.get(['browserToken', 'browserCore', 'browserName', 'browserOn', 'mode']);
  const { coreUrl } = await TeknikApi.settings();
  const kind = browserKindHere() === 'firefox' ? 'Firefox' : 'Chrome';
  const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text !== undefined) n.textContent = text; return n; };
  container.innerHTML = '';
  container._showStatus = null;
  const box = el('div', 'setup browser-setup');
  box.append(el('h2', '', 'Let Teknik use this browser'));
  container.append(box);

  if (!st.browserToken) {
    box.append(el('p', 'muted small', `Chats in this side panel, and Hands-on chats set to your browser, can then open pages, read them, click and type, but only in tabs you share with Teknik${kind === 'Chrome' ? ' (the Teknik tab group)' : ''} and only on sites you allow. It asks you before it goes to a new site, sends a form, buys or deletes something, and before it types a password.`));
    const core = st.browserCore || (st.mode !== 'local' ? coreUrl : '');
    if (!core) { box.append(el('p', 'small', 'Connect to a Teknik Core first. "Just chat" keeps everything in this browser, so there is nothing to pair with.')); return; }
    // Signed in by approval: one click, no code (the Core checks that this key came from the extension's own sign-in).
    const { apiKey } = await TeknikApi.settings();
    const quickOk = !!(apiKey && st.mode !== 'local' && core === coreUrl);
    if (quickOk) {
      const qrow = el('div', 'row'); const quick = el('button', 'primary', 'Turn on'); quick.id = 'br-quick';
      const qmsg = el('span', 'msg-line'); qmsg.setAttribute('role', 'status');
      qrow.append(quick, qmsg); box.append(qrow);
      quick.addEventListener('click', async () => {
        quick.disabled = true; qmsg.className = 'msg-line'; qmsg.textContent = 'Turning on...';
        const got = await TeknikApi.pairBrowser(core, apiKey);
        if (got) { renderBrowserSetup(container); return; }
        quick.disabled = false; qmsg.className = 'msg-line err'; qmsg.textContent = 'This Teknik Core needs a pairing code for that. Use the code below.';
      });
    }
    box.append(el('p', 'small', `${quickOk ? 'Or pair with a code: in' : 'In'} Teknik, open Settings, then Computers, and make a pairing code. Type it here to pair this browser with ${core}.`));
    const lc = el('label', '', 'Pairing code'); lc.htmlFor = 'br-code';
    const code = el('input'); code.id = 'br-code'; code.type = 'text'; code.autocomplete = 'off'; code.spellcheck = false; code.placeholder = 'ABCD-EFGH';
    const ln = el('label', '', 'This computer\'s name'); ln.htmlFor = 'br-name';
    const name = el('input'); name.id = 'br-name'; name.type = 'text'; name.autocomplete = 'off'; name.placeholder = 'my laptop';
    const hint = el('p', 'muted small', `It shows in Teknik as "${kind} on" this name.`);
    const row = el('div', 'row'); const btn = el('button', 'primary', 'Pair'); btn.id = 'br-pair'; const msg = el('span', 'msg-line'); msg.id = 'br-msg'; msg.setAttribute('role', 'status');
    row.append(btn, msg);
    box.append(lc, code, ln, name, hint, row);
    const say = (t, k = '') => { msg.className = `msg-line ${k}`.trim(); msg.textContent = t; };
    const go = async () => {
      const c = code.value.trim();
      if (c.replace(/[^A-Za-z0-9]/g, '').length !== 8) { say('The code has 8 letters and numbers.', 'err'); return; }
      btn.disabled = true; say('Pairing...');
      try {
        const r = await fetch(`${core}/api/browser/pair`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: c, browser: browserKindHere(), name: name.value.trim() }) });
        let j = {}; try { j = await r.json(); } catch { /* not json */ }
        if (r.status === 404) { say('This Teknik Core is too old to use a browser. Update it first.', 'err'); return; }
        if (!r.ok) { say((j.error && j.error.message) ? `${j.error.message[0].toUpperCase()}${j.error.message.slice(1)}.` : `Pairing failed (HTTP ${r.status}).`, 'err'); return; }
        await chrome.storage.local.set({ browserToken: j.token, browserCore: core, browserName: j.name, browserId: String(j.id), browserOn: true });
        renderBrowserSetup(container);
      } catch (e) { say(`Could not reach ${core}.`, 'err'); } finally { btn.disabled = false; }
    };
    btn.addEventListener('click', go);
    code.addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
    return;
  }

  // Paired.
  box.append(el('p', 'small', `Paired as ${st.browserName || kind} with ${st.browserCore}.`));
  const status = el('p', 'small browser-status'); status.id = 'br-status'; status.setAttribute('role', 'status');
  box.append(status);
  const showStatus = async () => {
    const { tkStatus } = await chrome.storage.session.get('tkStatus').catch(() => ({}));
    const on = (await chrome.storage.local.get('browserOn')).browserOn;
    const s = tkStatus || {};
    status.textContent = !on ? 'Turned off. Teknik cannot use this browser.'
      : s.state === 'connected' ? 'On. Teknik can use the Teknik tabs in this browser.'
        : s.message ? `On, not connected: ${s.message}` : 'On, connecting...';
    status.dataset.state = !on ? 'off' : (s.state || 'connecting');
  };
  container._showStatus = showStatus;
  showStatus();
  const row = el('div', 'row');
  const toggle = el('button', st.browserOn ? '' : 'primary', st.browserOn ? 'Turn off' : 'Turn on'); toggle.id = 'br-toggle';
  const unpair = el('button', 'ghost', 'Unpair'); unpair.id = 'br-unpair';
  row.append(toggle, unpair);
  box.append(row);
  toggle.addEventListener('click', async () => { await chrome.storage.local.set({ browserOn: !st.browserOn }); renderBrowserSetup(container); });
  unpair.addEventListener('click', async () => {
    unpair.disabled = true;
    try { await fetch(`${st.browserCore}/api/browser/unpair`, { method: 'POST', headers: { authorization: `Bearer ${st.browserToken}` } }); } catch { /* forget it here anyway */ }
    await chrome.storage.local.remove(['browserToken', 'browserCore', 'browserName', 'browserId', 'browserOn']);
    renderBrowserSetup(container);
  });

  // Sites this browser lets Teknik read and act on (optional host permissions).
  const sites = el('div', 'sites'); sites.id = 'br-sites';
  box.append(el('label', '', 'Sites Teknik may use in this browser'), sites);
  const showSites = async () => {
    const all = await chrome.permissions.getAll();
    const list = (all.origins || []).filter((o) => o !== '<all_urls>');
    sites.innerHTML = '';
    if ((all.origins || []).includes('<all_urls>')) sites.append(el('p', 'small', 'Every site: you gave Teknik access to all sites. It still asks before risky steps.'));
    if (!list.length && !(all.origins || []).includes('<all_urls>')) sites.append(el('p', 'muted small', 'None yet. When Teknik needs a site, the side panel asks you.'));
    if (!(all.origins || []).includes('<all_urls>')) {
      const every = el('button', 'ghost', 'Allow every site'); every.id = 'br-all-sites';
      every.title = 'Teknik still asks before risky steps. Firefox needs this for screenshots.';
      every.addEventListener('click', async () => { try { await chrome.permissions.request({ origins: ['<all_urls>'] }); } catch { /* declined */ } showSites(); });
      sites.append(every);
    }
    for (const o of list) {
      const r = el('div', 'site-row');
      r.append(el('span', '', o.replace(/^\w+:\/\//, '').replace(/\/\*$/, '')));
      const x = el('button', 'ghost', 'Remove');
      x.addEventListener('click', async () => { try { await chrome.permissions.remove({ origins: [o] }); } catch { /* required permission */ } showSites(); });
      r.append(x);
      sites.append(r);
    }
  };
  showSites();
  if (chrome.storage.onChanged && container.dataset.listening !== '1') {
    container.dataset.listening = '1';
    chrome.storage.onChanged.addListener((changes, area) => {
      if ((area === 'session' && changes.tkStatus) || (area === 'local' && changes.browserOn)) { if (container._showStatus) container._showStatus(); }
    });
  }
}

self.renderBrowserSetup = renderBrowserSetup;
