// Connections: email + calendar accounts the Crew and the agent can use, what to watch, and phone notifications.
// Core mode only. Exports the Settings "Connections" panel.
import { request } from './backend-core.js';
import { el } from './render.js';

const post = (p, b) => request('POST', p, b ?? {});

let styled = false;
function style() {
  if (styled) return; styled = true;
  document.head.append(el('style', { text: `
.cn-card { border: 1px solid var(--border); border-radius: 16px; padding: 16px; margin: 0 0 14px; background: var(--panel); }
.cn-card h4 { margin: 0 0 4px; font-size: 15px; }
.cn-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.cn-pill { font-size: 12px; font-weight: 600; padding: 3px 10px; border-radius: 999px; background: var(--panel-2); color: var(--muted); white-space: nowrap; }
.cn-pill.ok { background: var(--accent-soft); color: var(--accent); }
.cn-pill.bad { background: rgba(240,122,107,.15); color: var(--danger, #f07a6b); }
.cn-actions { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 12px; }
.cn-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; margin-top: 10px; }
.cn-grid label, .cn-field { display: flex; flex-direction: column; gap: 4px; font-size: 13px; color: var(--muted); min-width: 0; }
.cn-grid .wide { grid-column: 1 / -1; }
.cn-steps { margin: 8px 0 0; padding-left: 20px; font-size: 14px; }
.cn-steps li { margin: 4px 0; overflow-wrap: anywhere; }
.cn-err { color: var(--danger, #f07a6b); font-size: 13px; margin: 8px 0 0; overflow-wrap: anywhere; }
.cn-check { display: flex; align-items: center; gap: 8px; font-size: 14px; color: var(--text); }
.cn-sub { font-size: 13px; color: var(--muted); overflow-wrap: anywhere; }
textarea.input { min-height: 64px; resize: vertical; }
@media (max-width: 560px) { .cn-grid { grid-template-columns: 1fr; } }
` }));
}

const fmt = (s) => { if (!s) return 'never'; const d = new Date(s); return Number.isNaN(d.getTime()) ? s : d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }); };
const errLine = () => el('p', { class: 'cn-err', hidden: true });
const showErr = (node, e) => { node.textContent = e.message || String(e); node.hidden = false; };
const field = (label, input, wide) => el('label', { class: wide ? 'wide' : '' }, el('span', { text: label }), input);
const input = (attrs) => el('input', { class: 'input', ...attrs });

// Hosts for common providers (all of them want an app password, not your normal password).
const PRESETS = {
  '': null,
  fastmail: { label: 'Fastmail', imap_host: 'imap.fastmail.com', smtp_host: 'smtp.fastmail.com', caldav_url: 'https://caldav.fastmail.com/' },
  icloud: { label: 'iCloud', imap_host: 'imap.mail.me.com', smtp_host: 'smtp.mail.me.com', smtp_port: 587, caldav_url: 'https://caldav.icloud.com/' },
  yahoo: { label: 'Yahoo', imap_host: 'imap.mail.yahoo.com', smtp_host: 'smtp.mail.yahoo.com', caldav_url: 'https://caldav.calendar.yahoo.com/' },
  gmail: { label: 'Gmail (app password)', imap_host: 'imap.gmail.com', smtp_host: 'smtp.gmail.com', caldav_url: '' },
  zoho: { label: 'Zoho', imap_host: 'imap.zoho.com', smtp_host: 'smtp.zoho.com', caldav_url: '' },
};

// ---------- notifications on this device ----------
const b64uToBytes = (s) => { const b = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)); return Uint8Array.from(b, (c) => c.charCodeAt(0)); };
const isIOS = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const standalone = () => window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;

async function pushCard(toast) {
  const card = el('div', { class: 'cn-card' });
  const supported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  let reg = supported ? await navigator.serviceWorker.getRegistration('/').catch(() => null) : null;
  // First visit: the service worker may still be registering; wait a moment for it.
  if (supported && !reg) reg = await Promise.race([navigator.serviceWorker.ready, new Promise((r) => setTimeout(() => r(null), 3000))]).catch(() => null);
  const sub = reg ? await reg.pushManager.getSubscription().catch(() => null) : null;
  const on = !!sub && Notification.permission === 'granted';
  const err = errLine();
  card.append(el('div', { class: 'cn-head' },
    el('div', {}, el('h4', { text: 'Notifications on this device' }), el('small', { class: 'muted', text: on ? 'On. Your Crew and watchers can reach you here.' : 'Get a notification for important mail, events about to start and Crew updates.' })),
    el('span', { class: on ? 'cn-pill ok' : 'cn-pill', text: on ? 'On' : 'Off' })));
  if (!supported || !reg) {
    card.append(el('p', { class: 'cn-sub', text: isIOS() && !standalone()
      ? 'On iPhone and iPad, notifications work once Teknik is on your Home Screen: tap Share, then Add to Home Screen, then open Teknik from there.'
      : 'This browser cannot receive notifications from Teknik.' }));
    return card;
  }
  const actions = el('div', { class: 'cn-actions' });
  if (!on) {
    const b = el('button', { type: 'button', class: 'btn btn-primary', text: 'Turn on notifications' });
    b.addEventListener('click', async () => {
      err.hidden = true; b.disabled = true;
      try {
        const perm = await Notification.requestPermission();
        if (perm !== 'granted') throw new Error('Notifications are blocked for this site. Allow them in the browser settings, then try again.');
        const { public_key: key } = await request('GET', '/api/push/key');
        const s = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64uToBytes(key) });
        await post('/api/push/subscribe', s.toJSON());
        toast('Notifications are on');
        card.replaceWith(await pushCard(toast));
      } catch (e) { showErr(err, e); b.disabled = false; }
    });
    actions.append(b);
  } else {
    const t = el('button', { type: 'button', class: 'btn', text: 'Send a test' });
    t.addEventListener('click', async () => { err.hidden = true; try { const r = await post('/api/push/test'); toast(`Sent to ${r.sent} of ${r.devices} devices`); } catch (e) { showErr(err, e); } });
    const off = el('button', { type: 'button', class: 'btn', text: 'Turn off here' });
    off.addEventListener('click', async () => {
      try { await post('/api/push/unsubscribe', { endpoint: sub.endpoint }); await sub.unsubscribe(); toast('Notifications are off on this device'); card.replaceWith(await pushCard(toast)); } catch (e) { showErr(err, e); }
    });
    actions.append(t, off);
  }
  card.append(actions, err);
  return card;
}

// ---------- one connected account ----------
function accountCard(a, reload, toast) {
  const w = a.watch;
  const card = el('div', { class: 'cn-card' });
  const pill = a.status === 'ok' ? el('span', { class: 'cn-pill ok', text: w.enabled ? 'Watching' : 'Connected' })
    : el('span', { class: 'cn-pill bad', text: a.status === 'reconnect' ? 'Reconnect needed' : 'Error' });
  const kind = { imap: 'Email (IMAP)', google: 'Google', microsoft: 'Microsoft 365' }[a.provider] || a.provider;
  card.append(el('div', { class: 'cn-head' },
    el('div', { style: 'min-width:0' }, el('h4', { text: a.label }),
      el('small', { class: 'cn-sub', text: `${kind}. ${a.capabilities.includes('mail') ? 'Mail' : ''}${a.capabilities.length === 2 ? ' and ' : ''}${a.capabilities.includes('calendar') ? 'calendar' : ''}. Last checked ${fmt(a.last_checked_at)}.` })),
    pill));
  if (a.last_error) card.append(el('p', { class: 'cn-err', text: a.last_error }));

  const err = errLine();
  const watchOn = el('input', { type: 'checkbox', checked: !!w.enabled });
  const notify = el('select', { class: 'input' },
    el('option', { value: 'important', text: 'Only important mail', selected: w.notify === 'important' }),
    el('option', { value: 'all', text: 'Every new mail', selected: w.notify === 'all' }),
    el('option', { value: 'none', text: 'Nothing (tools only)', selected: w.notify === 'none' }));
  const vip = el('textarea', { class: 'input', placeholder: 'boss@work.com, @family.org', text: (w.vip || []).join(', ') });
  const keywords = el('textarea', { class: 'input', placeholder: 'invoice, urgent, interview', text: (w.keywords || []).join(', ') });
  const interval = input({ type: 'number', min: 1, max: 240, value: w.interval_min });
  const ahead = input({ type: 'number', min: 0, max: 1440, value: w.events_ahead_min });
  const settings = el('div', { hidden: true },
    el('div', { class: 'cn-grid' },
      field('What counts', notify, true),
      field('VIP senders (always important)', vip, true),
      field('Keywords that make mail important', keywords, true),
      field('Check every (minutes)', interval),
      field('Warn before events (minutes, 0 = off)', ahead)),
    el('p', { class: 'cn-sub', text: 'Newsletters and mailing lists never count as important unless the sender is a VIP. With no VIPs or keywords, every new mail counts.' }));
  const save = async (patch, msg) => {
    err.hidden = true;
    try { await request('PATCH', `/api/connectors/${a.id}`, patch); toast(msg || 'Saved'); await reload(); } catch (e) { showErr(err, e); }
  };
  watchOn.addEventListener('change', () => save({ watch: { enabled: watchOn.checked } }, watchOn.checked ? 'Watching this account' : 'Stopped watching'));

  const more = el('button', { type: 'button', class: 'btn', text: 'Watch settings' });
  more.addEventListener('click', () => { settings.hidden = !settings.hidden; saveBtn.hidden = settings.hidden; });
  const saveBtn = el('button', { type: 'button', class: 'btn btn-primary', text: 'Save', hidden: true });
  saveBtn.addEventListener('click', () => save({ watch: { notify: notify.value, vip: vip.value, keywords: keywords.value, interval_min: Number(interval.value), events_ahead_min: Number(ahead.value) } }));
  const check = el('button', { type: 'button', class: 'btn', text: 'Check now' });
  check.addEventListener('click', async () => {
    err.hidden = true; check.disabled = true;
    try {
      const r = await post(`/api/connectors/${a.id}/check`);
      toast(r.baseline ? 'Connected. New mail from now on will be watched.' : `Checked: ${r.mail_new || 0} new mail, ${(r.mail_fired || 0) + (r.events_fired || 0)} alerts`);
      await reload();
    } catch (e) { showErr(err, e); check.disabled = false; }
  });
  const rm = el('button', { type: 'button', class: 'btn btn-danger', text: 'Remove' });
  rm.addEventListener('click', async () => {
    if (!confirm(`Disconnect ${a.email}? Teknik forgets its password or sign-in.`)) return;
    try { await request('DELETE', `/api/connectors/${a.id}`); toast('Disconnected'); await reload(); } catch (e) { showErr(err, e); }
  });
  card.append(el('label', { class: 'cn-check', style: 'margin-top:12px' }, watchOn, el('span', { text: 'Watch for new mail and upcoming events' })),
    settings, el('div', { class: 'cn-actions' }, more, saveBtn, check, rm), err);
  return card;
}

// ---------- adding accounts ----------
function oauthCard(provider, info, toast) {
  const name = provider === 'google' ? 'Google (Gmail + Calendar)' : 'Microsoft 365 (Outlook mail + calendar)';
  const card = el('div', { class: 'cn-card' });
  const err = errLine();
  card.append(el('div', { class: 'cn-head' }, el('div', {}, el('h4', { text: name }),
    el('small', { class: 'muted', text: info.configured ? 'Sign in to connect. Teknik reads mail, writes drafts and manages events; sending always asks you first.' : 'Not set up on this server yet.' }))));
  if (info.configured) {
    const b = el('button', { type: 'button', class: 'btn btn-primary', text: `Connect ${provider === 'google' ? 'Google' : 'Microsoft'}` });
    b.addEventListener('click', async () => { err.hidden = true; try { const r = await post(`/api/connectors/oauth/${provider}/start`); window.location.href = r.url; } catch (e) { showErr(err, e); } });
    card.append(el('div', { class: 'cn-actions' }, b), err);
  } else {
    card.append(el('p', { class: 'cn-sub', text: 'The server owner creates a free OAuth app once (about 5 minutes):' }),
      el('ol', { class: 'cn-steps' }, ...info.setup.map((s) => el('li', { text: s }))));
  }
  return card;
}

function imapCard(reload, toast) {
  const card = el('div', { class: 'cn-card' });
  const err = errLine();
  const f = {
    preset: el('select', { class: 'input' }, ...Object.entries(PRESETS).map(([k, v]) => el('option', { value: k, text: v ? v.label : 'Other provider' }))),
    email: input({ type: 'email', autocomplete: 'off', placeholder: 'you@example.com', required: true }),
    password: input({ type: 'password', autocomplete: 'new-password', placeholder: 'App password', required: true }),
    imap_host: input({ placeholder: 'imap.example.com' }), imap_port: input({ type: 'number', placeholder: '993' }),
    smtp_host: input({ placeholder: 'smtp.example.com' }), smtp_port: input({ type: 'number', placeholder: '465' }),
    caldav_url: input({ type: 'url', placeholder: 'https://caldav.example.com/ (optional)' }),
  };
  f.preset.addEventListener('change', () => {
    const p = PRESETS[f.preset.value]; if (!p) return;
    f.imap_host.value = p.imap_host || ''; f.smtp_host.value = p.smtp_host || ''; f.caldav_url.value = p.caldav_url || '';
    f.smtp_port.value = p.smtp_port || ''; f.imap_port.value = '';
  });
  const form = el('form', {},
    el('div', { class: 'cn-grid' },
      field('Provider', f.preset, true), field('Email address', f.email), field('App password', f.password),
      field('IMAP server', f.imap_host), field('IMAP port', f.imap_port), field('SMTP server (for sending)', f.smtp_host), field('SMTP port', f.smtp_port),
      field('Calendar (CalDAV) address', f.caldav_url, true)),
    el('div', { class: 'cn-actions' }, el('button', { type: 'submit', class: 'btn btn-primary', text: 'Connect' })), err);
  form.addEventListener('submit', async (e) => {
    e.preventDefault(); err.hidden = true;
    const btn = form.querySelector('button[type=submit]'); btn.disabled = true; btn.textContent = 'Connecting';
    const body = { email: f.email.value.trim(), password: f.password.value, imap_host: f.imap_host.value.trim() || undefined, smtp_host: f.smtp_host.value.trim() || undefined, caldav_url: f.caldav_url.value.trim() || undefined };
    if (f.imap_port.value) body.imap_port = Number(f.imap_port.value);
    if (f.smtp_port.value) { body.smtp_port = Number(f.smtp_port.value); body.smtp_secure = Number(f.smtp_port.value) === 465; }
    try { await post('/api/connectors/imap', body); toast('Connected'); await reload(); } catch (e2) { showErr(err, e2); btn.disabled = false; btn.textContent = 'Connect'; }
  });
  card.append(el('div', { class: 'cn-head' }, el('div', {}, el('h4', { text: 'Any email + calendar (IMAP, CalDAV)' }),
    el('small', { class: 'muted', text: 'Works with Fastmail, iCloud, Yahoo, Zoho, your own server and most others. Use an app password from your provider, not your normal password.' }))), form);
  return card;
}

export async function connectionsPanel(settings) {
  style();
  const toast = settings.toast;
  const wrap = el('div', { class: 'panel' });
  const reload = async () => wrap.replaceChildren(...(await build()));
  async function build() {
    const r = await request('GET', '/api/connectors');
    const parts = [el('h3', { text: 'Connections' }),
      el('p', { class: 'lead', text: 'Connect your email and calendar so Teknik can read, search and draft for you, and watch for what matters. Anything that sends, accepts or changes something asks you first.' })];
    parts.push(await pushCard(toast));
    if (r.data.length) parts.push(el('h4', { text: 'Connected', style: 'margin:18px 0 8px' }), ...r.data.map((a) => accountCard(a, reload, toast)));
    parts.push(el('h4', { text: 'Add a connection', style: 'margin:18px 0 8px' }), oauthCard('google', r.providers.google, toast), oauthCard('microsoft', r.providers.microsoft, toast), imapCard(reload, toast));
    if (!r.crew) parts.push(el('p', { class: 'cn-sub', text: 'Alerts go to an "Inbox" chat and to your notifications. With a Crew, a crew member picks them up instead.' }));
    return parts;
  }
  try { await reload(); } catch (e) { wrap.replaceChildren(el('div', { class: 'notice', text: e.message })); }
  return wrap;
}
