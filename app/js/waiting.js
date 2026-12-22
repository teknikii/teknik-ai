// Waiting for you (/waiting): every step that waits for the owner's yes or no, in one list (docs/contracts.md
// section 26): Hands-on tool calls held by a conversation, Crew tasks and shared terminal sessions. Each item is the
// one approval card (js/approval-card.js), answered through POST /api/approvals/:id/decide, with a link to where it
// came from. The Code view's coding agent lists its own requests the same way in the project (its agent runs inside
// the Code view, so its requests never wait while this page shows).
import { api } from './api.js';
import { el, ICONS } from './render.js';
import { approvalCard, questionFor, approvalPreview as preview } from './approval-card.js';
import { deviceCard } from './device-ask.js';

const KIND = { device: 'Devices that want to connect', conversation: 'Conversations', crew_task: 'Crew', live: 'Terminal sessions' };

// The question and the one-line preview come from approval-card.js, so the Code view's sheet words them the same.
export { questionFor };

export function createWaiting(ctx) {
  // ctx: { thread, setTitle, setDrawer, toast, onEnter, openTarget(approval), poll() -> Promise, getList() -> [] }
  let root = null;
  const isOpen = () => !!(root && root.isConnected);

  function render(list) {
    if (!isOpen()) return;
    const items = Array.isArray(list) ? list : [];
    const intro = el('p', { text: items.length ? 'Steps that wait for your yes or no: devices that want to connect, and steps from every conversation, Crew task and shared terminal session.' : '' });
    const groups = [];
    for (const kind of Object.keys(KIND)) {
      const mine = items.filter((a) => a.kind === kind);
      if (!mine.length) continue;
      groups.push(el('section', { class: 'waiting-group' }, el('h2', { text: KIND[kind] }), ...mine.map(item)));
    }
    root.replaceChildren(el('h1', { text: 'Waiting for you' }), intro,
      ...(groups.length ? groups : [el('div', { class: 'waiting-empty', text: 'Nothing is waiting for you. When the AI asks before it acts, it shows up here.' })]));
  }

  function item(a) {
    // A device that wants to connect ("Firefox wants to connect"): the code and Allow or Deny.
    if (a.kind === 'device') {
      return el('div', { class: 'waiting-item', 'data-id': a.id },
        el('div', { class: 'waiting-meta' }, el('span', { html: ICONS.hand }), el('span', { class: 'waiting-title', text: a.title || 'A device wants to connect' })),
        deviceCard(a, { toast: ctx.toast, onDone: () => ctx.poll() }));
    }
    const what = preview(a.arguments, a.tool);
    const card = approvalCard({
      question: questionFor(a),
      resources: what ? [what] : [],
      decisions: Array.isArray(a.decisions) && a.decisions.length ? a.decisions : undefined,
      keys: false,
      onDecide: async (decision) => {
        try { await api.post(`/api/approvals/${encodeURIComponent(a.id)}/decide`, { decision }); }
        catch (e) {
          if (e.status === 404) { card.settle('Already answered or no longer waiting'); ctx.poll(); return false; }
          ctx.toast(e.message, 'error'); throw e;
        }
        ctx.poll();
        return undefined;
      },
    });
    const open = el('button', { type: 'button', class: 'waiting-open', text: a.kind === 'crew_task' ? 'Open Crew' : 'Open', onclick: () => ctx.openTarget(a) });
    return el('div', { class: 'waiting-item', 'data-id': a.id },
      el('div', { class: 'waiting-meta' }, el('span', { html: a.kind === 'live' ? ICONS.live : a.kind === 'crew_task' ? ICONS.inbox : ICONS.hand }),
        el('span', { class: 'waiting-title', text: a.title || 'Untitled' }), open),
      card.node);
  }

  function open({ push = true } = {}) {
    ctx.setDrawer(false);
    if (push && location.pathname !== '/waiting') history.pushState({ waiting: 1 }, '', '/waiting');
    ctx.onEnter();
    root = el('div', { class: 'waiting-page' });
    ctx.thread.replaceChildren(root);
    ctx.setTitle('Waiting for you');
    document.body.classList.add('waiting-view');
    const gone = new MutationObserver(() => { if (!root.isConnected) { document.body.classList.remove('waiting-view'); gone.disconnect(); if (ctx.onLeave) ctx.onLeave(); } });
    gone.observe(ctx.thread, { childList: true });
    render(ctx.getList());
    ctx.poll();
  }

  // New answers from the approvals poll: redraw, but keep the cards someone is answering right now.
  function update(list) {
    if (!isOpen()) return;
    const busy = root.querySelector('.ap-btn:disabled');
    if (busy) return;
    const have = [...root.querySelectorAll('.waiting-item')].map((n) => n.dataset.id).join('\n');
    const next = (list || []).map((a) => a.id).join('\n');
    if (have !== next || !root.querySelector('h1')) render(list);
  }

  return { open, update, isOpen };
}
