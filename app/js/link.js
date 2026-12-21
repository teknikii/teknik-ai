// Link a device (contracts section 25): a program (the teknik command, the Code view, the browser extension) shows a
// short code; the owner checks it here and approves or denies it. Approving gives that program its own API key,
// limited to the access ticked here. Core mode only, signed in with a browser session.
import { api } from './api.js';
import { el } from './render.js';

const SCOPE_LABELS = {
  chat: 'Chat with models (/v1, voice)',
  conversations: 'Chats, projects, memories, schedules',
  files: 'Files and images',
  tools: 'Tools, MCP servers, plugins',
  crew: 'Crew',
  connectors: 'Email, calendar, notifications',
  engines: 'Models on your computers',
  admin: 'Settings, providers, keys',
};
const CLIENT_LABELS = {
  cli: 'teknik command (terminal)',
  code: 'Code view',
  extension: 'Browser extension',
  desktop: 'Desktop app',
  other: 'Other program',
};
export const clientLabel = (c) => CLIENT_LABELS[c] || CLIENT_LABELS.other;
export const scopesLabel = (s) => (!s ? 'Full access' : s.map((x) => SCOPE_LABELS[x] || x).join(', '));

function ago(ts) {
  const s = Math.max(0, Math.round((Date.now() - Date.parse(ts)) / 1000));
  if (s < 60) return 'just now';
  const m = Math.round(s / 60);
  return m === 1 ? '1 minute ago' : `${m} minutes ago`;
}
function left(ts) {
  const m = Math.max(0, Math.ceil((Date.parse(ts) - Date.now()) / 60000));
  return m <= 1 ? 'under a minute' : `${m} minutes`;
}

function decisionError(e) {
  if (e.status === 410) return 'This request expired. Start the sign-in again on the device.';
  if (e.status === 409) return 'This request was already approved or denied.';
  if (e.status === 404) return 'This request is gone. Start the sign-in again on the device.';
  if (e.status === 429) return 'Too many wrong codes. Wait 15 minutes and try again.';
  return e.message;
}

// Scope checkboxes for one request. Full access asked: a "Full access" box that, unticked, shows every scope.
function accessPicker(requested) {
  const all = Object.keys(SCOPE_LABELS);
  const ids = requested || all;
  const boxes = ids.map((id) => {
    const cb = el('input', { type: 'checkbox', value: id, checked: true });
    return { id, cb, row: el('label', { class: 'link-scope' }, cb, el('span', { text: SCOPE_LABELS[id] || id })) };
  });
  const list = el('div', { class: 'link-scopes' }, ...boxes.map((b) => b.row));
  let full = null;
  const node = el('div', { class: 'link-access' });
  if (!requested) {
    full = el('input', { type: 'checkbox', checked: true, 'aria-label': 'Full access' });
    list.hidden = true;
    full.addEventListener('change', () => { list.hidden = full.checked; });
    node.append(el('label', { class: 'link-scope link-full' }, full, el('span', { text: 'Full access, including settings and keys' })), list);
  } else node.append(list);
  return {
    node,
    value: () => (full && full.checked ? null : boxes.filter((b) => b.cb.checked).map((b) => b.id)),
  };
}

// The details of one waiting request, with Approve and Deny. onDecided(status, result) after a decision.
export function linkCard(link, { toast, onDecided }) {
  const nameInput = el('input', { class: 'input', value: link.name, maxlength: '80', 'aria-label': 'Key name' });
  const access = accessPicker(link.scopes);
  const msg = el('p', { class: 'link-error', hidden: true, role: 'alert' });
  const approve = el('button', { type: 'button', class: 'btn btn-primary', text: 'Approve' });
  const deny = el('button', { type: 'button', class: 'btn btn-danger', text: 'Deny' });
  const busy = (on) => { approve.disabled = on; deny.disabled = on; };
  const show = (text) => { msg.textContent = text; msg.hidden = false; };
  approve.addEventListener('click', async () => {
    const scopes = access.value();
    if (scopes && !scopes.length) { show('Tick at least one kind of access, or deny the request.'); return; }
    const name = nameInput.value.trim();
    if (!name) { show('Give the key a name.'); return; }
    busy(true); msg.hidden = true;
    try {
      const body = { name };
      if (scopes !== null || link.scopes !== null) body.scopes = scopes;
      const r = await api.post(`/api/device/${link.id}/approve`, body);
      onDecided('approved', r);
    } catch (e) { show(decisionError(e)); busy(false); }
  });
  deny.addEventListener('click', async () => {
    busy(true); msg.hidden = true;
    try { const r = await api.post(`/api/device/${link.id}/deny`); onDecided('denied', r); }
    catch (e) { show(decisionError(e)); busy(false); }
  });
  const row = (label, value) => (value ? el('div', { class: 'link-fact' }, el('dt', { text: label }), el('dd', { text: value })) : null);
  return el('div', { class: 'link-card', 'data-link-id': link.id },
    el('div', { class: 'link-code', 'aria-label': 'Code' }, link.user_code),
    el('p', { class: 'link-hint', text: 'Check that the device shows this same code.' }),
    el('dl', { class: 'link-facts' },
      row('Program', clientLabel(link.client)),
      row('Computer', link.host),
      row('Address', link.ip),
      row('Asked', `${ago(link.created_at)}, expires in ${left(link.expires_at)}`)),
    el('label', { class: 'link-label', text: 'Key name' }), nameInput,
    el('div', { class: 'link-label', text: 'Access' }), access.node,
    msg,
    el('div', { class: 'link-actions' }, approve, deny));
}

export function createLinkPage(ctx) {
  // ctx: { toast, thread, setTitle, setDrawer, onEnter(), onDone() }
  let enabled = false;
  const isOpen = () => document.body.classList.contains('link-view');
  function setEnabled(on) { enabled = !!on; if (!on) leave(); }
  function leave() { document.body.classList.remove('link-view'); }

  async function open(path = '/link', { push = true } = {}) {
    if (!enabled) return false;
    ctx.setDrawer(false);
    if (push && location.pathname + location.search !== path) history.pushState({ link: path }, '', path);
    ctx.onEnter();
    document.body.classList.add('link-view');
    ctx.setTitle('Link a device');
    const code = new URL(path, location.origin).searchParams.get('code') || '';
    render(code);
    return true;
  }

  function render(code) {
    const input = el('input', { class: 'input link-code-input', value: code, placeholder: 'ABCD-EFGH', autocomplete: 'off', autocapitalize: 'characters', spellcheck: 'false', 'aria-label': 'Code shown on the device' });
    const form = el('form', { class: 'link-find' }, input, el('button', { type: 'submit', class: 'btn', text: 'Find' }));
    const slot = el('div', { class: 'link-slot' });
    const page = el('div', { class: 'link-page' },
      el('h2', { text: 'Link a device' }),
      el('p', { class: 'lead', text: 'A program on one of your devices wants to sign in to your Teknik. Approve it only if you started the sign-in and the code matches.' }),
      form, slot);
    ctx.thread.replaceChildren(page);
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const c = input.value.trim();
      history.replaceState({ link: true }, '', c ? `/link?code=${encodeURIComponent(c)}` : '/link');
      find(c, slot);
    });
    find(code, slot);
  }

  async function find(code, slot) {
    slot.replaceChildren(el('p', { class: 'muted', text: 'Looking...' }));
    let list;
    try {
      const q = code ? `?user_code=${encodeURIComponent(code)}` : '';
      list = (await api.get(`/api/device/pending${q}`)).data;
    } catch (e) { slot.replaceChildren(el('p', { class: 'link-error', text: decisionError(e) })); return; }
    if (!list.length) {
      slot.replaceChildren(el('p', { class: 'muted', text: code
        ? 'No device is waiting with that code. Check it, or start the sign-in again on the device. Codes last 10 minutes.'
        : 'No devices are waiting. Start the sign-in on the device (for example teknik login), then enter the code it shows.' }));
      return;
    }
    const decided = (status, r) => {
      slot.replaceChildren(el('div', { class: `link-done ${status}` },
        el('h3', { text: status === 'approved' ? 'Approved' : 'Denied' }),
        el('p', { text: status === 'approved'
          ? `${r.name} is signed in with ${scopesLabel(r.scopes).toLowerCase()}. You can go back to it now. Revoke it any time in Settings > API keys.`
          : 'The device was not signed in.' }),
        el('button', { type: 'button', class: 'btn', text: 'Back to chats', onclick: () => ctx.onDone() })));
    };
    slot.replaceChildren(...list.map((l) => linkCard(l, { toast: ctx.toast, onDecided: decided })));
  }

  return { open, leave, setEnabled, isOpen };
}

// Settings > API keys: the waiting list at the top ("Link a device"). Empty: a short how-to line.
export async function pendingLinksSection({ toast, onChanged }) {
  const box = el('div', { class: 'link-waiting' });
  const load = async () => {
    let list = [];
    try { list = (await api.get('/api/device/pending')).data; } catch { list = []; }
    const rows = list.map((l) => {
      const ok = el('button', { type: 'button', class: 'btn btn-sm btn-primary', text: 'Approve' });
      const no = el('button', { type: 'button', class: 'btn btn-sm btn-danger', text: 'Deny' });
      const review = el('a', { class: 'btn btn-sm', href: `/link?code=${l.user_code}`, text: 'Review' });
      const act = async (what) => {
        ok.disabled = true; no.disabled = true;
        try {
          await api.post(`/api/device/${l.id}/${what}`, {});
          toast(what === 'approve' ? `Approved "${l.name}"` : `Denied "${l.name}"`);
          await load(); if (onChanged) onChanged();
        } catch (e) { toast(decisionError(e), 'error'); ok.disabled = false; no.disabled = false; }
      };
      ok.addEventListener('click', () => act('approve'));
      no.addEventListener('click', () => act('deny'));
      return el('div', { class: 'row', 'data-link-id': l.id },
        el('div', { class: 'row-main' }, el('b', { text: `${l.name} (${l.user_code})` }),
          el('small', { text: [clientLabel(l.client), l.host, l.ip, scopesLabel(l.scopes), ago(l.created_at)].filter(Boolean).join(', ') })),
        el('div', { class: 'row-actions' }, review, ok, no));
    });
    box.replaceChildren(el('h3', { text: 'Link a device' }),
      rows.length ? el('div', { class: 'row-list' }, ...rows)
        : el('p', { class: 'muted', text: 'Sign a program in without copying a key: run teknik login, or sign in from the Code view or the browser extension, then approve it here.' }));
  };
  await load();
  return box;
}
