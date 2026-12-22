// "Firefox wants to connect": a program on one of the owner's devices (the browser extension, the teknik command)
// asks to sign in to this Teknik. Only the signed-in app answers it (core/api/device.js, the approvals inbox kind
// "device"). The same short code shows on both sides; the owner checks it and presses Allow or Deny. A new request
// also opens a sheet over the app, once.
import { api } from './api.js';
import { el } from './render.js';

const WHAT = {
  extension: 'It can then chat with your AI from the browser and, when you ask in its side panel, open, read and click pages in that browser. Passwords, cards and payments always ask you first.',
  cli: 'The teknik command can then use your AI and your chats from the terminal.',
  code: 'The Code view can then use your AI and your projects.',
  desktop: 'The Teknik app on that device can then use this Teknik.',
  other: 'That program can then use your AI and your chats.',
};
const who = (a) => (a.title || '').replace(/ wants to connect$/, '') || 'The program';

function decideError(e) {
  if (e.status === 410) return 'This request expired. Start it again on the device.';
  if (e.status === 409) return 'This request was already answered.';
  if (e.status === 404) return 'This request is gone.';
  if (e.status === 403) return 'Sign in to Teknik in this window first.';
  return e.message;
}

/** The card for one waiting device: the code, what Allow means, Allow and Deny. onDone(status) after an answer. */
export function deviceCard(a, { toast, onDone } = {}) {
  const msg = el('p', { class: 'device-ask-error', role: 'alert', hidden: true });
  const allow = el('button', { type: 'button', class: 'btn btn-primary', 'data-device': 'allow', text: 'Allow' });
  const deny = el('button', { type: 'button', class: 'btn', 'data-device': 'deny', text: 'Deny' });
  const act = async (decision) => {
    allow.disabled = true; deny.disabled = true; msg.hidden = true;
    try {
      const r = await api.post(`/api/approvals/${encodeURIComponent(a.id)}/decide`, { decision });
      if (toast) toast(r.status === 'allowed' ? `${who(a)} is connected` : `${who(a)} was turned down`);
      if (onDone) onDone(r.status);
    } catch (e) { msg.textContent = decideError(e); msg.hidden = false; allow.disabled = false; deny.disabled = false; }
  };
  allow.addEventListener('click', () => act('once'));
  deny.addEventListener('click', () => act('refuse'));
  const facts = [a.computer ? `On ${a.computer}` : null, a.arguments && a.arguments.address ? `from ${a.arguments.address}` : null].filter(Boolean).join(', ');
  return el('div', { class: 'device-ask-card', 'data-id': a.id },
    el('div', { class: 'device-ask-code', 'aria-label': 'Code' }, a.code || ''),
    el('p', { class: 'device-ask-check', text: `Check that ${who(a)} shows this same code. Allow only if you started this.` }),
    el('p', { class: 'device-ask-what', text: WHAT[a.client] || WHAT.other }),
    ...(facts ? [el('p', { class: 'device-ask-facts', text: facts })] : []),
    msg,
    el('div', { class: 'device-ask-actions' }, deny, allow));
}

/**
 * The sheet over the app for a new request. offer(list) is called with every approvals poll; a request it has not
 * shown yet opens the sheet (one at a time). The first poll after start counts too: a request made just before the app
 * opened still shows.
 */
export function createDeviceAsk({ toast, onAnswered } = {}) {
  const shown = new Set();
  let open = null;
  function close() { if (open) { open.node.remove(); open = null; } }
  function show(a) {
    shown.add(a.id);
    const node = el('div', { class: 'device-ask', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'device-ask-title' });
    const later = el('button', { type: 'button', class: 'ib device-ask-close', 'aria-label': 'Decide later', title: 'Decide later (it stays in Waiting for you)', text: '\u00d7' });
    later.addEventListener('click', close);
    node.append(el('div', { class: 'device-ask-sheet' },
      el('div', { class: 'device-ask-head' }, el('h2', { id: 'device-ask-title', text: a.title || 'A device wants to connect' }), later),
      deviceCard(a, { toast, onDone: () => { close(); if (onAnswered) onAnswered(); } })));
    node.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });
    document.body.append(node);
    open = { node, id: a.id };
    node.querySelector('[data-device="allow"]').focus();
  }
  return {
    offer(list) {
      // Only a program on this computer asking this Teknik app (here); others wait in the list and on /link.
      const waiting = (Array.isArray(list) ? list : []).filter((a) => a && a.kind === 'device' && a.here);
      if (open && !waiting.some((a) => a.id === open.id)) close(); // answered elsewhere or expired
      if (open) return;
      const fresh = waiting.find((a) => !shown.has(a.id));
      if (fresh) show(fresh);
    },
    close,
    isOpen: () => !!open,
  };
}
