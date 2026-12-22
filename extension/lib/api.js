// Teknik Core client shared by the side panel and the options page.
// Talks to the core with an API key (Bearer tk_...). See docs/contracts.md.
'use strict';

// No Core is built in: each person enters their own (a self-hosted Core, or a friend's).
const DEFAULT_CORE = '';

const TeknikApi = {
  // 'core' (a Teknik Core with an API key) or 'local' (the user's own AI, see lib/local.js).
  async mode() {
    const s = await chrome.storage.local.get('mode');
    return s.mode === 'local' ? 'local' : 'core';
  },

  // The choice the person made in setup: 'core', 'local', or null when they have not chosen yet.
  // A key saved before modes existed counts as 'core'.
  async savedMode() {
    const s = await chrome.storage.local.get(['mode', 'apiKey']);
    if (s.mode === 'local' || s.mode === 'core') return s.mode;
    return s.apiKey ? 'core' : null;
  },

  async configured() {
    if (await this.mode() === 'local') return !!(await TeknikLocal.config());
    return !!(await this.settings()).apiKey;
  },

  async settings() {
    const s = await chrome.storage.local.get(['coreUrl', 'apiKey']);
    return { coreUrl: (s.coreUrl || DEFAULT_CORE).replace(/\/+$/, ''), apiKey: s.apiKey || '' };
  },

  async saveSettings(coreUrl, apiKey) {
    await chrome.storage.local.set({ coreUrl: (coreUrl || DEFAULT_CORE).replace(/\/+$/, ''), apiKey });
  },

  async request(method, path, { body, raw, contentType, signal, settings } = {}) {
    const s = settings || await this.settings();
    if (!s.apiKey) throw Object.assign(new Error('No API key set'), { status: 401 });
    const headers = { authorization: `Bearer ${s.apiKey}` };
    let payload;
    if (raw !== undefined) { payload = raw; headers['content-type'] = contentType || 'application/octet-stream'; }
    else if (body !== undefined) { payload = JSON.stringify(body); headers['content-type'] = 'application/json'; }
    let res;
    try {
      res = await fetch(s.coreUrl + path, { method, headers, body: payload, signal });
    } catch (e) {
      if (e.name === 'AbortError') throw e;
      throw Object.assign(new Error(`Cannot reach ${s.coreUrl}`), { status: 0 });
    }
    return res;
  },

  async json(method, path, opts) {
    if (await this.mode() === 'local') return TeknikLocal.json(method, path, opts);
    const res = await this.request(method, path, opts);
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { /* not json */ }
    if (!res.ok) {
      const msg = (data && data.error && data.error.message) || `HTTP ${res.status}`;
      throw Object.assign(new Error(msg), { status: res.status, type: data && data.error && data.error.type });
    }
    return data;
  },

  // Check a core URL + key pair without saving them.
  async check(coreUrl, apiKey) {
    return this.json('GET', '/api/me', { settings: { coreUrl: coreUrl.replace(/\/+$/, ''), apiKey } });
  },

  // Sign in to the Teknik Core at coreUrl (as the user typed it) by approval in Teknik: the device link from
  // packages/connect (docs/contracts.md section 25). onCode({user_code, ...}) shows the code; resolves with the
  // token answer once approved and the key is saved in this browser. The address kept is the typed one.
  async signIn(coreUrl, { onCode, signal } = {}) {
    const core = coreUrl.replace(/\/+$/, '');
    // "Firefox extension" / "Chrome extension": the Teknik app then asks "Firefox wants to connect".
    const name = `${this.browserKind() === 'firefox' ? 'Firefox' : 'Chrome'} extension`;
    const got = await TeknikConnect.deviceLink({ core, name, client: 'extension', scopes: TeknikConnect.DEFAULT_SCOPES, onCode, signal });
    await this.saveSettings(core, got.api_key);
    await chrome.storage.local.set({ mode: 'core' });
    // The same Allow also lets Teknik use this browser: no pairing code needed (contracts section 43).
    await this.pairBrowser(core, got.api_key).catch(() => null);
    return got;
  },

  browserKind() {
    return typeof browser !== 'undefined' && browser.runtime && typeof browser.runtime.getBrowserInfo === 'function' ? 'firefox' : 'chrome';
  },

  // Pair this browser with the Core it just signed in to, using the key the device link gave it (POST /api/browser/pair
  // with Bearer tk_). Resolves with {token, name, id} and turns "Let Teknik use this browser" on, or null when this
  // Core cannot (an older Core answers 404, a key made by hand 403): the pairing code in settings still works then.
  async pairBrowser(coreUrl, apiKey) {
    const core = coreUrl.replace(/\/+$/, '');
    let r;
    try {
      r = await fetch(`${core}/api/browser/pair`, { method: 'POST', headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' }, body: JSON.stringify({ browser: this.browserKind() }) });
    } catch { return null; }
    if (r.status !== 201) return null;
    const j = await r.json().catch(() => null);
    if (!j || !j.token) return null;
    await chrome.storage.local.set({ browserToken: j.token, browserCore: core, browserName: j.name, browserId: String(j.id), browserOn: true });
    return j;
  },

  // The side panel's own browser, when it is paired with the Core this panel talks to: {id, name}, else null.
  async ownBrowser() {
    const st = await chrome.storage.local.get(['browserToken', 'browserCore', 'browserName', 'browserId', 'browserOn']);
    const { coreUrl } = await this.settings();
    if (!st.browserToken || !st.browserOn || (st.browserCore || '').replace(/\/+$/, '') !== coreUrl) return null;
    return { id: st.browserId || st.browserName || '', name: st.browserName || '' };
  },

  // POST a message and call onEvent(name, data) for each SSE event. Resolves when the stream ends.
  async stream(path, body, onEvent, signal) {
    if (await this.mode() === 'local') return TeknikLocal.stream(path, body, onEvent, signal);
    const res = await this.request('POST', path, { body, signal });
    if (!res.ok || !(res.headers.get('content-type') || '').includes('event-stream')) {
      let msg = `HTTP ${res.status}`;
      try { const j = await res.json(); msg = (j.error && j.error.message) || msg; } catch { /* ignore */ }
      throw Object.assign(new Error(msg), { status: res.status });
    }
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, i);
        buf = buf.slice(i + 2);
        let ev = 'message'; const data = [];
        for (const line of block.split('\n')) {
          if (line.startsWith('event:')) ev = line.slice(6).trim();
          else if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
        }
        if (!data.length) continue;
        let parsed; try { parsed = JSON.parse(data.join('\n')); } catch { continue; }
        onEvent(ev, parsed);
      }
    }
  },

  // Fetch an authenticated file (an /api/files/<id> url) and return a blob: URL.
  async fileUrl(url) {
    if (/^(data:|blob:)/.test(url)) return url;
    if (await this.mode() === 'local') return null;
    const s = await this.settings();
    const abs = url.startsWith('/') ? s.coreUrl + url : url;
    if (!abs.startsWith(s.coreUrl + '/')) return null; // never send the key to another host
    const res = await this.request('GET', abs.slice(s.coreUrl.length), { settings: s });
    if (!res.ok) return null;
    return URL.createObjectURL(await res.blob());
  },
};

self.TeknikApi = TeknikApi;
self.TEKNIK_DEFAULT_CORE = DEFAULT_CORE;
