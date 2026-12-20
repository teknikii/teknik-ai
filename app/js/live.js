// Live sessions (docs/contracts.md section 35): a terminal session someone shared with `teknik code --share` (or
// /share in OpenCode) shows up here. The page #/live/<id> streams the transcript, answers permission requests inline
// (through the approvals inbox, kind live), sends messages and interrupts (full sharing only) and stops sharing.
// The sidebar shows a "Live" list while GET /api/live is not empty (polled every 10 s). Core mode only.
import { api } from './api.js';
import { el, ICONS, TurnView, renderUserMessage } from './render.js';

const POLL_MS = 10000;
const STATE_TEXT = { busy: 'Working', idle: 'Waiting for you', ended: 'Ended' };
const REASONS = { stopped: 'Sharing was stopped.', unshared: 'Sharing was stopped in the terminal.', exit: 'The terminal session closed.',
  revoked: 'The terminal\'s key was revoked.', host_gone: 'The terminal stopped answering.', mode_change: 'Sharing changed in the terminal.' };

function folderName(f) { return f ? String(f).split(/[\\/]/).filter(Boolean).pop() || f : ''; }
function where(s) {
  const bits = [];
  if (s.folder) bits.push(folderName(s.folder));
  if (s.remote) bits.push(`on ${s.remote}`);
  else if (s.host) bits.push(`on ${s.host}`);
  if (s.computer && s.computer !== s.host) bits.push(`(${s.computer})`);
  return bits.join(' ');
}

// Reads an SSE response; onEvent(type, data, id). Resolves when the stream ends.
async function readStream(res, onEvent) {
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.search(/\r?\n\r?\n/)) >= 0) {
      const block = buf.slice(0, i);
      buf = buf.slice(i).replace(/^\r?\n\r?\n/, '');
      let type = 'message'; let id = null; const data = [];
      for (const line of block.split(/\r?\n/)) {
        if (line.startsWith('event:')) type = line.slice(6).trim();
        else if (line.startsWith('id:')) id = Number(line.slice(3).trim());
        else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
      }
      if (!data.length) continue;
      try { onEvent(type, JSON.parse(data.join('\n')), id); } catch { /* bad event */ }
    }
  }
}

export function createLive(ctx) {
  // ctx: { toast, thread, scroll, setTitle, setDrawer, navEl, onEnter(), onDone() }
  let enabled = false;
  let sessions = [];
  let pollTimer = null;
  let view = null; // the open page
  const isOpen = () => document.body.classList.contains('live-view');

  function setEnabled(on) {
    enabled = !!on;
    if (!on) { leave(); sessions = []; renderNav(); clearInterval(pollTimer); pollTimer = null; return; }
    if (!pollTimer) { pollTimer = setInterval(() => { if (!document.hidden) load(); }, POLL_MS); }
  }

  async function load() {
    if (!enabled) return;
    try { sessions = (await api.get('/api/live')).data || []; } catch { sessions = []; }
    renderNav();
  }

  // Sidebar: a "Live" heading with each open session, shown only while something is shared.
  function renderNav() {
    const nav = ctx.navEl;
    if (!nav) return;
    const open = sessions.filter((s) => s.state !== 'ended');
    if (!enabled || !open.length) { nav.hidden = true; nav.replaceChildren(); return; }
    const cur = view && view.id;
    nav.replaceChildren(
      el('div', { class: 'live-nav-head' }, el('span', { class: 'live-dot', 'aria-hidden': 'true' }), el('span', { text: 'Live' })),
      ...open.map((s) => {
        const a = el('a', { class: `live-nav-link${s.id === cur ? ' active' : ''}`, href: `/live/${s.id}`, title: s.title },
          el('span', { class: 'live-nav-title', text: s.title || 'Terminal session' }),
          el('span', { class: 'live-nav-sub', text: where(s) || (s.kind === 'chat' ? 'Terminal chat' : 'Terminal') }));
        if (s.waiting) a.append(el('span', { class: 'live-badge', text: String(s.waiting), 'aria-label': `${s.waiting} waiting for you` }));
        a.addEventListener('click', (e) => { e.preventDefault(); openPage(`/live/${s.id}`); });
        return a;
      }));
    nav.hidden = false;
  }

  function leave() {
    document.body.classList.remove('live-view');
    if (view) { view.close(); view = null; }
    renderNav();
  }

  async function openPage(path, { push = true } = {}) {
    if (!enabled) return false;
    const m = String(path).match(/^\/live\/([A-Za-z0-9_-]{22})\/?$/);
    if (!m) return false;
    ctx.setDrawer(false);
    if (push && location.pathname !== path) history.pushState({ live: m[1] }, '', path);
    if (view) { view.close(); view = null; }
    ctx.onEnter();
    document.body.classList.add('live-view');
    view = page(m[1]);
    renderNav();
    return true;
  }

  // ---------- one session page ----------
  function page(id) {
    const ac = new AbortController();
    let s = null; let lastSeq = 0; let turn = null; let closed = false;
    const perms = new Map(); // request_id -> {box, buttons, row}

    const head = el('div', { class: 'live-head' });
    const log = el('div', { class: 'live-log', 'aria-live': 'polite' });
    const banner = el('div', { class: 'live-ended', hidden: true });
    const input = el('textarea', { class: 'live-input', rows: '1', placeholder: 'Message the terminal session', 'aria-label': 'Message the terminal session' });
    const send = el('button', { type: 'submit', class: 'send-btn live-send', 'aria-label': 'Send', html: '<svg class="i-send" viewBox="0 0 24 24"><path d="M12 19V5M6 11l6-6 6 6"/></svg>' });
    const form = el('form', { class: 'live-composer', hidden: true }, input, send);
    const root = el('div', { class: 'live-page' }, head, log, banner, form);
    ctx.thread.replaceChildren(root);
    // Any other page replaces the thread: leave the live view then (no hook needed in every other page).
    const gone = new MutationObserver(() => { if (!root.isConnected && view && view.id === id) leave(); });
    gone.observe(ctx.thread, { childList: true });
    ctx.setTitle('Live session');

    const stick = () => { const sc = ctx.scroll; if (sc) sc.scrollTop = sc.scrollHeight; };
    const turnView = () => {
      if (!turn) { turn = new TurnView({}); log.append(turn.root); }
      return turn;
    };
    const endTurn = () => { if (turn) { turn.finish({ speakable: false }); turn = null; } };

    function renderHead() {
      if (!s) return;
      ctx.setTitle(s.title || 'Live session');
      const state = el('span', { class: 'live-state', 'data-state': s.state, text: STATE_TEXT[s.state] || s.state });
      const chips = [state];
      if (s.mode === 'view') chips.push(el('span', { class: 'live-chip', text: 'View only' }));
      const actions = el('div', { class: 'live-actions' });
      if (s.state !== 'ended') {
        if (s.mode === 'full') actions.append(el('button', { type: 'button', class: 'btn btn-sm', text: 'Interrupt', onclick: interrupt }));
        actions.append(el('button', { type: 'button', class: 'btn btn-sm btn-danger', text: 'Stop sharing', onclick: stopSharing }));
      }
      const facts = el('div', { class: 'live-facts' });
      if (s.folder) facts.append(el('span', { class: 'live-fact', title: s.folder }, el('span', { html: ICONS.folder }), el('span', { text: s.folder })));
      if (s.remote || s.host) facts.append(el('span', { class: 'live-fact' }, el('span', { html: ICONS.terminal }), el('span', { text: s.remote || s.host })));
      if (s.computer) facts.append(el('span', { class: 'live-fact', text: `Computer: ${s.computer}` }));
      head.replaceChildren(el('div', { class: 'live-head-row' }, el('div', { class: 'live-chips' }, ...chips), actions), facts);
      form.hidden = s.mode !== 'full' || s.state === 'ended';
    }

    function permissionCard(ev) {
      const t = turnView();
      const box = el('div', { class: 'live-perm', 'data-state': 'waiting' });
      const what = ev.resources && ev.resources.length ? ev.resources.join(', ') : '';
      box.append(el('p', { class: 'live-perm-q' }, el('b', { text: `OpenCode asks to ${ev.action || 'continue'}` }), what ? el('span', { text: `: ${what}` }) : ''));
      if (ev.metadata_preview && ev.metadata_preview !== '{}') {
        box.append(el('details', { class: 'live-perm-more' }, el('summary', { text: 'Details' }), el('pre', { text: ev.metadata_preview })));
      }
      const row = el('div', { class: 'live-perm-actions' });
      const buttons = [];
      if (s && s.mode === 'full') {
        for (const [decision, label, cls] of [['once', 'Allow once', 'btn-primary'], ['always', 'Always allow', ''], ['refuse', 'Refuse', 'btn-danger']]) {
          const b = el('button', { type: 'button', class: `btn btn-sm ${cls}`.trim(), text: label });
          b.addEventListener('click', () => decide(ev.request_id, decision));
          buttons.push(b); row.append(b);
        }
      } else row.append(el('span', { class: 'muted', text: 'Answer it in the terminal.' }));
      box.append(row);
      t.body.append(box);
      perms.set(ev.request_id, { box, buttons, row });
    }

    function resolvePerm(requestId, text) {
      const p = perms.get(requestId);
      if (!p) return;
      p.box.dataset.state = 'done';
      p.row.replaceChildren(el('span', { class: 'live-perm-done', text }));
    }

    async function decide(requestId, decision) {
      const p = perms.get(requestId);
      if (p) p.buttons.forEach((b) => { b.disabled = true; });
      try {
        await api.post(`/api/approvals/${encodeURIComponent(`live:${id}:${requestId}`)}/decide`, { decision });
        resolvePerm(requestId, decision === 'refuse' ? 'Refused, sent to the terminal' : 'Allowed, sent to the terminal');
      } catch (e) {
        if (e.status === 404) resolvePerm(requestId, 'Already answered');
        else { ctx.toast(e.message, 'error'); if (p) p.buttons.forEach((b) => { b.disabled = false; }); }
      }
    }

    function onEvent(type, ev, seq) {
      if (seq && seq <= lastSeq) return;
      if (seq) lastSeq = seq;
      switch (type) {
        case 'hello': break;
        case 'user_message': {
          endTurn();
          const node = renderUserMessage(ev.text);
          if (ev.from === 'app') node.classList.add('live-from-app');
          log.append(node);
          break;
        }
        case 'text': turnView().addDelta(ev.delta || ''); break;
        case 'text_end': if (turn) turn.curText = null; break;
        case 'reasoning': turnView().addReasoning(ev.delta || ''); break;
        case 'tool': {
          const t = turnView();
          if (ev.status === 'running' && !t.tools.has(ev.call_id)) {
            const card = t.addToolCall({ call_id: ev.call_id, name: ev.name, arguments: ev.input_preview || '{}' });
            if (ev.subagent) card.head.querySelector('.tool-title small').textContent = `in ${ev.subagent}`;
          } else if (ev.status !== 'running') t.toolResult({ call_id: ev.call_id, name: ev.name, ok: ev.status === 'ok', result: ev.output_preview || '' });
          break;
        }
        case 'permission': permissionCard(ev); break;
        case 'permission_resolved': resolvePerm(ev.request_id, `${ev.reply === 'reject' ? 'Refused' : ev.reply === 'always' ? 'Always allowed' : 'Allowed'} ${ev.by === 'app' ? 'from the app' : 'in the terminal'}`); break;
        case 'status':
          if (s && s.state !== 'ended') { s.state = ev.state; renderHead(); }
          if (ev.state === 'idle') endTurn();
          else if (ev.state === 'busy') turnView().showTyping();
          break;
        case 'ended':
          endTurn();
          if (s) { s.state = 'ended'; renderHead(); }
          for (const [rid, p] of perms) if (p.box.dataset.state === 'waiting') resolvePerm(rid, 'Not answered');
          banner.textContent = `${REASONS[ev.reason] || 'Sharing ended.'} The session keeps running in the terminal; its history is in your chats.`;
          banner.hidden = false;
          load();
          break;
        default:
      }
      stick();
    }

    async function connect() {
      let tries = 0;
      while (!closed && !(s && s.state === 'ended')) {
        try {
          const res = await fetch(`/api/live/${encodeURIComponent(id)}/stream`, {
            credentials: 'same-origin', signal: ac.signal,
            headers: { accept: 'text/event-stream', ...(lastSeq ? { 'last-event-id': String(lastSeq) } : {}) },
          });
          if (res.status === 404) { notFound(); return; }
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          tries = 0;
          await readStream(res, onEvent);
        } catch { if (closed) return; }
        if (closed || (s && s.state === 'ended')) return;
        await new Promise((r) => setTimeout(r, Math.min(15000, 1000 * 2 ** tries++)));
      }
    }

    function notFound() {
      log.replaceChildren(el('div', { class: 'notice', text: 'This live session is gone. It ended a while ago, or it was shared by another account.' }));
      form.hidden = true; head.replaceChildren();
    }

    async function interrupt() {
      try { await api.post(`/api/live/${encodeURIComponent(id)}/input`, { type: 'interrupt' }); ctx.toast('Asked the terminal to stop'); } catch (e) { ctx.toast(e.message, 'error'); }
    }
    async function stopSharing() {
      if (!confirm('Stop sharing this session? It keeps running in the terminal.')) return;
      try { await api.del(`/api/live/${encodeURIComponent(id)}`); } catch (e) { if (e.status !== 404) ctx.toast(e.message, 'error'); }
      load();
    }
    const autosize = () => { input.style.height = 'auto'; input.style.height = `${Math.min(input.scrollHeight, innerHeight * 0.3)}px`; };
    input.addEventListener('input', autosize);
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !matchMedia('(pointer: coarse)').matches) { e.preventDefault(); form.requestSubmit(); }
    });
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const text = input.value.trim();
      if (!text) return;
      send.disabled = true;
      try {
        await api.post(`/api/live/${encodeURIComponent(id)}/input`, { type: 'message', text });
        input.value = ''; autosize();
      } catch (err) { ctx.toast(err.status === 409 ? 'This session is shared view-only.' : err.message, 'error'); }
      send.disabled = false;
    });

    (async () => {
      try { s = await api.get(`/api/live/${encodeURIComponent(id)}`); } catch (e) {
        if (e.status === 404) { notFound(); return; }
        log.replaceChildren(el('div', { class: 'notice', text: e.message })); return;
      }
      delete s.events; // the stream replays the buffer from the start, so the page builds itself from that
      renderHead();
      connect();
    })();

    return { id, close: () => { closed = true; ac.abort(); gone.disconnect(); } };
  }

  return { open: openPage, leave, load, setEnabled, isOpen };
}
