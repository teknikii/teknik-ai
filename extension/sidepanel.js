// Teknik for Chrome: side panel chat.
// Streams from POST /api/conversations/:id/messages (docs/contracts.md section 4).
'use strict';

const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text !== undefined) n.textContent = text; return n; };

const PAGE_OPEN = TeknikPageCtx.OPEN;
const PAGE_CLOSE = TeknikPageCtx.CLOSE;
// Model roles. Each role uses the first id the Core knows: new ids (main, quick, coder) on current Cores,
// the old ones (teknik, teknik-fast, teknik-code) on Cores from before the rename.
const MODELS = [
  { id: 'main', ids: ['main', 'teknik'], label: 'Main' },
  { id: 'quick', ids: ['quick', 'teknik-fast'], label: 'Quick' },
  { id: 'coder', ids: ['coder', 'teknik-code'], label: 'Coder' },
];
const OLD_MODEL = { teknik: 'main', 'teknik-fast': 'quick', 'teknik-code': 'coder' };
const TOOL_LABELS = {
  web_search: 'Web search', fetch_url: 'Read web page', remember: 'Remember', recall: 'Recall',
  generate_image: 'Make image', pc_shell: 'Run command on your computer', pc_read_file: 'Read file on your computer',
  pc_write_file: 'Write file on your computer', pc_list_dir: 'List folder on your computer',
};

const state = {
  convId: null,
  busy: false,
  abort: null,
  usePage: false,
  attachments: [], // {id, url, preview, name}
  tabIds: [], // tabs picked to send with the next message (ask across tabs)
  openAfterSend: false, // "Open in Teknik" before the chat existed: open it once Core has it
  model: 'main',
};

// The tab Teknik should read. In the real side panel that is the active tab of this window.
// ?tab=<id> pins a tab (used by the automated test, which opens this page as a normal tab).
async function targetTab() {
  const pinned = new URLSearchParams(location.search).get('tab');
  if (pinned) return chrome.tabs.get(Number(pinned));
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return tab;
}

// Ask for site access. Must be called first thing in a click handler (needs the user gesture).
function requestSiteAccess() {
  try { return chrome.permissions.request({ origins: ['<all_urls>'] }).catch(() => false); } catch { return Promise.resolve(false); }
}

const readPage = (tabId) => TeknikPageCtx.readPage(tabId);
const pageContext = (page) => TeknikPageCtx.pageContext(page);

// ---------- markdown ----------
function renderMarkdown(target, text) {
  const html = DOMPurify.sanitize(marked.parse(text || '', { breaks: true, gfm: true }));
  target.innerHTML = html;
  target.querySelectorAll('a').forEach((a) => { a.target = '_blank'; a.rel = 'noopener noreferrer'; });
  target.querySelectorAll('pre').forEach((pre) => {
    const b = el('button', 'copy', 'Copy');
    b.addEventListener('click', () => {
      navigator.clipboard.writeText(pre.querySelector('code') ? pre.querySelector('code').innerText : pre.innerText);
      b.textContent = 'Copied'; setTimeout(() => { b.textContent = 'Copy'; }, 1200);
    });
    pre.appendChild(b);
  });
}

async function setAuthImage(img, url) {
  try { const u = await TeknikApi.fileUrl(url); if (u) img.src = u; } catch { /* leave blank */ }
}

// ---------- message rendering ----------
function scrollDown(force) {
  const m = $('messages');
  if (force || m.scrollHeight - m.scrollTop - m.clientHeight < 120) m.scrollTop = m.scrollHeight;
}

function hideWelcome() { const w = $('welcome'); if (w) w.remove(); }

function renderUser(content) {
  hideWelcome();
  const wrap = el('div', 'msg user');
  let text = '';
  const images = [];
  if (typeof content === 'string') text = content;
  else if (Array.isArray(content)) {
    for (const p of content) {
      if (p.type === 'text') text += (text ? '\n' : '') + p.text;
      else if (p.type === 'image_url' && p.image_url) images.push(p.image_url.url);
    }
  }
  if (text.startsWith(PAGE_OPEN) && text.includes(PAGE_CLOSE)) {
    const idx = text.indexOf(PAGE_CLOSE);
    const ctx = text.slice(PAGE_OPEN.length, idx);
    text = text.slice(idx + PAGE_CLOSE.length);
    const title = (ctx.match(/^Title: (.*)$/m) || [])[1] || 'this page';
    const d = el('details', 'ctx');
    d.appendChild(el('summary', '', `With page: ${title}`));
    d.appendChild(el('pre', '', ctx));
    wrap.appendChild(d);
  }
  if (text) wrap.appendChild(el('div', 'bubble', text));
  if (images.length) {
    const row = el('div', 'imgs');
    for (const u of images) { const img = el('img'); img.alt = 'attached image'; setAuthImage(img, u); row.appendChild(img); }
    wrap.appendChild(row);
  }
  $('messages').appendChild(wrap);
  scrollDown(true);
}

// An assistant turn: an ordered list of reasoning, text and tool blocks.
class AssistantTurn {
  constructor() {
    hideWelcome();
    this.root = el('div', 'msg assistant');
    $('messages').appendChild(this.root);
    this.text = null; this.textBuf = '';
    this.reason = null; this.reasonBuf = '';
    this.tools = new Map();
    this.pendingRender = false;
  }
  reasoning(t) {
    if (this.text && !this.textBuf) { this.text.remove(); this.text = null; }
    if (!this.reason) {
      this.reason = el('details', 'reasoning');
      this.reason.appendChild(el('summary', '', 'Thinking'));
      this.reasonBody = el('div', 'r');
      this.reason.appendChild(this.reasonBody);
      this.root.appendChild(this.reason);
      this.reasonBuf = '';
    }
    this.reasonBuf += t;
    this.reasonBody.textContent = this.reasonBuf;
    scrollDown();
  }
  delta(t) {
    this.reason = null;
    if (!this.text) { this.text = el('div', 'md cursor'); this.root.appendChild(this.text); this.textBuf = ''; }
    this.textBuf += t;
    if (!this.pendingRender) {
      this.pendingRender = true;
      requestAnimationFrame(() => { this.pendingRender = false; if (this.text) { renderMarkdown(this.text, this.textBuf); this.text.classList.add('cursor'); } scrollDown(); });
    }
  }
  setText(t) { this.delta(''); this.textBuf = t; renderMarkdown(this.text, t); }
  closeText() {
    if (this.text && !this.textBuf) this.text.remove();
    else if (this.text) { renderMarkdown(this.text, this.textBuf); this.text.classList.remove('cursor'); }
    this.text = null; this.reason = null;
  }
  tool(callId, name, args) {
    this.closeText();
    let t = this.tools.get(callId);
    if (t) return t;
    const box = el('div', 'tool');
    const head = el('div', 'head');
    head.appendChild(el('span', 'name', TOOL_LABELS[name] || name));
    const st = el('span', 'state', 'Running');
    head.appendChild(st);
    box.appendChild(head);
    const a = summarizeArgs(name, args);
    if (a) box.appendChild(el('div', 'args', a));
    this.root.appendChild(box);
    t = { box, st, name };
    this.tools.set(callId, t);
    scrollDown();
    return t;
  }
  approval(callId, name, args, onAnswer) {
    const t = this.tool(callId, name, args);
    t.box.classList.add('pending-approval');
    t.st.textContent = 'Needs your OK';
    const row = el('div', 'approve');
    const yes = el('button', 'primary', 'Allow');
    const no = el('button', '', 'Deny');
    row.append(yes, no);
    t.box.appendChild(row);
    const answer = async (approve) => {
      yes.disabled = true; no.disabled = true;
      try {
        await onAnswer(approve);
        row.replaceWith(el('div', 'small muted', approve ? 'Allowed' : 'Denied'));
        t.box.classList.remove('pending-approval');
        // The result may already have arrived while this answer was in flight.
        if (!t.box.classList.contains('ok') && !t.box.classList.contains('fail')) t.st.textContent = approve ? 'Running' : 'Denied';
      } catch (e) {
        yes.disabled = false; no.disabled = false;
        t.st.textContent = `Could not send answer: ${e.message}`;
      }
    };
    yes.addEventListener('click', () => answer(true));
    no.addEventListener('click', () => answer(false));
    scrollDown(true);
  }
  toolResult(callId, name, ok, result, file) {
    const t = this.tool(callId, name, {});
    t.box.classList.remove('pending-approval');
    t.box.classList.add(ok ? 'ok' : 'fail');
    t.st.textContent = ok ? 'Done' : 'Failed';
    const old = t.box.querySelector('.approve'); if (old) old.remove();
    if (result) {
      const d = el('details');
      d.appendChild(el('summary', 'small muted', 'Result'));
      d.appendChild(el('pre', '', String(result)));
      t.box.appendChild(d);
    }
    if (file && file.url) { const img = el('img'); img.alt = 'tool image'; setAuthImage(img, file.url); t.box.appendChild(img); }
    scrollDown();
  }
  error(msg) { this.closeText(); this.root.appendChild(el('div', 'error-line', msg)); scrollDown(true); }
  finish() { this.closeText(); }
}

function summarizeArgs(name, args) {
  if (!args || typeof args !== 'object') return '';
  if (args.query) return args.query;
  if (args.url) return args.url;
  if (args.command) return args.command;
  if (args.prompt) return args.prompt;
  if (args.path) return args.path;
  if (args.text) return args.text;
  const s = JSON.stringify(args);
  return s === '{}' ? '' : s.slice(0, 300);
}

function renderHistory(conv) {
  $('messages').innerHTML = '';
  let turn = null;
  for (const m of conv.messages || []) {
    if (m.role === 'user') { turn = null; renderUser(m.content); continue; }
    if (m.role === 'assistant') {
      if (!turn) turn = new AssistantTurn();
      if (m.reasoning) { turn.reasoning(m.reasoning); turn.reason = null; }
      const text = typeof m.content === 'string' ? m.content : '';
      if (text) { turn.setText(text); turn.closeText(); }
      for (const c of m.tool_calls || []) turn.tool(c.id, c.name, c.arguments);
      if (m.partial) turn.root.appendChild(el('div', 'small muted', 'Stopped early'));
      continue;
    }
    if (m.role === 'tool' && turn) {
      let text = ''; let file = null;
      if (typeof m.content === 'string') text = m.content;
      else if (Array.isArray(m.content)) {
        for (const p of m.content) {
          if (p.type === 'text') text += p.text;
          else if (p.type === 'image_url') file = { url: p.image_url.url };
        }
      }
      turn.toolResult(m.tool_call_id, m.name, true, text, file);
      const t = turn.tools.get(m.tool_call_id); if (t) t.st.textContent = 'Done';
    }
  }
  if (!(conv.messages || []).length) showWelcome();
  scrollDown(true);
}

function showWelcome() {
  $('messages').innerHTML = `
    <div class="welcome" id="welcome">
      <h2>Ask about anything</h2>
      <p>Ask about the tab you are on with <span class="ico-inline" title="Use this page"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/><path d="M9 13h6M9 17h4"/></svg></span> or attach a screenshot with <span class="ico-inline" title="Screenshot"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 8a2 2 0 0 1 2-2h2l1.5-2h5L16 6h2a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2z"/><circle cx="12" cy="13" r="3.5"/></svg></span> so Teknik can see it.</p>
    </div>`;
}

// ---------- attachments + toggles ----------
function renderAttachments() {
  const row = $('attach-row');
  row.innerHTML = '';
  if (state.usePage) {
    const c = el('span', 'chip');
    c.appendChild(el('span', '', 'This page will be sent'));
    const x = el('button', '', 'x'); x.title = 'Remove';
    x.addEventListener('click', () => setUsePage(false));
    c.appendChild(x);
    row.appendChild(c);
  }
  if (state.tabIds.length) {
    const c = el('span', 'chip');
    c.appendChild(el('span', '', `${state.tabIds.length} tab${state.tabIds.length > 1 ? 's' : ''} will be sent`));
    const x = el('button', '', 'x'); x.title = 'Remove';
    x.addEventListener('click', () => { state.tabIds = []; renderAttachments(); });
    c.appendChild(x);
    row.appendChild(c);
  }
  state.attachments.forEach((a, i) => {
    const c = el('span', 'chip');
    const img = el('img'); img.src = a.preview; img.alt = '';
    c.appendChild(img);
    c.appendChild(el('span', '', a.name));
    const x = el('button', '', 'x'); x.title = 'Remove';
    x.addEventListener('click', () => { state.attachments.splice(i, 1); renderAttachments(); });
    c.appendChild(x);
    row.appendChild(c);
  });
}

function setUsePage(on) {
  state.usePage = on;
  $('btn-page').classList.toggle('on', on);
  $('btn-page').setAttribute('aria-pressed', on ? 'true' : 'false');
  renderAttachments();
}

async function takeScreenshot() {
  const access = requestSiteAccess();
  const btn = $('btn-shot');
  btn.disabled = true;
  try {
    await access;
    const tab = await targetTab();
    if (!tab) throw new Error('No tab to capture.');
    const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
    const blob = await (await fetch(dataUrl)).blob();
    const f = await TeknikApi.json('POST', '/api/files?name=screenshot.png', { raw: blob, contentType: 'image/png' });
    state.attachments.push({ id: f.id, url: f.url, preview: dataUrl, name: 'Screenshot' });
    renderAttachments();
  } catch (e) {
    flash(`Screenshot failed: ${e.message}`);
  } finally { btn.disabled = false; }
}

function flash(msg) {
  const t = new AssistantTurn();
  t.error(msg);
}

// ---------- sending ----------
function setBusy(b) {
  state.busy = b;
  $('btn-send').classList.toggle('hidden', b);
  $('btn-stop').classList.toggle('hidden', !b);
  $('input').disabled = false;
}

// A chat in this panel drives the browser the panel lives in once that browser is paired with this Core
// (meta.browser your-browser + meta.browser_endpoint, contracts section 45): "go to google" opens Google here.
async function ensureConversation() {
  const own = await TeknikApi.ownBrowser().catch(() => null);
  const meta = own && own.id ? { browser: 'your-browser', browser_endpoint: own.id } : null;
  if (state.convId) {
    // A chat opened from the list, or one started before pairing: tie it to this browser once.
    if (meta && state.convBrowser !== own.id) {
      await TeknikApi.json('PATCH', `/api/conversations/${state.convId}`, { body: { meta } }).catch(() => null);
      state.convBrowser = own.id;
    }
    return state.convId;
  }
  const c = await TeknikApi.json('POST', '/api/conversations', { body: { source: 'chrome', model: state.model, ...(meta ? { meta } : {}) } });
  state.convId = c.id;
  state.convBrowser = meta ? own.id : null;
  return c.id;
}

// Allow on a browser step that goes to a site: ask this browser for that site in the same click (a permission prompt
// must come straight from the click), so the step runs instead of stopping at "this browser has not given Teknik
// access". Only the site in the card, and its www twin.
function siteOrigins(name, args) {
  if (!/^browser_/.test(String(name || ''))) return [];
  let host = '';
  try { host = new URL(String((args && args.url) || '')).hostname; } catch { host = String((args && args.site) || '').replace(/:\d+$/, ''); }
  if (!/^[a-z0-9.-]+$/i.test(host) || !host.includes('.')) return [];
  const twin = host.startsWith('www.') ? host.slice(4) : `www.${host}`;
  return [`*://${host}/*`, `*://${twin}/*`];
}
function askSite(name, args) {
  const origins = siteOrigins(name, args);
  if (!origins.length || !chrome.permissions || !chrome.permissions.request) return Promise.resolve(false);
  try { return Promise.resolve(chrome.permissions.request({ origins })).catch(() => false); } catch { return Promise.resolve(false); }
}

async function send({ text, page } = {}) {
  if (state.busy) return;
  const typed = text !== undefined ? text : $('input').value.trim();
  if (!typed && !state.attachments.length && !state.usePage && !page && !state.tabIds.length) return;
  setBusy(true);
  let body = typed;
  let tabsCtx = null;
  try {
    if (state.tabIds.length) tabsCtx = TeknikPageCtx.tabsContext(await TeknikPageCtx.readTabs(state.tabIds));
    else if (!page && state.usePage) {
      const tab = await targetTab();
      if (!tab) throw new Error('No tab to read.');
      page = await readPage(tab.id);
    }
  } catch (e) {
    setBusy(false);
    state.openAfterSend = false;
    flash(`Could not read the page: ${/permission|Cannot access/i.test(e.message) ? 'The browser blocked access to this page.' : e.message}`);
    return;
  }
  if (tabsCtx) body = tabsCtx + (typed || 'Compare these tabs.');
  else if (page) body = pageContext(page) + (typed || 'Summarize this page.');
  let content = body;
  if (state.attachments.length) {
    content = [{ type: 'text', text: body || 'What is in this image?' }];
    for (const a of state.attachments) content.push({ type: 'image_url', image_url: { url: a.url } });
  }

  $('input').value = ''; autoGrow();
  const sentAttachments = state.attachments;
  state.attachments = [];
  state.tabIds = [];
  setUsePage(false);
  renderUser(content);
  const turn = new AssistantTurn();
  turn.delta('');

  const ac = new AbortController();
  state.abort = ac;
  let convId;
  try {
    convId = await ensureConversation();
    if (state.openAfterSend) { state.openAfterSend = false; TeknikPageCtx.openInTeknik(convId); }
    await TeknikApi.stream(`/api/conversations/${convId}/messages`, { content, model: state.model, stream: true }, (ev, d) => {
      switch (ev) {
        case 'reasoning': turn.reasoning(d.text || ''); break;
        case 'delta': turn.delta(d.text || ''); break;
        case 'tool_call': turn.tool(d.call_id, d.name, d.arguments); break;
        case 'approval_required':
          turn.approval(d.call_id, d.name, d.arguments, (approve) => {
            const site = approve ? askSite(d.name, d.arguments) : Promise.resolve(false); // still inside the click
            return site.then(() => TeknikApi.json('POST', `/api/conversations/${convId}/approvals`, { body: { call_id: d.call_id, approve } }));
          });
          break;
        case 'tool_result': turn.toolResult(d.call_id, d.name, d.ok, d.result, d.file); break;
        case 'error': turn.error(d.message || 'Something went wrong.'); break;
        case 'done': turn.finish(); break;
        default: break;
      }
    }, ac.signal);
    turn.finish();
  } catch (e) {
    if (e.name === 'AbortError') { turn.finish(); turn.root.appendChild(el('div', 'small muted', 'Stopped')); }
    else {
      turn.error(e.status === 401 && e.type !== 'provider_error' ? 'Your API key was not accepted. Open Settings to update it.' : e.message);
      if (!convId) { state.attachments = sentAttachments; renderAttachments(); }
    }
  } finally {
    state.abort = null;
    setBusy(false);
    loadRecent();
  }
}

// ---------- recent chats ----------
async function loadRecent() {
  const nav = $('recent');
  try {
    const r = await TeknikApi.json('GET', '/api/conversations?limit=50');
    const mine = (r.data || []).filter((c) => c.source === 'chrome').slice(0, 10);
    nav.innerHTML = '';
    if (!mine.length) { nav.appendChild(el('div', 'empty small muted', 'No chats from this side panel yet.')); return; }
    for (const c of mine) {
      const b = el('button', 'item' + (c.id === state.convId ? ' active' : ''), c.title || 'New chat');
      b.title = c.title || '';
      b.addEventListener('click', () => openConversation(c.id));
      nav.appendChild(b);
    }
  } catch { /* status dot shows connection problems */ }
}

async function openConversation(id) {
  if (state.busy) return;
  try {
    const conv = await TeknikApi.json('GET', `/api/conversations/${id}`);
    state.convId = conv.id;
    state.convBrowser = conv.meta && conv.meta.browser === 'your-browser' ? conv.meta.browser_endpoint || null : null;
    renderHistory(conv);
    $('recent').classList.add('hidden');
    loadRecent();
  } catch (e) { flash(`Could not open that chat: ${e.message}`); }
}

function newChat() {
  if (state.abort) state.abort.abort();
  state.convId = null;
  state.convBrowser = null;
  state.attachments = [];
  state.tabIds = [];
  setUsePage(false);
  $('recent').classList.add('hidden');
  showWelcome();
  $('input').focus();
  loadRecent();
}

// ---------- status + models ----------
// One-line status: a dot plus a short word; the full sentence lives in the tooltip and aria-label.
function setStatus(kind, long, short) {
  $('status-dot').className = 'dot ' + kind;
  $('status-label').textContent = short;
  $('status').title = long;
  $('status').setAttribute('aria-label', long);
}
function setNotice(text) {
  const n = $('offline-notice');
  n.textContent = text || '';
  n.classList.toggle('hidden', !text);
}

async function refreshStatus() {
  try {
    const s = await TeknikApi.json('GET', '/api/status');
    if (s.local) {
      const pr = s.provider;
      const ok = !!(pr && pr.ok);
      setStatus(ok ? 'online' : 'offline', pr ? (ok ? `Using ${pr.name}` : (pr.error || `${pr.name} is not reachable`)) : 'No AI set up', ok ? 'Online' : 'Offline');
      setNotice(ok ? '' : (pr ? `${pr.name} is not answering right now. Check it in Settings.` : 'Set up your AI in Settings to start.'));
      const sel = $('model');
      sel.innerHTML = '';
      for (const m of s.models || []) { const o = el('option', '', m.label); o.value = m.id; sel.appendChild(o); }
      sel.disabled = true; sel.title = 'Change the model in Settings';
      return;
    }
    $('model').disabled = false;
    const names = (s.nodes || []).map((n) => n.name);
    const avail = Object.fromEntries((s.models || []).map((m) => [m.id, m.available]));
    const anyAvail = Object.values(avail).some(Boolean);
    if (names.length) setStatus('online', `${names.join(', ')} online`, 'Online');
    else if (anyAvail) setStatus('online', 'No computer online; answering with your providers', 'Online');
    else setStatus('offline', 'No computer online', 'Offline');
    setNotice(names.length || anyAvail ? '' : 'Your computer is offline. Teknik can still answer if you add a provider in the app.');
    const sel = $('model');
    const cur = state.model;
    sel.innerHTML = '';
    for (const m of MODELS) {
      const id = m.ids.find((x) => x in avail) || m.id;
      const o = el('option', '', m.label); // role name only; availability is in the title, not the label
      o.value = id;
      if (!avail[id]) { o.dataset.offline = '1'; o.title = `${m.label} is not available right now`; }
      sel.appendChild(o);
    }
    // Keep the chosen role even if this Core uses the other id for it.
    const role = MODELS.find((m) => m.ids.includes(cur));
    sel.value = role ? (role.ids.find((x) => x in avail) || role.id) : cur;
    state.model = sel.value || cur;
    const picked = sel.selectedOptions[0];
    sel.title = picked && picked.dataset.offline ? picked.title : 'Model';
  } catch (e) {
    setStatus('offline', e.status === 401 ? 'API key not accepted' : 'Cannot reach your Teknik Core', e.status === 401 ? 'Key' : 'Offline');
    setNotice(e.status === 401 ? 'Your API key was not accepted. Open Settings to update it.' : 'Cannot reach your Teknik Core. Check its address in Settings.');
  }
}

function fillModelsOffline() {
  const sel = $('model');
  sel.innerHTML = '';
  for (const m of MODELS) { const o = el('option', '', m.label); o.value = m.id; sel.appendChild(o); }
  sel.value = state.model;
}

// ---------- context menu hand-off ----------
async function takePending() {
  const { pending } = await chrome.storage.session.get('pending');
  if (!pending) return;
  await chrome.storage.session.remove('pending');
  if (Date.now() - pending.id > 120000) return;
  if (pending.type === 'selection') {
    const quote = (pending.selection || '').split('\n').map((l) => `> ${l}`).join('\n');
    $('input').value = `About this selection from "${pending.title}":\n${quote}\n\n`;
    autoGrow();
    $('input').focus();
    $('input').setSelectionRange($('input').value.length, $('input').value.length);
  } else if (pending.type === 'summarize') {
    if (pending.error || !pending.page) { flash(pending.error || 'Could not read the page.'); return; }
    newChat();
    send({ text: 'Summarize this page.', page: pending.page });
  }
}

// ---------- ask across tabs ----------
// The list asks for site access first (from the click), so the browser can show every tab's title and read it.
async function openTabPicker() {
  const box = $('tab-picker');
  if (!box.classList.contains('hidden')) { box.classList.add('hidden'); return; }
  // Tabs on sites Teknik may not read yet show up once the person allows it (the list fills in again then).
  requestSiteAccess().then((ok) => { if (ok && !box.classList.contains('hidden')) fillTabPicker(); });
  await fillTabPicker();
  box.classList.remove('hidden');
}
async function fillTabPicker() {
  const here = await targetTab().catch(() => null);
  const tabs = await TeknikPageCtx.pickableTabs(here ? here.windowId : undefined);
  const list = $('tp-list');
  list.innerHTML = '';
  if (!tabs.length) list.appendChild(el('p', 'muted small', 'No web pages are open in this window.'));
  for (const t of tabs) {
    const row = el('label', 'tp-row');
    const cb = el('input'); cb.type = 'checkbox'; cb.value = String(t.id);
    cb.checked = state.tabIds.includes(t.id) || (!state.tabIds.length && here && t.id === here.id);
    let host = ''; try { host = new URL(t.url).host; } catch { /* odd url */ }
    const text = el('span', 'tp-text');
    text.append(el('span', 'tp-title', t.title || host || t.url), el('span', 'tp-host muted small', host));
    row.append(cb, text);
    list.appendChild(row);
  }
}
function useTabs() {
  state.tabIds = [...$('tp-list').querySelectorAll('input:checked')].map((c) => Number(c.value));
  if (state.tabIds.length) setUsePage(false);
  $('tab-picker').classList.add('hidden');
  renderAttachments();
  $('input').focus();
}

// ---------- open in Teknik ----------
// Continue in the full app: the chat already lives in Teknik Core, so the app opens it at <Core>/c/<id>. Before the
// first message, the page (and anything typed) is sent first, so the app opens a chat that has it.
async function showOpenApp() {
  $('btn-open-app').classList.toggle('hidden', (await TeknikApi.mode()) === 'local');
}
async function openInTeknik() {
  if ((await TeknikApi.mode()) === 'local') return;
  if (state.convId && !state.busy) { await TeknikPageCtx.openInTeknik(state.convId); return; }
  if (state.busy) { if (state.convId) await TeknikPageCtx.openInTeknik(state.convId); else state.openAfterSend = true; return; }
  state.openAfterSend = true;
  if (!state.tabIds.length && !state.attachments.length) setUsePage(true);
  send({ text: $('input').value.trim() || 'Let us talk about this page.' });
}

// ---------- browser use (phase 18 B2) ----------
// A line above the composer while Teknik may use this browser: share the tab you are on, or allow a site it asked for.
let stripSeq = 0;
async function renderBrowserStrip() {
  const seq = ++stripSeq; // several storage changes at once: only the last render draws
  const strip = $('browser-strip');
  const { browserToken, browserOn } = await chrome.storage.local.get(['browserToken', 'browserOn']);
  if (!browserToken || !browserOn) {
    // Signed in to a Core but this browser is not paired (or turned off): one line that says so, and where to fix it.
    const core = await TeknikApi.mode() === 'core' && await TeknikApi.configured();
    if (seq !== stripSeq) return;
    strip.innerHTML = '';
    if (!core) { strip.classList.add('hidden'); return; }
    strip.appendChild(el('span', 'muted', browserToken ? 'Teknik cannot use this browser: it is turned off.' : 'Teknik cannot use this browser yet.'));
    const go = el('button', 'ghost', browserToken ? 'Turn on in settings' : 'Set up in settings'); go.id = 'btn-browser-setup';
    go.addEventListener('click', () => showSetup(true));
    strip.appendChild(go);
    strip.classList.remove('hidden');
    return;
  }
  const { tkSiteRequest } = await chrome.storage.session.get('tkSiteRequest').catch(() => ({}));
  if (seq !== stripSeq) return;
  strip.innerHTML = '';
  if (tkSiteRequest && Date.now() - tkSiteRequest.at < 10 * 60 * 1000) {
    strip.appendChild(el('span', '', `Teknik asked to use ${tkSiteRequest.host}.`));
    const allow = el('button', 'primary', `Allow ${tkSiteRequest.host}`); allow.id = 'btn-allow-site';
    allow.addEventListener('click', async () => {
      let ok = false;
      try { ok = await chrome.permissions.request({ origins: [tkSiteRequest.pattern] }); } catch { ok = false; }
      if (ok) await chrome.storage.session.remove('tkSiteRequest');
      renderBrowserStrip();
    });
    const no = el('button', 'ghost', 'Not now');
    no.addEventListener('click', async () => { await chrome.storage.session.remove('tkSiteRequest'); renderBrowserStrip(); });
    strip.append(allow, no);
  } else {
    strip.appendChild(el('span', 'muted', 'Teknik can use the Teknik tabs in this browser.'));
    const share = el('button', '', 'Let Teknik use this tab'); share.id = 'btn-share-tab';
    share.addEventListener('click', async () => {
      const tab = await targetTab().catch(() => null);
      if (!tab) return;
      const o = (() => { try { const u = new URL(tab.url); return /^https?:$/.test(u.protocol) ? `${u.protocol}//${u.hostname}/*` : null; } catch { return null; } })();
      if (!o) { flash('Teknik can only use web pages.'); return; }
      let ok = false;
      try { ok = await chrome.permissions.request({ origins: [o] }); } catch { ok = false; }
      if (!ok) { flash('Teknik needs access to this site to use the tab.'); return; }
      await chrome.runtime.sendMessage({ teknik: 'share', tabId: tab.id });
      share.textContent = 'Shared'; share.disabled = true;
    });
    strip.appendChild(share);
  }
  strip.classList.remove('hidden');
}

// ---------- wiring ----------
function autoGrow() {
  const t = $('input');
  t.style.height = 'auto';
  t.style.height = Math.min(t.scrollHeight, 180) + 'px';
}

async function showSetup(show) {
  $('setup').classList.toggle('hidden', !show);
  $('messages').classList.toggle('hidden', show);
  $('composer').classList.toggle('hidden', show);
  $('recent').classList.add('hidden');
  if (show) {
    await renderSetup($('setup'), {
      onSaved: () => setTimeout(() => { showSetup(false); startConnected(); }, 500),
    });
    const b = el('div', 'browser-card'); b.id = 'browser-setup';
    $('setup').appendChild(b);
    renderBrowserSetup(b);
  }
}

// Firefox already titles its sidebar "Teknik": drop our duplicate name there (Chrome keeps the brand).
if (!(chrome.sidePanel && chrome.sidePanel.open) && typeof browser !== 'undefined' && browser.sidebarAction) document.documentElement.classList.add('in-sidebar');

async function init() {
  const saved = await chrome.storage.local.get('model');
  if (saved.model) state.model = OLD_MODEL[saved.model] || saved.model;
  fillModelsOffline();

  $('btn-send').addEventListener('click', () => send());
  $('btn-stop').addEventListener('click', () => { if (state.abort) state.abort.abort(); });
  $('btn-new').addEventListener('click', newChat);
  $('btn-history').addEventListener('click', () => { $('recent').classList.toggle('hidden'); loadRecent(); });
  $('btn-settings').addEventListener('click', () => showSetup($('setup').classList.contains('hidden')));
  $('btn-page').addEventListener('click', () => {
    if (state.usePage) { setUsePage(false); return; }
    requestSiteAccess();
    setUsePage(true);
  });
  $('btn-shot').addEventListener('click', takeScreenshot);
  $('btn-tabs').addEventListener('click', openTabPicker);
  $('tp-use').addEventListener('click', useTabs);
  $('tp-cancel').addEventListener('click', () => $('tab-picker').classList.add('hidden'));
  $('btn-open-app').addEventListener('click', openInTeknik);
  $('model').addEventListener('change', (e) => { state.model = e.target.value; chrome.storage.local.set({ model: state.model }); });
  $('input').addEventListener('input', autoGrow);
  $('input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); }
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'session' && changes.pending && changes.pending.newValue) takePending();
    if (area === 'local' && (changes.apiKey || changes.coreUrl || changes.mode || changes.local)) { if (changes.mode) newChat(); refreshStatus(); loadRecent(); showOpenApp(); }
    if ((area === 'session' && (changes.tkSiteRequest || changes.tkStatus)) || (area === 'local' && (changes.browserOn || changes.browserToken || changes.apiKey || changes.mode))) renderBrowserStrip();
  });

  if (!(await TeknikApi.configured())) { showSetup(true); return; }
  startConnected();
}

let started = false;
function startConnected() {
  refreshStatus();
  loadRecent();
  takePending();
  showOpenApp();
  renderBrowserStrip();
  $('input').focus();
  if (started) return;
  started = true;
  setInterval(refreshStatus, 30000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshStatus(); });
}

init();
