// Teknik browser endpoint (phase 18 B2): lets a Hands-on chat set to "your browser" work in this browser.
// Loaded by the background script. Pairing happens on the settings page (lib/browser-setup.js), which stores the
// token (tb_..., it only opens /api/browser/* on that Teknik Core, core/browser-endpoint.js); this file connects.
//
// Rules this file keeps:
//   - It works only in Teknik tabs: tabs in the "Teknik" tab group (Chrome), tabs it opened, or tabs the owner shared.
//     It never reads or lists any other tab.
//   - Only on sites this browser gave Teknik access to (optional host permissions). Anything else is refused and the
//     side panel offers an Allow button.
//   - While it works, the tab shows an "AI" badge and a bar with Stop. Stop ends what it is doing and tells Core.
// Wire: one GET /api/browser/connect held open (SSE: hello, cmd, cancel, stop, ping), results POSTed back.
'use strict';

const TeknikEndpoint = (() => {
  const GROUP_TITLE = 'Teknik';
  const SNAPSHOT_MAX = 12000;
  const IDLE_MS = 2 * 60 * 1000;
  const local = chrome.storage.local;
  const session = chrome.storage.session;
  const S = { ctrl: null, connected: false, retry: 0, retryTimer: null, running: new Map(), idleTimer: null };
  const fail = (message, code, extra) => Object.assign(new Error(message), { code }, extra || {});
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  const isFirefox = () => typeof browser !== 'undefined' && !!browser.runtime && typeof browser.runtime.getBrowserInfo === 'function';
  const browserKind = () => (isFirefox() ? 'firefox' : 'chrome');
  async function driver() {
    const { tkDriver } = await local.get('tkDriver'); // 'page' runs the Firefox path in Chrome (tests, debugging)
    return tkDriver === 'page' || !(chrome.debugger && chrome.debugger.attach) ? TeknikPageDriver : TeknikCdp;
  }
  async function config() {
    const c = await local.get(['browserOn', 'browserToken', 'browserCore', 'browserName']);
    return { on: !!c.browserOn, token: c.browserToken || '', core: (c.browserCore || '').replace(/\/+$/, ''), name: c.browserName || '' };
  }
  async function setStatus(state, message = '') {
    const { name } = await config();
    await session.set({ tkStatus: { state, message, name, at: Date.now() } }).catch(() => {});
  }
  // Each event from Core calls an extension API, which keeps Chrome's service worker awake while connected.
  function keepAwake() { try { chrome.runtime.getPlatformInfo(() => {}); } catch { /* not available */ } }

  // ---------- the connection ----------
  async function start() {
    const c = await config();
    if (!c.on || !c.token || !c.core) { disconnect(); await setStatus(c.token ? 'off' : 'unpaired'); return; }
    if (S.ctrl) return;
    clearTimeout(S.retryTimer);
    const ctrl = new AbortController();
    S.ctrl = ctrl;
    let res;
    try {
      res = await fetch(`${c.core}/api/browser/connect`, { headers: { authorization: `Bearer ${c.token}` }, signal: ctrl.signal, cache: 'no-store' });
      if (res.status === 401) {
        S.ctrl = null;
        await local.set({ browserOn: false });
        await setStatus('unpaired', 'Teknik Core no longer knows this browser. Pair it again.');
        return;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      S.connected = true; S.retry = 0;
      await setStatus('connected');
      const reader = res.body.getReader(); const dec = new TextDecoder(); let buf = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, i); buf = buf.slice(i + 2);
          let ev = 'message'; let data = '';
          for (const line of block.split('\n')) {
            if (line.startsWith('event:')) ev = line.slice(6).trim();
            else if (line.startsWith('data:')) data += line.slice(5).trimStart();
          }
          keepAwake();
          let d = {}; try { d = data ? JSON.parse(data) : {}; } catch { continue; }
          onEvent(ev, d);
        }
      }
    } catch (e) {
      if (!ctrl.signal.aborted) await setStatus('offline', `Cannot reach Teknik Core: ${e.message}`);
    } finally {
      if (S.ctrl === ctrl) S.ctrl = null;
      S.connected = false;
      if (!ctrl.signal.aborted) {
        await setStatus('offline', 'Reconnecting...');
        const wait = Math.min(30000, 1000 * 2 ** S.retry++);
        S.retryTimer = setTimeout(() => start(), wait);
      }
    }
  }
  function disconnect() {
    clearTimeout(S.retryTimer);
    if (S.ctrl) { S.ctrl.abort(); S.ctrl = null; }
    S.connected = false;
    cancelAll();
  }
  async function post(path, body) {
    const c = await config();
    if (!c.token || !c.core) return;
    try { await fetch(`${c.core}${path}`, { method: 'POST', headers: { authorization: `Bearer ${c.token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) }); }
    catch { /* Core will time the command out */ }
  }

  function onEvent(ev, d) {
    if (ev === 'cmd' && d && d.id) runCommand(d);
    else if (ev === 'cancel' && d && S.running.has(d.id)) S.running.get(d.id).abort();
    else if (ev === 'stop') { cancelAll(); unmarkAll(); }
  }
  async function runCommand(c) {
    const ac = new AbortController();
    S.running.set(c.id, ac);
    clearTimeout(S.idleTimer);
    let out;
    try { out = await exec(String(c.tool || ''), c.args && typeof c.args === 'object' ? c.args : {}, ac.signal); }
    catch (e) { out = { ok: false, error: e.message || String(e), code: e.code || 'failed', ...(e.site ? { site: e.site } : {}) }; }
    finally { S.running.delete(c.id); }
    if (ac.signal.aborted) return; // Core already moved on
    await post('/api/browser/result', { id: c.id, ...out });
    S.idleTimer = setTimeout(() => unmarkAll(), IDLE_MS);
  }
  function cancelAll() { for (const ac of S.running.values()) ac.abort(); S.running.clear(); }
  // The Stop button on the page (or Chrome's own Cancel on its debugging bar).
  async function stopFromPage() {
    cancelAll();
    await unmarkAll();
    await post('/api/browser/event', { type: 'stop' });
  }

  // ---------- Teknik tabs ----------
  async function tabState() {
    const s = await session.get(['tkOpened', 'tkShared', 'tkGroup', 'tkCurrent', 'tkMarked']);
    return { opened: s.tkOpened || [], shared: s.tkShared || [], group: s.tkGroup ?? null, current: s.tkCurrent ?? null, marked: s.tkMarked || [] };
  }
  async function isTeknikTab(tab) {
    if (!tab || tab.id === undefined) return false;
    const s = await tabState();
    if (s.opened.includes(tab.id) || s.shared.includes(tab.id)) return true;
    if (chrome.tabGroups && typeof tab.groupId === 'number' && tab.groupId >= 0) {
      try { return (await chrome.tabGroups.get(tab.groupId)).title === GROUP_TITLE; } catch { return false; }
    }
    return false;
  }
  async function teknikTabs() {
    const all = await chrome.tabs.query({});
    const out = [];
    for (const t of all) if (await isTeknikTab(t)) out.push(t);
    return out;
  }
  async function addToGroup(tabId) {
    if (!(chrome.tabGroups && chrome.tabs.group)) return;
    const s = await tabState();
    try {
      if (s.group !== null) { await chrome.tabGroups.get(s.group); await chrome.tabs.group({ groupId: s.group, tabIds: [tabId] }); return; }
    } catch { /* the group is gone */ }
    try {
      const groupId = await chrome.tabs.group({ tabIds: [tabId] });
      await chrome.tabGroups.update(groupId, { title: GROUP_TITLE, color: 'cyan' });
      await session.set({ tkGroup: groupId });
    } catch { /* a window type without groups */ }
  }
  async function openTab(url) {
    const tab = await chrome.tabs.create({ url, active: true });
    const s = await tabState();
    await session.set({ tkOpened: [...new Set([...s.opened, tab.id])], tkCurrent: tab.id });
    await addToGroup(tab.id);
    return tab;
  }
  async function currentTab() {
    const s = await tabState();
    if (s.current !== null) { try { const t = await chrome.tabs.get(s.current); if (await isTeknikTab(t)) return t; } catch { /* closed */ } }
    const list = await teknikTabs();
    if (list[0]) { await session.set({ tkCurrent: list[0].id }); return list[0]; }
    return null;
  }
  async function needTab() {
    const t = await currentTab();
    if (!t) throw fail('No Teknik tab is open. Use browser_open to open a page first.', 'no_tab');
    return t;
  }
  // The owner lets Teknik use the tab they are looking at (side panel button): it joins the Teknik group.
  async function shareTab(tabId) {
    const s = await tabState();
    await session.set({ tkShared: [...new Set([...s.shared, tabId])], tkCurrent: tabId });
    await addToGroup(tabId);
  }

  // ---------- site access ----------
  function originOf(url) {
    let u; try { u = new URL(url); } catch { return null; }
    if (!/^https?:$/.test(u.protocol)) return null;
    return { host: u.host, pattern: `${u.protocol}//${u.hostname}/*` };
  }
  async function needSite(url) {
    const o = originOf(url);
    if (!o) throw fail('Teknik only works on http and https pages, not browser pages.', 'not_web');
    let ok = false;
    try { ok = await chrome.permissions.contains({ origins: [o.pattern] }); } catch { ok = false; }
    if (!ok) {
      await session.set({ tkSiteRequest: { host: o.host, pattern: o.pattern, at: Date.now() } }).catch(() => {});
      throw fail(`This browser has not given Teknik access to ${o.host}.`, 'no_site_permission', { site: o.host });
    }
  }

  // ---------- badge + page bar ----------
  async function mark(tabId) {
    try {
      await chrome.action.setBadgeText({ tabId, text: 'AI' });
      await chrome.action.setBadgeBackgroundColor({ tabId, color: '#4fc3ad' });
    } catch { /* tab gone */ }
    try { await chrome.scripting.executeScript({ target: { tabId }, func: tkBar, args: [true] }); } catch { /* page not reachable */ }
    const s = await tabState();
    if (!s.marked.includes(tabId)) await session.set({ tkMarked: [...s.marked, tabId] });
  }
  async function unmarkAll() {
    clearTimeout(S.idleTimer);
    const s = await tabState();
    for (const tabId of s.marked) {
      try { await chrome.action.setBadgeText({ tabId, text: '' }); } catch { /* gone */ }
      try { await chrome.scripting.executeScript({ target: { tabId }, func: tkBar, args: [false] }); } catch { /* gone */ }
    }
    await session.set({ tkMarked: [] });
    try { await (await driver()).detachAll(); } catch { /* nothing attached */ }
  }

  // ---------- waiting for pages ----------
  async function waitLoad(tabId, startedFrom) {
    const until = Date.now() + 15000;
    // Give a navigation a moment to start (the url changes or the tab starts loading).
    for (let i = 0; i < 10; i++) {
      const t = await chrome.tabs.get(tabId).catch(() => null);
      if (!t || t.status === 'loading' || (startedFrom && t.url !== startedFrom)) break;
      await sleep(50);
    }
    while (Date.now() < until) {
      const t = await chrome.tabs.get(tabId).catch(() => null);
      if (!t || t.status === 'complete') return;
      await sleep(100);
    }
  }
  async function afterAction(tab, signal) {
    if (signal && signal.aborted) throw fail('stopped', 'stopped');
    const t = await chrome.tabs.get(tab.id);
    await needSite(t.url); // the page may have moved to another site
    await mark(t.id);
    const d = await driver();
    const snap = await d.snapshot(t.id, SNAPSHOT_MAX);
    return { ok: true, title: snap.title, url: snap.url || t.url, snapshot: snap.snapshot, refs: snap.refs };
  }

  // ---------- the B0 tools ----------
  async function exec(tool, args, signal) {
    const d = await driver();
    switch (tool) {
      case 'browser_open': {
        const url = String(args.url || '');
        await needSite(url);
        let tab = args.new_tab === true ? null : await currentTab();
        if (tab) { const from = tab.url; await chrome.tabs.update(tab.id, { url, active: true }); await waitLoad(tab.id, from); }
        else { tab = await openTab(url); await waitLoad(tab.id, 'about:blank'); }
        return afterAction(tab, signal);
      }
      case 'browser_snapshot': {
        const tab = await needTab();
        return afterAction(tab, signal);
      }
      case 'browser_click': case 'browser_type': case 'browser_select': case 'browser_scroll': case 'browser_back': {
        const tab = await needTab();
        await needSite(tab.url);
        await mark(tab.id);
        if (tool === 'browser_click') await d.click(tab.id, String(args.ref || ''));
        else if (tool === 'browser_type') await d.type(tab.id, String(args.ref || ''), String(args.text ?? ''), args.submit === true);
        else if (tool === 'browser_select') await d.select(tab.id, String(args.ref || ''), String(args.value ?? ''));
        else if (tool === 'browser_scroll') await d.scroll(tab.id, String(args.direction || 'down'), args.ref ? String(args.ref) : null);
        else await d.back(tab.id);
        if (signal.aborted) throw fail('stopped', 'stopped');
        await sleep(tool === 'browser_scroll' ? 100 : 250);
        await waitLoad(tab.id, tab.url);
        return afterAction(tab, signal);
      }
      case 'browser_screenshot': {
        const tab = await needTab();
        await needSite(tab.url);
        await mark(tab.id);
        const shot = await d.screenshot(tab.id, args.full_page === true);
        const t = await chrome.tabs.get(tab.id);
        return { ok: true, url: t.url, title: t.title, image: shot.image, ...(shot.note ? { note: shot.note } : {}) };
      }
      case 'browser_tabs': {
        const list = await teknikTabs();
        const cur = await currentTab();
        const action = args.action || 'list';
        if (action !== 'list') {
          const t = list[Number(args.index)];
          if (!t) throw fail(`There is no Teknik tab ${args.index}. Use browser_tabs to list them.`, 'no_tab');
          if (action === 'switch') { await chrome.tabs.update(t.id, { active: true }); await session.set({ tkCurrent: t.id }); }
          else { await chrome.tabs.remove(t.id); }
          const after = await teknikTabs(); const now = await currentTab();
          return { ok: true, tabs: after.map((x) => ({ title: x.title, url: x.url, current: !!now && x.id === now.id })) };
        }
        return { ok: true, tabs: list.map((x) => ({ title: x.title, url: x.url, current: !!cur && x.id === cur.id })) };
      }
      default: throw fail(`This browser does not know ${tool}.`, 'unknown_tool');
    }
  }

  if (globalThis.TeknikCdp) TeknikCdp.onUserCancel = () => { stopFromPage(); };

  return { start, disconnect, stopFromPage, shareTab, isTeknikTab, teknikTabs, browserKind,
    get connected() { return S.connected; }, _exec: exec };
})();

if (typeof globalThis !== 'undefined') globalThis.TeknikEndpoint = TeknikEndpoint;
