// Teknik Crew: named AI members with their own threads, a crew room, routines and a task board.
// Core mode only. Pages live under /crew in the main area; the main composer is hidden while a
// crew page is open and each crew chat has its own composer.
import { api, streamMessage } from './api.js';
import { el, ICONS, TurnView, renderUserMessage, contentText, contentImages, toolInfo } from './render.js';
import { faceSvg, faceNode, FACE_IDS } from './crew-faces.js';

const STATUS = { idle: 'Ready', working: 'Working', waiting: 'Waiting on you' };
const KNOWN_TOOLS = [
  ['web_search', 'Web search'], ['fetch_url', 'Read web pages'], ['remember', 'Save to shared memory'], ['recall', 'Search shared memory'],
  ['generate_image', 'Create images'], ['edit_image', 'Edit images'], ['mail_*', 'Email (when connected)'], ['cal_*', 'Calendar (when connected)'],
  ['pc_shell', 'Run commands on your computer'], ['pc_read_file', 'Read files on your computer'], ['pc_write_file', 'Write files on your computer'], ['pc_list_dir', 'List folders on your computer'],
];
const coarse = matchMedia('(pointer: coarse)').matches;
const fmtWhen = (s) => { const d = new Date(s); return Number.isNaN(d.getTime()) ? '' : d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }); };
const PLUS = '<svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>';

export function createCrew(ctx) {
  // ctx: { toast, thread, scroll, setTitle, setDrawer, navEl, onEnter(), onLeave(), onSpeak }
  const state = { data: null, enabled: false, view: null, stream: null };

  /* ---------- data ---------- */
  async function load() {
    if (!state.enabled) return null;
    try { state.data = await api.get('/api/crew'); } catch (e) { if (e.status !== 401) ctx.toast(e.message, 'error'); }
    renderNav();
    return state.data;
  }
  const members = () => (state.data ? state.data.members : []);
  const byId = (id) => members().find((m) => String(m.id) === String(id)) || null;

  /* ---------- sidebar entry ---------- */
  function renderNav() {
    const nav = ctx.navEl;
    if (!state.enabled) { nav.hidden = true; return; }
    nav.hidden = false;
    const n = state.data ? state.data.waiting_approvals : 0;
    const active = location.pathname.startsWith('/crew');
    const a = el('a', { href: '/crew', class: 'crew-nav-link' + (active ? ' active' : '') },
      el('span', { class: 'crew-nav-face', html: faceSvg('hook', { size: 20 }) }), el('span', { text: 'Crew' }),
      n ? el('span', { class: 'crew-badge', title: `${n} waiting for your OK`, text: String(n) }) : null);
    a.addEventListener('click', (e) => { e.preventDefault(); open('/crew'); });
    nav.replaceChildren(a);
  }

  /* ---------- routing ---------- */
  function setEnabled(on) { state.enabled = !!on; if (!on) { state.data = null; leave(); } renderNav(); }

  async function open(path, { push = true } = {}) {
    if (!state.enabled) return false;
    stopStream();
    ctx.setDrawer(false);
    if (push && location.pathname + location.search !== path) history.pushState({ crew: path }, '', path);
    ctx.onEnter();
    document.body.classList.add('crew-view');
    if (!state.data) await load();
    renderNav();
    const u = new URL(path, location.origin);
    const p = u.pathname.replace(/\/+$/, '');
    if (p === '/crew') return home();
    if (p === '/crew/room') return roomPage();
    if (p === '/crew/tasks') return tasksPage();
    if (p === '/crew/new') return hirePage();
    const m = p.match(/^\/crew\/(\d+)$/);
    if (m) return memberPage(m[1], u.searchParams.get('tab') || 'chat');
    return home();
  }

  function leave() {
    stopStream();
    if (document.body.classList.contains('crew-view')) { document.body.classList.remove('crew-view'); if (ctx.onLeave) ctx.onLeave(); }
    renderNav();
  }

  function page(title, ...children) {
    ctx.setTitle(title);
    const root = el('div', { class: 'crew-page' }, ...children);
    ctx.thread.replaceChildren(root);
    ctx.scroll.scrollTop = 0;
    return root;
  }
  const link = (path, label, cls = 'btn btn-sm') => el('a', { href: path, class: cls, text: label, onclick: (e) => { e.preventDefault(); open(path); } });
  const btn = (label, onClick, cls = 'btn btn-sm', html) => el('button', { type: 'button', class: cls, ...(html ? { html } : { text: label }), onclick: onClick, ...(html ? { 'aria-label': label, title: label } : {}) });

  /* ---------- home ---------- */
  async function home() {
    await load();
    const list = members();
    const head = el('div', { class: 'crew-head' },
      el('div', {}, el('h1', { text: 'Crew' }), el('p', { class: 'muted', text: 'Your own AI crew. Each member has a job, keeps notes, runs routines and asks before acting.' })),
      el('div', { class: 'crew-head-actions' }, link('/crew/room', 'Crew room'), link('/crew/tasks', state.data && state.data.waiting_approvals ? `Task board (${state.data.waiting_approvals})` : 'Task board'), link('/crew/new', 'Hire', 'btn btn-sm btn-primary')));
    if (!list.length) {
      const tpl = el('div', { class: 'crew-templates' }, ...(state.data ? state.data.templates : []).map((t) => templateCard(t, async () => {
        try { const m = await api.post('/api/crew/members', { template: t.id }); await load(); open(`/crew/${m.id}`); } catch (e) { ctx.toast(e.message, 'error'); }
      })));
      return page('Crew', head, el('div', { class: 'crew-empty' }, el('h2', { text: 'Hire your first crew member' }), el('p', { class: 'muted', text: 'Pick a starting point. You can rename them and change everything later.' }), tpl));
    }
    const grid = el('div', { class: 'crew-grid' }, ...list.map(memberCard));
    return page('Crew', head, grid);
  }

  function memberCard(m) {
    const card = el('a', { href: `/crew/${m.id}`, class: 'crew-card' + (m.enabled ? '' : ' off') },
      el('span', { class: 'crew-card-face', html: faceSvg(m.face, { size: 56, state: m.status === 'working' ? 'thinking' : 'idle', label: m.name }) }),
      el('span', { class: 'crew-card-main' }, el('b', { text: m.name }), el('span', { class: 'muted', text: m.role || 'Crew member' })),
      el('span', { class: `crew-status s-${m.enabled ? m.status : 'off'}`, text: m.enabled ? (STATUS[m.status] || m.status) : 'Off' }));
    card.addEventListener('click', (e) => { e.preventDefault(); open(`/crew/${m.id}`); });
    return card;
  }

  function templateCard(t, onPick) {
    const b = el('button', { type: 'button', class: 'crew-tpl' },
      el('span', { html: faceSvg(t.face, { size: 40 }) }),
      el('span', { class: 'crew-tpl-main' }, el('b', { text: `${t.name}, ${t.role}` }), el('span', { class: 'muted', text: t.personality })));
    b.addEventListener('click', onPick);
    return b;
  }

  /* ---------- hire ---------- */
  async function hirePage() {
    await load();
    const tpls = state.data ? state.data.templates : [];
    const form = memberForm({ name: '', role: '', personality: '', face: 'hook', model: '', tools: ['web_search', 'fetch_url', 'recall', 'remember'] }, async (body) => {
      const m = await api.post('/api/crew/members', body); await load(); open(`/crew/${m.id}`);
    }, 'Hire');
    const pick = el('div', { class: 'crew-templates compact' }, ...tpls.map((t) => templateCard(t, () => form.fill(t))));
    page('Hire a crew member', el('div', { class: 'crew-head' }, el('div', {}, el('h1', { text: 'Hire a crew member' }), el('p', { class: 'muted', text: 'Start from a template or fill it in yourself.' })), link('/crew', 'Back')),
      el('h3', { class: 'crew-h3', text: 'Templates' }), pick, el('h3', { class: 'crew-h3', text: 'Details' }), form.node);
  }

  // Shared form for hiring and editing. onSave(body) may throw; errors are shown.
  function memberForm(m, onSave, saveLabel) {
    const name = el('input', { class: 'input', maxlength: '32', placeholder: 'Name, for example Ava', 'aria-label': 'Name' });
    const role = el('input', { class: 'input', maxlength: '80', placeholder: 'Job, for example Researcher', 'aria-label': 'Job' });
    const pers = el('textarea', { class: 'input', rows: '3', placeholder: 'How they work and talk', 'aria-label': 'Personality' });
    const model = el('select', { class: 'input', 'aria-label': 'Model' });
    const faces = el('div', { class: 'crew-face-pick', role: 'radiogroup', 'aria-label': 'Face' });
    const toolsBox = el('div', { class: 'crew-tools' });
    const extra = el('input', { class: 'input', placeholder: 'More tools, comma separated (for example mcp__github__*)', 'aria-label': 'More tools' });
    const err = el('p', { class: 'form-error', hidden: true });
    let face = m.face || 'hook';
    const drawFaces = () => faces.replaceChildren(...FACE_IDS.map((f) => {
      const b = el('button', { type: 'button', class: 'crew-face-opt' + (f === face ? ' on' : ''), role: 'radio', 'aria-checked': String(f === face), 'aria-label': `Face ${f}`, html: faceSvg(f, { size: 40 }) });
      b.addEventListener('click', () => { face = f; drawFaces(); });
      return b;
    }));
    const drawTools = (list) => {
      const set = new Set(list || []);
      toolsBox.replaceChildren(...KNOWN_TOOLS.map(([id, label]) => el('label', { class: 'crew-tool' },
        el('input', { type: 'checkbox', value: id, ...(set.has(id) ? { checked: true } : {}) }), el('span', { text: label }))));
      extra.value = [...set].filter((t) => !KNOWN_TOOLS.some(([id]) => id === t)).join(', ');
    };
    const fill = (x) => {
      name.value = x.name || ''; role.value = x.role || ''; pers.value = x.personality || '';
      face = x.face || 'hook'; drawFaces(); drawTools(x.tools || []); model.value = x.model || '';
    };
    api.get('/api/status').then((s) => {
      model.replaceChildren(el('option', { value: '', text: 'Your default model' }),
        ...(s.models || []).map((x) => el('option', { value: x.id, text: x.id + (x.available ? '' : ' (offline)') })));
      model.value = m.model || '';
    }).catch(() => model.replaceChildren(el('option', { value: '', text: 'Your default model' })));
    fill(m);
    const save = el('button', { type: 'submit', class: 'btn btn-primary', text: saveLabel });
    const node = el('form', { class: 'crew-form' },
      field('Name', name), field('Job', role), field('Personality', pers), field('Face', faces), field('Model', model),
      field('Tools', el('div', {}, toolsBox, extra)), err, el('div', { class: 'crew-form-actions' }, save));
    node.addEventListener('submit', async (e) => {
      e.preventDefault(); err.hidden = true; save.disabled = true;
      const tools = [...toolsBox.querySelectorAll('input:checked')].map((i) => i.value)
        .concat(extra.value.split(',').map((x) => x.trim()).filter(Boolean));
      try { await onSave({ name: name.value.trim(), role: role.value.trim(), personality: pers.value.trim(), face, model: model.value || null, tools }); }
      catch (ex) { err.textContent = ex.message; err.hidden = false; }
      finally { save.disabled = false; }
    });
    return { node, fill };
  }
  const field = (label, control) => el('div', { class: 'crew-field' }, el('span', { class: 'crew-label', text: label }), control);

  /* ---------- member page ---------- */
  async function memberPage(id, tab) {
    let m;
    try { m = await api.get(`/api/crew/members/${id}`); } catch (e) {
      if (e.status === 404) { ctx.toast('That crew member is gone', 'error'); return open('/crew'); }
      return page('Crew', el('div', { class: 'notice', text: e.message }));
    }
    const face = faceNode(m.face, { size: 56, label: m.name, state: m.status === 'working' ? 'thinking' : 'idle' });
    const tabs = [['chat', 'Chat'], ['routines', 'Routines'], ['notes', 'Notes'], ['settings', 'Settings']];
    const tabBar = el('div', { class: 'crew-tabs', role: 'tablist' }, ...tabs.map(([t, label]) => {
      const b = el('button', { type: 'button', role: 'tab', class: 'crew-tab' + (t === tab ? ' on' : ''), 'aria-selected': String(t === tab), text: label });
      b.addEventListener('click', () => open(`/crew/${m.id}${t === 'chat' ? '' : `?tab=${t}`}`));
      return b;
    }));
    const head = el('div', { class: 'crew-member-head' }, face,
      el('div', { class: 'crew-member-title' }, el('h1', { text: m.name }), el('span', { class: 'muted', text: m.role || 'Crew member' })),
      el('span', { class: `crew-status s-${m.enabled ? m.status : 'off'}`, text: m.enabled ? (STATUS[m.status] || m.status) : 'Off' }),
      link('/crew', 'All crew'));
    const body = el('div', { class: 'crew-tab-body' });
    const root = page(m.name, head, tabBar, body);
    root.classList.add(tab === 'chat' ? 'with-chat' : 'no-chat');
    if (tab === 'routines') return routinesTab(m, body);
    if (tab === 'notes') return notesTab(m, body);
    if (tab === 'settings') return settingsTab(m, body);
    return chatView(body, { convId: m.thread_id, member: m, face });
  }

  /* ---------- chat (member thread and crew room) ---------- */
  async function chatView(container, { convId, member = null, room = false, face = null }) {
    const list = el('div', { class: 'crew-chat-list' });
    const input = el('textarea', { rows: '1', class: 'crew-input', placeholder: room ? 'Message the crew. Start with names to pick who answers: "Ava, ..."' : `Message ${member.name}`, 'aria-label': 'Message' });
    const send = el('button', { type: 'submit', class: 'send-btn', 'aria-label': 'Send', html: '<svg class="i-send" viewBox="0 0 24 24"><path d="M12 19V5M6 11l6-6 6 6"/></svg><svg class="i-stop" viewBox="0 0 24 24"><rect x="7" y="7" width="10" height="10" rx="2"/></svg>' });
    const form = el('form', { class: 'composer crew-composer' }, input, el('div', { class: 'composer-bar' }, el('span', { class: 'muted crew-hint', text: room ? 'Names at the start pick who answers. Otherwise the best fit replies.' : '' }), send));
    container.append(list, el('div', { class: 'crew-composer-wrap' }, form));
    const faceOf = (id) => { const mm = byId(id) || member; return mm ? mm.face : 'hook'; };
    const nameOf = (id) => { const mm = byId(id) || member; return mm ? mm.name : 'Crew'; };
    const makeTurn = (speakerId) => {
      const t = new TurnView({ onSpeak: ctx.onSpeak, onApproval: (callId, approve) => decide(convId, callId, approve ? 'once' : 'refuse') });
      const id = speakerId || (member && member.id);
      t.avatar.replaceChildren(faceNode(faceOf(id), { size: 30, label: nameOf(id) }));
      t.avatar.classList.add('crew-avatar');
      if (room && id) t.body.prepend(el('div', { class: 'crew-speaker', text: nameOf(id) }));
      const orig = t.requireApproval.bind(t);
      t.requireApproval = (d) => {
        orig(d);
        const tc = t.tools.get(d.call_id);
        if (tc && tc.approveBox) {
          const always = el('button', { type: 'button', class: 'btn btn-sm', text: 'Always allow' });
          always.addEventListener('click', async () => {
            always.disabled = true;
            try { await decide(convId, d.call_id, 'always'); tc.approveBox.remove(); tc.approveBox = null; t.setToolState(tc, 'running'); }
            catch { always.disabled = false; }
          });
          tc.approveBox.append(always);
          const p = tc.approveBox.querySelector('p');
          if (p) p.textContent = `${nameOf(id)} wants to ${toolInfo(tc.name, tc.source).ask || `use ${toolInfo(tc.name, tc.source).label}`}.`;
        }
      };
      return t;
    };

    // history
    try {
      const c = await api.get(`/api/crew/conversations/${convId}`);
      list.replaceChildren(...renderHistory(c.messages, makeTurn));
      if (!c.messages.length) list.append(el('div', { class: 'crew-chat-empty muted', text: room ? 'Say hello to the crew. Everyone you hired can answer here.' : `This is your thread with ${member.name}. Routines and hand-offs show up here too.` }));
    } catch (e) { list.replaceChildren(el('div', { class: 'notice', text: e.message })); }
    ctx.scroll.scrollTop = ctx.scroll.scrollHeight;

    const autosize = () => { input.style.height = 'auto'; input.style.height = `${Math.min(input.scrollHeight, innerHeight * 0.35)}px`; };
    input.addEventListener('input', autosize);
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey && !coarse) { e.preventDefault(); form.requestSubmit(); } });
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (state.stream) { stopStream(); return; }
      const text = input.value.trim();
      if (!text) return;
      input.value = ''; autosize();
      list.querySelector('.crew-chat-empty')?.remove();
      list.append(renderUserMessage(text));
      let turn = room ? null : makeTurn(member.id);
      if (turn) { list.append(turn.root); turn.showTyping(); }
      if (face) face.setState('thinking');
      const controller = new AbortController();
      state.stream = { controller }; form.classList.add('streaming'); send.setAttribute('aria-label', 'Stop');
      const scroll = () => { ctx.scroll.scrollTop = ctx.scroll.scrollHeight; };
      scroll();
      try {
        await streamMessage(convId, { content: text }, {
          signal: controller.signal,
          onEvent: (name, d) => {
            switch (name) {
              case 'speaker': if (turn && !turn.done) turn.finish(); turn = makeTurn(d.member_id); list.append(turn.root); turn.showTyping(); break;
              case 'reasoning': if (turn) turn.addReasoning(d.text || ''); break;
              case 'delta': if (turn) turn.addDelta(d.text || ''); if (face) face.setState('talking'); break;
              case 'tool_call': if (turn) turn.addToolCall(d); if (face) face.setState('thinking'); break;
              case 'approval_required': if (turn) turn.requireApproval(d); load(); break;
              case 'tool_result': if (turn) turn.toolResult(d); break;
              case 'done': if (turn) { if (d && d.content && !turn.fullText() && !turn.tools.size) turn.setText(d.content); turn.finish({ meta: d && d.model }); turn.done = true; } break;
              case 'error': if (turn) { turn.error(d && d.message ? d.message : 'Something went wrong.'); turn.finish(); turn.done = true; } break;
              default: break;
            }
            scroll();
          },
        });
      } catch (ex) {
        if (turn && !turn.done) { if (ex.name === 'AbortError') turn.note('Stopped.'); else turn.error(ex.message); turn.finish(); }
      } finally {
        state.stream = null; form.classList.remove('streaming'); send.setAttribute('aria-label', 'Send');
        if (face) face.setState('idle');
        load();
      }
    });
    if (!coarse) input.focus();
  }

  // Stored messages to turn views, starting a new turn whenever the speaker changes (crew room).
  function renderHistory(messages, makeTurn) {
    const nodes = []; let turn = null;
    const flush = () => { if (turn) { turn.view.finish({ meta: turn.meta }); nodes.push(turn.view.root); turn = null; } };
    for (const m of messages) {
      if (m.role === 'system') continue;
      if (m.role === 'user') { flush(); nodes.push(renderUserMessage(m.content)); continue; }
      if (m.role === 'assistant' && turn && m.crew_id && String(turn.speaker) !== String(m.crew_id)) flush();
      if (!turn) turn = { view: makeTurn(m.crew_id), meta: '', speaker: m.crew_id };
      const v = turn.view;
      if (m.role === 'assistant') {
        if (m.reasoning) { v.addReasoning(m.reasoning, false); v.endThinking(); }
        const text = contentText(m.content);
        if (text) v.setText(text);
        for (const tc of m.tool_calls || []) v.addToolCall({ call_id: tc.id, name: tc.name, arguments: tc.arguments, needs_approval: false });
        if (m.partial) v.note('This reply was cut off.');
        if (m.model) turn.meta = m.model;
      } else if (m.role === 'tool') {
        const imgs = contentImages(m.content);
        const text = contentText(m.content);
        v.toolResult({ call_id: m.tool_call_id, name: m.name, ok: m.ok !== false && !/^(error|denied)\b/i.test(text), result: text, file: imgs[0] ? { url: imgs[0], mime: 'image/png' } : null });
      }
    }
    flush();
    return nodes;
  }

  async function decide(convId, callId, decision) {
    try { await api.post('/api/crew/approvals', { conversation_id: convId, call_id: callId, decision }); load(); }
    catch (e) { ctx.toast(e.message, 'error'); throw e; }
  }

  function stopStream() { if (state.stream) { state.stream.controller.abort(); state.stream = null; } }

  async function roomPage() {
    let room;
    try { room = await api.get('/api/crew/room'); } catch (e) { return page('Crew room', el('div', { class: 'notice', text: e.message })); }
    const faces = el('div', { class: 'crew-room-faces' }, ...members().filter((m) => m.enabled).map((m) => el('span', { title: `${m.name}, ${m.role}`, html: faceSvg(m.face, { size: 28, label: m.name }) })));
    const body = el('div', { class: 'crew-tab-body' });
    const root = page('Crew room', el('div', { class: 'crew-member-head' }, el('div', { class: 'crew-member-title' }, el('h1', { text: 'Crew room' }), el('span', { class: 'muted', text: 'Talk to the whole crew at once.' })), faces, link('/crew', 'All crew')), body);
    root.classList.add('with-chat');
    if (!members().some((m) => m.enabled)) { body.append(el('div', { class: 'crew-chat-empty' }, el('p', { class: 'muted', text: 'Hire someone first.' }), link('/crew/new', 'Hire', 'btn btn-sm btn-primary'))); return; }
    chatView(body, { convId: room.id, room: true });
  }

  /* ---------- task board ---------- */
  async function tasksPage() {
    const body = el('div', { class: 'crew-board' });
    const titleIn = el('input', { class: 'input', placeholder: 'Add a task', 'aria-label': 'New task', maxlength: '200' });
    const add = el('form', { class: 'crew-task-add' }, titleIn, el('button', { type: 'submit', class: 'btn btn-sm btn-primary', text: 'Add' }));
    add.addEventListener('submit', async (e) => {
      e.preventDefault(); const t = titleIn.value.trim(); if (!t) return;
      try { await api.post('/api/crew/tasks', { title: t }); titleIn.value = ''; draw(); } catch (ex) { ctx.toast(ex.message, 'error'); }
    });
    page('Task board', el('div', { class: 'crew-head' }, el('div', {}, el('h1', { text: 'Task board' }), el('p', { class: 'muted', text: 'Approvals your crew is waiting on, and what is still open.' })), link('/crew', 'All crew')), add, body);
    async function draw() {
      let tasks = [];
      try { tasks = (await api.get('/api/crew/tasks')).data; } catch (e) { body.replaceChildren(el('div', { class: 'notice', text: e.message })); return; }
      const waiting = tasks.filter((t) => t.status === 'waiting_approval');
      const open_ = tasks.filter((t) => t.status === 'open');
      const closed = tasks.filter((t) => t.status === 'done' || t.status === 'refused').slice(0, 20);
      body.replaceChildren(
        section('Waiting for you', waiting, approvalCard, 'Nothing needs your OK right now.'),
        section('Open', open_, openCard, 'No open tasks.'),
        section('Recently closed', closed, closedCard, ''));
      load();
    }
    function section(title, items, render, emptyText) {
      if (!items.length && !emptyText) return el('span');
      return el('section', { class: 'crew-section' }, el('h3', { class: 'crew-h3', text: `${title}${items.length ? ` (${items.length})` : ''}` }),
        items.length ? el('div', { class: 'crew-task-list' }, ...items.map(render)) : el('p', { class: 'muted', text: emptyText }));
    }
    const who = (t) => (t.member_name ? el('span', { class: 'crew-task-who' }, el('span', { html: faceSvg(t.member_face || 'hook', { size: 22 }) }), el('span', { text: t.member_name })) : el('span', { class: 'crew-task-who muted', text: 'You' }));
    function approvalCard(t) {
      const a = t.approval || {};
      const info = toolInfo(a.tool || '', null);
      const args = el('pre', { class: 'crew-args' }, el('code', { text: JSON.stringify(a.arguments || {}, null, 2) }));
      const go = async (decision) => {
        try { await api.post(`/api/crew/tasks/${t.id}/decide`, { decision }); ctx.toast(decision === 'refuse' ? 'Refused' : 'Allowed'); draw(); }
        catch (e) { ctx.toast(e.message, 'error'); }
      };
      return el('div', { class: 'crew-task approval' }, el('div', { class: 'crew-task-top' }, who(t), el('span', { class: 'muted', text: fmtWhen(t.created_at) })),
        el('b', { text: `${t.member_name || 'A crew member'} wants to ${info.ask || `use ${info.label}`}` }), args,
        el('div', { class: 'crew-task-actions' }, btn('Refuse', () => go('refuse')), btn('Allow once', () => go('once'), 'btn btn-sm btn-primary'), btn('Always allow', () => go('always'))));
    }
    function openCard(t) {
      return el('div', { class: 'crew-task' }, el('div', { class: 'crew-task-top' }, who(t), el('span', { class: 'muted', text: fmtWhen(t.created_at) })),
        el('b', { text: t.title }), t.detail ? el('p', { class: 'muted', text: t.detail }) : null,
        el('div', { class: 'crew-task-actions' },
          btn('Done', async () => { try { await api.patch(`/api/crew/tasks/${t.id}`, { status: 'done' }); draw(); } catch (e) { ctx.toast(e.message, 'error'); } }, 'btn btn-sm btn-primary'),
          btn('Delete', async () => { try { await api.del(`/api/crew/tasks/${t.id}`); draw(); } catch (e) { ctx.toast(e.message, 'error'); } }, 'icon-btn', ICONS.trash)));
    }
    function closedCard(t) {
      const a = t.approval;
      const title = a && a.tool ? `${t.member_name || 'A crew member'} asked to ${toolInfo(a.tool, null).ask || `use ${toolInfo(a.tool, null).label}`}` : t.title;
      return el('div', { class: `crew-task closed s-${t.status}` }, el('div', { class: 'crew-task-top' }, who(t), el('span', { class: 'muted', text: t.status === 'refused' ? 'Refused' : 'Done' })),
        el('span', { text: title }), t.result ? el('p', { class: 'muted', text: t.result.slice(0, 200) }) : null);
    }
    draw();
  }

  /* ---------- routines ---------- */
  function routinesTab(m, body) {
    const tpls = state.data ? state.data.routine_templates : [];
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    const list = el('div', { class: 'crew-task-list' });
    const draw = () => {
      if (!m.routines.length) { list.replaceChildren(el('p', { class: 'muted', text: `${m.name} has no routines yet.` })); return; }
      list.replaceChildren(...m.routines.map((r) => {
        const toggle = el('input', { type: 'checkbox', ...(r.enabled ? { checked: true } : {}), 'aria-label': `Routine ${r.name} on` });
        toggle.addEventListener('change', async () => { try { Object.assign(r, await api.patch(`/api/crew/routines/${r.id}`, { enabled: toggle.checked })); draw(); } catch (e) { ctx.toast(e.message, 'error'); } });
        const when = r.kind === 'schedule' ? `${r.when_text || r.cron} (${r.tz})${r.enabled && r.next_run_at ? `, next ${fmtWhen(r.next_run_at)}` : ''}` : `When: ${(r.watch || []).length ? r.watch.join(', ') : 'any event'} arrives`;
        return el('div', { class: 'crew-task' },
          el('div', { class: 'crew-task-top' }, el('b', { text: r.name }), el('label', { class: 'crew-switch' }, toggle, el('span', { text: 'On' }))),
          el('span', { class: 'muted', text: when }),
          r.prompt ? el('p', { class: 'muted', text: r.prompt.slice(0, 240) }) : null,
          r.last_status ? el('span', { class: 'muted small', text: `Last run ${fmtWhen(r.last_run_at)}: ${r.last_status === 'ok' ? 'done' : r.last_status}` }) : null,
          el('div', { class: 'crew-task-actions' },
            r.kind === 'schedule' ? btn('Run now', async () => { try { await api.post(`/api/crew/routines/${r.id}/run`); ctx.toast(`${m.name} is on it. The result lands in the chat.`); } catch (e) { ctx.toast(e.message, 'error'); } }) : null,
            btn('Delete', async () => { try { await api.del(`/api/crew/routines/${r.id}`); m.routines = m.routines.filter((x) => x.id !== r.id); draw(); } catch (e) { ctx.toast(e.message, 'error'); } }, 'icon-btn', ICONS.trash)));
      }));
    };
    draw();
    // new routine form
    const tplSel = el('select', { class: 'input', 'aria-label': 'Start from' }, el('option', { value: '', text: 'Custom routine' }), ...tpls.map((t) => el('option', { value: t.id, text: t.name })));
    const name = el('input', { class: 'input', placeholder: 'Name', maxlength: '80', 'aria-label': 'Routine name' });
    const kind = el('select', { class: 'input', 'aria-label': 'Kind' }, el('option', { value: 'schedule', text: 'On a schedule' }), el('option', { value: 'watch', text: 'When something arrives' }));
    const when = el('input', { class: 'input', placeholder: 'every day at 8am, weekdays at 9:30, every monday at 6pm', 'aria-label': 'When' });
    const watch = el('div', { class: 'crew-tools' }, ...['mail', 'calendar', 'webhook'].map((w) => el('label', { class: 'crew-tool' }, el('input', { type: 'checkbox', value: w }), el('span', { text: { mail: 'New mail', calendar: 'Calendar events', webhook: 'Webhooks' }[w] }))));
    const prompt = el('textarea', { class: 'input', rows: '3', placeholder: 'What should they do each time?', 'aria-label': 'Instructions' });
    const topics = el('input', { class: 'input', placeholder: 'News topics, comma separated (optional)', 'aria-label': 'News topics' });
    const err = el('p', { class: 'form-error', hidden: true });
    const sync = () => {
      const t = tpls.find((x) => x.id === tplSel.value);
      if (t) { name.value = t.name; kind.value = t.kind; when.value = t.when_text || ''; prompt.value = t.prompt || ''; watch.querySelectorAll('input').forEach((i) => { i.checked = (t.watch || []).includes(i.value); }); }
      const brief = tplSel.value === 'morning_brief';
      prompt.closest('.crew-field').hidden = brief; topics.closest('.crew-field').hidden = !brief;
      when.closest('.crew-field').hidden = kind.value !== 'schedule'; watch.closest('.crew-field').hidden = kind.value !== 'watch';
    };
    const form = el('form', { class: 'crew-form' }, field('Start from', tplSel), field('Name', name), field('Kind', kind), field('When', when), field('Watch for', watch), field('Instructions', prompt), field('News topics', topics), err,
      el('div', { class: 'crew-form-actions' }, el('span', { class: 'muted small', text: `Times are in ${tz}.` }), el('button', { type: 'submit', class: 'btn btn-primary', text: 'Add routine' })));
    tplSel.addEventListener('change', sync); kind.addEventListener('change', sync);
    form.addEventListener('submit', async (e) => {
      e.preventDefault(); err.hidden = true;
      const b = { member_id: m.id, name: name.value.trim(), kind: kind.value, tz, prompt: prompt.value.trim() };
      if (tplSel.value) b.template = tplSel.value;
      if (b.kind === 'schedule') b.when = when.value.trim();
      else b.watch = [...watch.querySelectorAll('input:checked')].map((i) => i.value);
      if (tplSel.value === 'morning_brief') b.options = { topics: topics.value.split(',').map((x) => x.trim()).filter(Boolean) };
      try { const r = await api.post('/api/crew/routines', b); m.routines.push(r); draw(); form.reset(); sync(); ctx.toast('Routine added'); }
      catch (ex) { err.textContent = ex.message; err.hidden = false; }
    });
    body.append(list, el('h3', { class: 'crew-h3', text: 'New routine' }), form);
    sync();
  }

  /* ---------- notes ---------- */
  function notesTab(m, body) {
    const list = el('ol', { class: 'crew-notes' });
    const draw = () => {
      list.replaceChildren(...m.notes.map((n, i) => el('li', {}, el('span', { text: n }),
        btn('Remove note', async () => { await saveNotes(m.notes.filter((_, j) => j !== i)); }, 'icon-btn', ICONS.trash))));
      if (!m.notes.length) list.replaceChildren(el('p', { class: 'muted', text: `${m.name} has no notes yet. They add their own as they learn, and you can add some here.` }));
    };
    const saveNotes = async (notes) => { try { m.notes = (await api.patch(`/api/crew/members/${m.id}`, { notes })).notes; draw(); } catch (e) { ctx.toast(e.message, 'error'); } };
    const input = el('input', { class: 'input', maxlength: '300', placeholder: 'Add a note', 'aria-label': 'New note' });
    const form = el('form', { class: 'crew-task-add' }, input, el('button', { type: 'submit', class: 'btn btn-sm btn-primary', text: 'Add' }));
    form.addEventListener('submit', (e) => { e.preventDefault(); const t = input.value.trim(); if (t) { saveNotes([...m.notes, t]); input.value = ''; } });
    draw();
    body.append(el('p', { class: 'muted', text: `Up to 20 short notes that only ${m.name} reads. Your shared memories are read by everyone.` }), list, form);
  }

  /* ---------- settings ---------- */
  function settingsTab(m, body) {
    const form = memberForm(m, async (b) => { await api.patch(`/api/crew/members/${m.id}`, b); await load(); ctx.toast('Saved'); open(`/crew/${m.id}?tab=settings`, { push: false }); }, 'Save');
    const always = el('div', { class: 'crew-always' }, ...(m.always_allow.length ? m.always_allow.map((t) => el('span', { class: 'crew-chip' }, el('span', { text: toolInfo(t, null).label }),
      btn(`Stop always allowing ${t}`, async () => { await api.patch(`/api/crew/members/${m.id}`, { always_allow: m.always_allow.filter((x) => x !== t) }); open(`/crew/${m.id}?tab=settings`, { push: false }); }, 'icon-btn', ICONS.close)))
      : [el('span', { class: 'muted', text: `${m.name} asks before every action that needs approval.` })]));
    const onOff = btn(m.enabled ? 'Turn off' : 'Turn on', async () => { await api.patch(`/api/crew/members/${m.id}`, { enabled: !m.enabled }); await load(); open(`/crew/${m.id}?tab=settings`, { push: false }); });
    const del = btn(`Remove ${m.name}`, async () => {
      if (!confirm(`Remove ${m.name}? Their thread, notes and routines are deleted.`)) return;
      try { await api.del(`/api/crew/members/${m.id}`); await load(); open('/crew'); } catch (e) { ctx.toast(e.message, 'error'); }
    }, 'btn btn-sm btn-danger');
    body.append(form.node, el('h3', { class: 'crew-h3', text: 'Always allowed' }), always,
      el('h3', { class: 'crew-h3', text: 'Member' }), el('div', { class: 'crew-task-actions' }, onOff, del));
  }

  return { load, open, leave, setEnabled, renderNav, isOpen: () => document.body.classList.contains('crew-view') };
}
