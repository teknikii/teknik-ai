// Desktop app only: native OS features through window.teknikNative (docs/contracts.md section 37).
// The desktop shim works by navigation, so nothing here gets an answer back; the app pushes fresh settings with
// `teknik-native-change` and hands items over with `teknik-native-pending` (a clicked notification, a file opened
// with "Open in Teknik", a Quick ask question). In a browser, on a phone or in an older desktop app `nativeOs()`
// is null and every function here does nothing.
import { el } from './render.js';

export function nativeOs() {
  const n = typeof window !== 'undefined' ? window.teknikNative : null;
  return n && n.apiVersion >= 2 && n.os && typeof n.setOs === 'function' ? n : null;
}

const focused = () => typeof document === 'undefined' || (document.hasFocus() && !document.hidden);

/* ---------- notifications ---------- */

/** A system notification, only when the window is in the background (Rust checks the setting and focus again). */
export function notify(kind, body, target) {
  const n = nativeOs();
  if (!n || focused()) return false;
  n.notify(kind, body, target);
  return true;
}

/** Where a waiting approval lives in the app. */
export function approvalTarget(a) {
  if (!a) return 'new';
  if (a.kind === 'live' && a.live_id) return `live/${a.live_id}`;
  if (a.kind === 'crew_task') return 'crew';
  if (a.conversation_id) return `c/${a.conversation_id}`;
  return 'new';
}

export function approvalText(a) {
  const what = a.tool ? `Allow ${a.tool}` : 'Allow a step';
  const where = a.computer ? ` on ${a.computer}` : '';
  const title = a.title ? ` in "${String(a.title).slice(0, 60)}"` : '';
  return `${what}${where}${title}?`;
}

/**
 * Waiting approvals (contract section 26): the count goes on the app icon, and new ones become notifications
 * while the window is in the background. The first answer only learns what is already waiting.
 */
export function createApprovalWatch({ get, every = 15000, setTimer = setTimeout, clearTimer = clearTimeout, onList = null }) {
  const seen = new Set();
  let first = true;
  let timer = null;
  let stopped = true;
  let lastCount = -1;

  async function poll() {
    const n = nativeOs();
    if (!n && !onList) return;
    let r;
    try { r = await get('/api/approvals'); } catch { return; }
    const list = (r && Array.isArray(r.data)) ? r.data : [];
    if (onList) onList(list); // the sidebar's "Waiting for you" (RD1)
    if (!n) return;
    if (list.length !== lastCount) { lastCount = list.length; n.setBadge(list.length); }
    const fresh = list.filter((a) => a && a.id && !seen.has(a.id));
    fresh.forEach((a) => seen.add(a.id));
    for (const id of [...seen]) if (!list.some((a) => a.id === id)) seen.delete(id);
    if (first) { first = false; return; }
    for (const a of fresh.slice(0, 3)) notify(a.kind === 'live' ? 'session' : 'approval', approvalText(a), approvalTarget(a));
  }
  function loop() { if (stopped) return; poll().finally(() => { if (!stopped) timer = setTimer(loop, every); }); }
  return {
    start() { if (!stopped) return; stopped = false; loop(); },
    stop() { stopped = true; clearTimer(timer); const n = nativeOs(); if (n && lastCount > 0) n.setBadge(0); lastCount = -1; },
    // A stream already told us about this one (no second notification when the poll finds it).
    markSeen(id) { if (id) seen.add(id); },
    poll,
  };
}

/** A reply that took a while finished while the window was in the background. */
export function replyFinished(conv, startedAt, now = Date.now()) {
  if (!conv || now - startedAt < 15000) return false;
  return notify('reply', conv.title ? `"${String(conv.title).slice(0, 80)}" has an answer.` : 'Your answer is ready.', `c/${conv.id}`);
}

/* ---------- Quick ask (the main window answers for the Quick ask window) ---------- */

/** Reports one Quick ask question's progress back to the Quick ask window, at most every `gap` ms while answering. */
export function createQuickReporter(id, { gap = 700, now = () => Date.now() } = {}) {
  let last = 0;
  let conv = null;
  const n = () => nativeOs();
  return {
    id,
    started(convId) { conv = convId; const x = n(); if (x) x.quickReport(id, 'started', convId, ''); },
    progress(text, force = false) {
      const t = now();
      if (!force && t - last < gap) return false;
      last = t;
      const x = n(); if (x) x.quickReport(id, 'answering', conv, text || '');
      return true;
    },
    done(text) { const x = n(); if (x) x.quickReport(id, 'done', conv, text || ''); },
    error(message) { const x = n(); if (x) x.quickReport(id, 'error', conv, message || 'Teknik could not answer.'); },
  };
}

/* ---------- items the app hands over ---------- */

const ATTACH_ERRORS = {
  too_big: (name) => `${name} is too big to attach (pictures up to 10 MB, text files up to 512 KB).`,
  not_supported: (name) => `${name} cannot be attached: Teknik can attach pictures and text files.`,
  unreadable: (name) => `Teknik could not read ${name}.`,
};

/** A file from "Open in Teknik": a File for a picture, text for a text file, or an error sentence. */
export function readAttachment(p) {
  const name = typeof p.name === 'string' && p.name ? p.name : 'file';
  if (p.error) return { error: (ATTACH_ERRORS[p.error] || ATTACH_ERRORS.unreadable)(name) };
  if (typeof p.text === 'string') return { name, text: p.text };
  if (typeof p.data === 'string' && /^image\/(png|jpeg|gif|webp)$/.test(p.type || '')) {
    const bin = atob(p.data);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return { name, file: new File([bytes], name, { type: p.type }) };
  }
  return { error: ATTACH_ERRORS.not_supported(name) };
}

/** Text for the composer from a text file. */
export function textForComposer(name, text) {
  const fence = text.includes('```') ? '~~~~' : '```';
  return `${name}:\n${fence}\n${text.replace(/\s+$/, '')}\n${fence}\n\n`;
}

/**
 * Hands waiting items to the page's handlers ({open, attach, quick}) and acknowledges each, so the app drops it.
 * Returns how many were handled.
 */
export function drainPending(handlers) {
  const n = nativeOs();
  if (!n || typeof n.takePending !== 'function') return 0;
  let done = 0;
  for (const it of n.takePending()) {
    const h = handlers[it.kind];
    n.ack(it.seq);
    if (!h) continue;
    try { h(it.payload || {}); done++; } catch (e) { console.error(e); }
  }
  return done;
}

/* ---------- Settings > Desktop ---------- */

const isMac = () => /Mac OS X/i.test((typeof navigator !== 'undefined' && navigator.userAgent) || '');
const SUGGESTED = 'CmdOrCtrl+Shift+Space';

/** How a stored combination reads here (CmdOrCtrl as Cmd on a Mac, Ctrl elsewhere). */
export function comboLabel(c) {
  if (!c) return '';
  return c.split('+').map((p) => (p === 'CmdOrCtrl' ? (isMac() ? 'Cmd' : 'Ctrl') : p === 'Super' ? (isMac() ? 'Cmd' : 'Super') : p === 'Alt' && isMac() ? 'Option' : p)).join('+');
}

/** A key press as a combination for Rust to check (`Ctrl+Shift+K`), or null for a lone modifier. */
export function comboFromEvent(e) {
  const key = e.code || '';
  let k = null;
  if (/^Key[A-Z]$/.test(key)) k = key.slice(3);
  else if (/^Digit[0-9]$/.test(key)) k = key.slice(5);
  else if (/^F([1-9]|1[0-2])$/.test(key)) k = key;
  else if (['Space', 'Enter', 'Tab', 'Backquote', 'Comma', 'Period', 'Slash', 'Backslash', 'Semicolon', 'Quote', 'Minus', 'Equal', 'BracketLeft', 'BracketRight'].includes(key)) k = key;
  else if (/^Arrow(Up|Down|Left|Right)$/.test(key)) k = key.slice(5);
  if (!k) return null;
  const mods = [];
  if (e.ctrlKey) mods.push('Ctrl');
  if (e.altKey) mods.push('Alt');
  if (e.metaKey) mods.push('Super');
  if (e.shiftKey) mods.push('Shift');
  return [...mods, k].join('+');
}

function switchRow(title, hint, checked, onChange) {
  const input = el('input', { type: 'checkbox', 'aria-label': title });
  input.checked = !!checked;
  input.addEventListener('change', () => onChange(input.checked, input));
  return el('div', { class: 'row' },
    el('div', { class: 'row-main' }, el('b', { text: title }), el('small', { text: hint })),
    el('label', { class: 'switch' }, input, el('span')));
}

/** Desktop settings (notifications, badge, Quick ask shortcut, Open in Teknik), shown in the Settings groups that
 * hold them (RD2: Notifications, Shortcuts, General). parts picks which; rebuilds itself when the app pushes new settings. */
export function desktopPanel({ toast, parts = ['notifications', 'badge', 'quickAsk', 'openWith'], title = null }) {
  const n = nativeOs();
  const root = el('div', { class: 'panel' });
  if (!n) { root.append(el('h3', { text: title || 'Desktop' }), el('p', { class: 'lead', text: 'These settings are in the Teknik desktop app.' })); return root; }
  const want = new Set(parts);

  function render() {
    const os = n.os;
    const can = os.can || {};
    const rows = [];
    if (want.has('notifications')) rows.push(switchRow('Notifications',
      'Tell me when an approval is waiting, a long answer is ready, a session needs an answer or a download finishes, while Teknik is in the background. Click one to go there.',
      os.notifications, (on) => { n.setOs('notifications', on); if (on) toast('Notifications are on'); }));
    if (want.has('badge')) rows.push(switchRow('Waiting approvals on the app icon',
      can.jumpList ? 'A small number on the taskbar button.' : 'A number on the app icon in the dock or launcher, where your desktop shows one.',
      os.badge, (on) => n.setOs('badge', on)));

    // Quick ask shortcut: record a combination, Rust checks it and asks before taking it.
    if (want.has('quickAsk')) quickAskRow(rows);
    if (want.has('openWith')) openWithRow(rows);
    // replaceChildren writes a null child as the text "null" (Settings > General showed it under Startup).
    root.replaceChildren(...[title ? el('h3', { text: title }) : null, el('div', { class: 'row-list' }, ...rows)].filter(Boolean));
  }
  function quickAskRow(rows) {
    const os = n.os;
    const shown = el('input', { class: 'input', readonly: true, value: comboLabel(os.quickAsk) || 'Off', 'aria-label': 'Quick ask shortcut' });
    let recording = false;
    const rec = el('button', { type: 'button', class: 'btn', text: os.quickAsk ? 'Change' : 'Set shortcut' });
    const useSuggested = el('button', { type: 'button', class: 'btn', text: `Use ${comboLabel(SUGGESTED)}`, hidden: !!os.quickAsk });
    const off = el('button', { type: 'button', class: 'btn', text: 'Turn off', hidden: !os.quickAsk });
    const onKey = (e) => {
      if (!recording) return;
      e.preventDefault(); e.stopPropagation();
      if (e.key === 'Escape') { stop(); return; }
      const c = comboFromEvent(e);
      if (!c) return; // a modifier on its own: keep waiting
      stop();
      n.setOs('quickAsk', c);
    };
    function stop() { recording = false; rec.textContent = os.quickAsk ? 'Change' : 'Set shortcut'; shown.value = comboLabel(os.quickAsk) || 'Off'; document.removeEventListener('keydown', onKey, true); }
    rec.addEventListener('click', () => {
      if (recording) { stop(); return; }
      recording = true; rec.textContent = 'Cancel'; shown.value = 'Press the keys';
      document.addEventListener('keydown', onKey, true);
    });
    useSuggested.addEventListener('click', () => n.setOs('quickAsk', SUGGESTED));
    off.addEventListener('click', () => n.setOs('quickAsk', ''));
    rows.push(el('div', { class: 'field' },
      el('span', { text: 'Quick ask shortcut' }),
      el('div', { class: 'row' }, shown, rec, useSuggested, off),
      os.quickAskError ? el('div', { class: 'notice', text: os.quickAskError }) : null,
      el('span', { class: 'hint', text: 'Opens a small Quick ask window from anywhere, answered by the same AI as this window. Esc closes it. Off until you set one; Teknik asks before taking the keys.' })));
  }
  function openWithRow(rows) {
    const os = n.os; const can = os.can || {};
    if (can.openWith) {
      rows.push(switchRow('Open in Teknik',
        'Adds "Open in Teknik" to your file manager for folders (they open in the Code view) and files (attached to a new chat). Only for you; turning this off removes it.',
        os.openWith, (on, input) => { n.setOs('openWith', on); if (on) input.checked = os.openWith; }));
    } else {
      rows.push(el('p', { class: 'hint', text: 'Open in Teknik from the Finder is not available yet. You can open a folder with: teknik code --desktop <folder>' }));
    }
  }
  render();
  const onChange = () => { if (root.isConnected) render(); else window.removeEventListener('teknik-native-change', onChange); };
  window.addEventListener('teknik-native-change', onChange);
  return root;
}
