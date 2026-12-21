// Phone link screens (contracts section 46, docs/plans/phone-link.md).
//  - The computer: "Use Teknik on your phone", a sheet with a QR code, the phones waiting for Allow, the linked
//    phones and where the phone goes when it is away from home (a relay, chosen here, none preselected).
//  - The phone: "Link to your computer" in the first-run sheet: scan the code, or sign in instead. Typing an address
//    is only under Advanced.
import { el } from './render.js';
import { PUBLIC_CLOUD_SERVERS } from './cloud-servers.js';
import * as LT from './link-transport.js';

const PL = LT.PL;
const DOWNLOAD_URL = 'https://github.com/teknikii/teknik-ai/releases/latest';
const ago = (t) => {
  if (!t) return 'Not yet';
  const s = Math.max(0, (Date.now() - new Date(t).getTime()) / 1000);
  return s < 90 ? 'Just now' : s < 5400 ? `${Math.round(s / 60)} minutes ago` : s < 129600 ? `${Math.round(s / 3600)} hours ago` : new Date(t).toLocaleDateString();
};
// replaceChildren() turns null into the text "null"; leave the gaps out.
const fill = (node, ...kids) => node.replaceChildren(...kids.flat().filter((k) => k != null && k !== false));
const hostOf = (u) => { try { return new URL(u).host; } catch { return u; } };

let qrLoading = null;
function loadQr() {
  if (window.qrcode) return Promise.resolve(window.qrcode);
  qrLoading = qrLoading || new Promise((resolve, reject) => {
    const s = document.createElement('script'); s.src = new URL('../vendor/qrcode.js', import.meta.url).href;
    s.onload = () => resolve(window.qrcode); s.onerror = () => reject(new Error('The QR code could not be drawn.'));
    document.head.append(s);
  });
  return qrLoading;
}

/** The two ways the computer side talks: Core's API (signed in), or This computer's control API (desktop app). */
export function coreLinkApi(api) {
  return {
    status: () => api.get('/api/phone-link'),
    offer: () => api.post('/api/phone-link/offers', {}),
    offerStatus: (id) => api.get(`/api/phone-link/offers/${encodeURIComponent(id)}`),
    setRelay: (url) => api.put('/api/phone-link/relay', { url }),
    allow: (id) => api.post(`/api/phone-link/asks/${encodeURIComponent(id)}/allow`, {}),
    deny: (id) => api.post(`/api/phone-link/asks/${encodeURIComponent(id)}/deny`, {}),
    unlink: (id) => api.del(`/api/phone-link/devices/${encodeURIComponent(id)}`),
  };
}
export function controlLinkApi(call) { // call(method, path, body) against the runtime's control API
  return {
    status: () => call('GET', '/phone-link'),
    offer: () => call('POST', '/phone-link/offers', {}),
    offerStatus: (id) => call('GET', `/phone-link/offers/${encodeURIComponent(id)}`),
    setRelay: (url) => call('PUT', '/phone-link/relay', { url }),
    allow: (id) => call('POST', `/phone-link/asks/${encodeURIComponent(id)}/allow`, {}),
    deny: (id) => call('POST', `/phone-link/asks/${encodeURIComponent(id)}/deny`, {}),
    unlink: (id) => call('DELETE', `/phone-link/devices/${encodeURIComponent(id)}`),
  };
}

/* ======================= the computer ======================= */

/**
 * The "Use Teknik on your phone" panel. Returns {node, stop}. The caller puts node in a sheet or a page and calls
 * stop() when it goes away (it polls while shown).
 */
export function computerPanel(link, { toast = () => {} } = {}) {
  let st = null; let offer = null; let ostatus = null; let err = null; let relayPick = undefined; let other = ''; let busy = false; let qrImg = null;
  let timer = null; let stopped = false;
  const root = el('div', { class: 'pl-computer', id: 'phone-link-computer' });

  async function newCode() {
    try { offer = await link.offer(); ostatus = { status: 'waiting' }; qrImg = null; err = null; await drawQr(); } catch (e) { err = e.message; }
    render();
  }
  async function drawQr() {
    try {
      const qrcode = await loadQr();
      const q = qrcode(0, 'M'); q.addData(offer.qr); q.make();
      qrImg = el('img', { class: 'pl-qr', src: q.createDataURL(5, 0), alt: `Code to link a phone to ${st ? st.name : 'this computer'}`, width: 240, height: 240 });
    } catch (e) { qrImg = el('p', { class: 'pl-bad', text: e.message }); }
  }
  async function refresh() {
    try {
      st = await link.status();
      if (offer && ostatus && ostatus.status === 'waiting') {
        ostatus = await link.offerStatus(offer.id).catch(() => ostatus);
        if (ostatus.status === 'linked') toast(`Linked ${ostatus.device ? ostatus.device.name : 'your phone'}`);
      }
      err = null;
    } catch (e) { err = e.message; }
    render();
  }
  async function tick() { if (stopped) return; await refresh(); if (!stopped) timer = setTimeout(tick, 2000); }

  async function pickRelay(url) {
    busy = true; render();
    try { await link.setRelay(st && url && url === st.default_relay ? 'default' : url); relayPick = undefined; toast(url ? `Away from home it goes through ${hostOf(url)}` : 'Only on the same network'); await refresh(); await newCode(); }
    catch (e) { toast(e.message, 'error'); }
    busy = false; render();
  }

  function codeTile() {
    const s = ostatus ? ostatus.status : 'waiting';
    const done = s === 'linked'; const old = s === 'expired';
    const tile = el('div', { class: `pl-tile${done ? ' done' : ''}${old ? ' old' : ''}`, 'data-state': s, 'data-link': offer ? offer.link : '' },
      done ? el('div', { class: 'pl-done', role: 'img', 'aria-label': 'Linked', html: '<svg viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>' }) : (qrImg || el('div', { class: 'pl-qr pl-qr-wait' })));
    const line = done ? `${ostatus.device ? ostatus.device.name : 'Your phone'} is linked. You can close this.`
      : old ? 'This code has expired.' : 'Waiting for your phone';
    return el('div', { class: 'pl-code' }, tile,
      el('p', { class: `pl-status${done ? ' ok' : ''}`, role: 'status', 'aria-live': 'polite', id: 'pl-status' }, done || old ? null : el('span', { class: 'pl-dot', 'aria-hidden': 'true' }), line),
      el('p', { class: 'pl-small', text: done ? 'Link another phone with a new code.' : 'The code works once, for 10 minutes.' }),
      el('div', { class: 'pl-row pl-center' },
        el('button', { type: 'button', class: 'btn btn-sm', id: 'pl-new', text: done ? 'Link another phone' : 'New code', onclick: newCode }),
        done || old ? null : el('button', { type: 'button', class: 'btn btn-sm btn-ghost', id: 'pl-copy', text: 'Copy link', title: 'To send to your phone another way, for example in a message to yourself',
          onclick: async (e) => { try { await navigator.clipboard.writeText(offer.link); e.target.textContent = 'Copied'; } catch { prompt('Copy this link', offer.link); } } })));
  }

  function steps() {
    return el('ol', { class: 'pl-steps' },
      el('li', {}, 'Get Teknik on your phone. ', el('a', { href: DOWNLOAD_URL, target: '_blank', rel: 'noopener', text: 'Download' })),
      el('li', { text: 'Open it and tap Link to your computer.' }),
      el('li', { text: 'Point the phone at this code.' }));
  }

  function relayPicker() {
    const cur = st && st.relay ? st.relay.url : null;
    const opts = [];
    const def = st && st.default_relay;
    const known = (u) => PUBLIC_CLOUD_SERVERS.find((x) => x.url === u);
    // The default relay first (owner, 2026-12-21: preselected so linking from mobile data needs no choice).
    if (def) opts.push({ url: def, label: known(def) ? known(def).label : hostOf(def), sub: 'Used unless you pick another. Free, and it cannot read your messages.' });
    if (st && st.cloud && st.cloud !== def && !known(st.cloud)) opts.push({ url: st.cloud, label: `${hostOf(st.cloud)}, the Teknik Cloud you back up to`, sub: 'Your own pick.' });
    for (const x of PUBLIC_CLOUD_SERVERS) if (x.url !== def) opts.push({ url: x.url, label: x.label, sub: 'Free. You can run your own instead.' });
    const sel = relayPick !== undefined ? relayPick : cur;
    const isOther = sel !== null && sel !== undefined && !opts.some((o) => o.url === sel);
    const row = (id, value, title, sub) => el('label', { class: 'pl-opt' },
      el('input', { type: 'radio', name: 'pl-relay', id, checked: id === 'pl-relay-other' ? isOther || sel === '' : value === sel, disabled: busy,
        onchange: () => { relayPick = value; if (value !== '') pickRelay(value); else render(); } }),
      el('span', {}, el('b', { text: title }), sub ? el('small', { text: sub }) : null));
    const otherBox = el('input', { class: 'input', type: 'url', id: 'pl-relay-url', placeholder: 'https://relay.example.com', 'aria-label': 'Relay address', value: isOther ? sel : other, oninput: (e) => { other = e.target.value; } });
    return el('section', { class: 'pl-away', 'aria-labelledby': 'pl-away-h' },
      el('h3', { id: 'pl-away-h', text: 'Away from home' }),
      el('p', { class: 'pl-lead', text: 'On the same Wi-Fi the phone talks to this computer directly. To reach it from anywhere else, it goes through a relay. The relay passes on locked messages it cannot read.' }),
      el('div', { class: 'pl-opts', role: 'radiogroup', 'aria-label': 'Relay' },
        ...opts.map((o, i) => row(`pl-relay-${i}`, o.url, o.label, o.sub)),
        row('pl-relay-other', '', 'Another relay', 'Any Teknik Cloud server, your own included.'),
        row('pl-relay-none', null, 'Only on the same Wi-Fi', 'Nothing leaves your network.')),
      sel === '' || isOther ? el('div', { class: 'pl-row' }, otherBox, el('button', { type: 'button', class: 'btn btn-sm', text: 'Use it', disabled: busy, onclick: () => { if (other.trim()) pickRelay(other.trim()); } })) : null,
      st && st.relay ? el('p', { class: `pl-small${st.relay.connected || !st.relay.error ? '' : ' pl-bad'}`, id: 'pl-relay-state', text: st.relay.connected ? `Connected to ${hostOf(st.relay.url)}` : st.relay.error ? `Cannot reach ${hostOf(st.relay.url)} right now (${st.relay.error}). Trying again.` : `Connecting to ${hostOf(st.relay.url)}` }) : null);
  }

  function asks() {
    const list = (st && st.asks) || [];
    if (!list.length) return null;
    return el('section', { class: 'pl-asks', 'aria-labelledby': 'pl-asks-h' }, el('h3', { id: 'pl-asks-h', text: 'A phone wants to link' }),
      ...list.map((a) => el('div', { class: 'pl-ask', 'data-ask': a.id },
        el('div', { class: 'pl-ask-t' }, el('b', { text: a.name }), el('small', { text: 'Allow it only if the phone shows the same number.' })),
        el('span', { class: 'pl-num', 'aria-label': `Number ${a.code.split('').join(' ')}`, text: `${a.code.slice(0, 3)} ${a.code.slice(3)}` }),
        el('div', { class: 'pl-row' },
          el('button', { type: 'button', class: 'btn btn-sm', text: 'Deny', onclick: async () => { try { await link.deny(a.id); await refresh(); } catch (e) { toast(e.message, 'error'); } } }),
          el('button', { type: 'button', class: 'btn btn-primary btn-sm', text: 'Allow', onclick: async () => { try { await link.allow(a.id); toast(`Linked ${a.name}`); await refresh(); } catch (e) { toast(e.message, 'error'); } } })))));
  }

  function phones() {
    const list = (st && st.devices) || [];
    return el('section', { class: 'pl-phones', 'aria-labelledby': 'pl-phones-h' }, el('h3', { id: 'pl-phones-h', text: 'Linked phones' }),
      list.length ? el('ul', { class: 'pl-list' }, ...list.map((d) => el('li', { 'data-device': d.id },
        el('span', { class: `pl-on${d.online ? ' on' : ''}`, title: d.online ? 'Connected now' : 'Not connected', 'aria-hidden': 'true' }),
        el('div', { class: 'pl-li-t' }, el('b', { text: d.name }), el('small', { text: d.online ? `Connected now${d.last_via === 'relay' ? ', through the relay' : ', on this network'}` : `Last seen: ${ago(d.last_seen_at)}` })),
        el('button', { type: 'button', class: 'btn btn-sm', text: 'Unlink', onclick: async () => {
          if (!confirm(`Unlink ${d.name}? It stops working at once.`)) return;
          try { await link.unlink(d.id); toast(`Unlinked ${d.name}`); await refresh(); } catch (e) { toast(e.message, 'error'); }
        } }))))
        : el('p', { class: 'pl-small', text: 'None yet.' }));
  }

  function render() {
    if (stopped) return;
    if (!st && !err) { root.replaceChildren(el('p', { class: 'pl-small', text: 'Loading' })); return; }
    fill(root,
      err ? el('p', { class: 'pl-bad', role: 'alert', text: err }) : null,
      asks(),
      el('div', { class: 'pl-main' }, offer ? codeTile() : el('div', { class: 'pl-code' }, el('div', { class: 'pl-tile' }, el('div', { class: 'pl-qr pl-qr-wait' }))),
        el('div', { class: 'pl-side' }, steps(), relayPicker())),
      phones());
  }
  render();
  refresh().then(() => newCode()).then(() => { timer = setTimeout(tick, 2000); });
  return { node: root, stop: () => { stopped = true; clearTimeout(timer); } };
}

/* ======================= the phone ======================= */

/** The phone's name for the computer's list: the model if the browser says, else the OS. */
export function phoneName() {
  const n = window.teknikNative; const ua = navigator.userAgent || '';
  const m = ua.match(/Android [\d.]+; ([^;)]+?)(?: Build|\))/);
  if (m && m[1] && !/^K$/.test(m[1])) return m[1].trim().slice(0, 40);
  if (/iPhone/.test(ua)) return 'iPhone';
  if (/iPad/.test(ua)) return 'iPad';
  return n && n.platform === 'android' ? 'Android phone' : 'Phone';
}
const platform = () => (window.teknikNative && window.teknikNative.platform) || (/Android/.test(navigator.userAgent) ? 'android' : /iPhone|iPad/.test(navigator.userAgent) ? 'ios' : 'web');

/** Link with a scanned or pasted link; resolves the record (also saved) and the open connection. */
export async function linkFromText(text, { say = () => {} } = {}) {
  const offer = PL.parseLink(text);
  if (!offer) throw new Error('That is not a link from Teknik. Show the code on your computer again.');
  say(`Looking for ${offer.name}...`);
  const { record, conn } = await PL.linkWithOffer(offer, { name: phoneName(), platform: platform(),
    onTry: (r) => say(r.kind === 'relay' ? `Not on this Wi-Fi. Trying through ${hostOf(r.url)}...` : `Looking for ${offer.name} on this Wi-Fi...`) });
  LT.saveRecord(record);
  return { record, conn };
}

/** The camera, reading QR codes. onText(text) gets the first code that is a Teknik link. Returns {close}. */
export function openScanner({ onText, onFail }) {
  let stream = null; let closed = false; let raf = null;
  const video = el('video', { class: 'pl-video', playsinline: '', muted: '', autoplay: '' });
  const msg = el('p', { class: 'pl-scan-msg', role: 'status', text: 'Point the camera at the code on your computer.' });
  const close = () => { closed = true; if (raf) clearTimeout(raf); if (stream) stream.getTracks().forEach((t) => t.stop()); back.remove(); document.removeEventListener('keydown', onKey, true); };
  const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } };
  const back = el('div', { class: 'pl-scan', id: 'pl-scanner', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Scan the code' },
    el('div', { class: 'pl-scan-view' }, video, el('div', { class: 'pl-frame', 'aria-hidden': 'true' })), msg,
    el('button', { type: 'button', class: 'btn', id: 'pl-scan-cancel', text: 'Cancel', onclick: close }));
  document.body.append(back); document.addEventListener('keydown', onKey, true);
  const fail = (text) => { close(); onFail(text); };
  (async () => {
    if (!('BarcodeDetector' in window)) { fail('This phone cannot read codes inside Teknik. Open your camera app, point it at the code and tap the link it shows. Or paste the link below.'); return; }
    let det;
    try { det = new window.BarcodeDetector({ formats: ['qr_code'] }); } catch { fail('This phone cannot read codes inside Teknik. Use your camera app, or paste the link below.'); return; }
    try { stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false }); }
    catch { fail('Teknik may not use the camera. Allow it in the phone\'s settings, or use your camera app and tap the link it shows.'); return; }
    if (closed) { stream.getTracks().forEach((t) => t.stop()); return; }
    video.srcObject = stream; await video.play().catch(() => {});
    const look = async () => {
      if (closed) return;
      try {
        const codes = await det.detect(video);
        const hit = codes.map((c) => c.rawValue).find((v) => PL.parseLink(v));
        if (hit) { close(); onText(hit); return; }
        if (codes.length) msg.textContent = 'That code is not from Teknik.';
      } catch { /* the frame was not ready */ }
      raf = setTimeout(look, 220);
    };
    look();
  })();
  return { close };
}

/**
 * The phone's "Link to your computer" panel (first-run sheet). ctx: {onLinked(record, conn), advanced(): node for
 * typing an address, toast}.
 */
export function phonePanel(ctx) {
  let mode = 'scan'; let msg = ctx.message || ''; let bad = !!ctx.message; let busy = false; let pasteOpen = false; let found = null; let waitCode = null;
  const root = el('div', { class: 'pl-phone', id: 'phone-link-phone' });
  const say = (t, b = false) => { msg = t; bad = b; const m = root.querySelector('#pl-msg'); if (m) { m.textContent = t; m.classList.toggle('pl-bad', b); } };

  async function useText(text) {
    busy = true; render();
    try { const { record, conn } = await linkFromText(text, { say }); say(`Linked to ${record.name}`); ctx.onLinked(record, conn); }
    catch (e) { say(e.message, true); } finally { busy = false; render(); }
  }
  // A teknik:// link opened from the camera app (Android hands it to the page) goes straight in.
  if (ctx.initial) setTimeout(() => useText(ctx.initial), 0);

  function scanView() {
    const paste = el('input', { class: 'input', id: 'pl-paste', type: 'text', autocomplete: 'off', placeholder: 'teknik://link?...', 'aria-label': 'Link from the code' });
    return [
      el('button', { type: 'button', class: 'btn btn-primary pl-big', id: 'pl-scan', disabled: busy, onclick: () => openScanner({ onText: useText, onFail: (t) => { pasteOpen = true; say(t, true); render(); } }) },
        el('span', { 'aria-hidden': 'true', html: '<svg viewBox="0 0 24 24"><path d="M4 8V5a1 1 0 011-1h3M16 4h3a1 1 0 011 1v3M20 16v3a1 1 0 01-1 1h-3M8 20H5a1 1 0 01-1-1v-3M8 12h8"/></svg>' }), 'Scan the code'),
      el('p', { class: 'pl-lead', text: 'On your computer, open Teknik and go to Settings, Computers, Link a phone. Point this phone at the code it shows.' }),
      el('p', { class: `pl-msg${bad ? ' pl-bad' : ''}`, id: 'pl-msg', role: 'status', 'aria-live': 'polite', text: msg }),
      el('div', { class: 'pl-links' },
        el('button', { type: 'button', class: 'pl-link', id: 'pl-signin', text: 'Sign in instead', onclick: () => { mode = 'signin'; msg = ''; render(); } }),
        el('button', { type: 'button', class: 'pl-link', id: 'pl-paste-open', 'aria-expanded': String(pasteOpen), text: 'Paste a link', onclick: () => { pasteOpen = !pasteOpen; render(); } })),
      pasteOpen ? el('div', { class: 'pl-row' }, paste, el('button', { type: 'button', class: 'btn', id: 'pl-paste-go', disabled: busy, text: 'Link', onclick: () => useText(paste.value) })) : null,
    ];
  }

  // Sign in to the Teknik Cloud account the computer backs up to; its computers are listed; tap one.
  let srv = null; let otherSrv = '';
  function signinView() {
    if (found) return listView();
    const user = el('input', { class: 'input', id: 'pl-user', autocomplete: 'username', placeholder: 'Username', 'aria-label': 'Username' });
    const pw = el('input', { class: 'input', id: 'pl-pass', type: 'password', autocomplete: 'current-password', placeholder: 'Password', 'aria-label': 'Password' });
    const pp = el('input', { class: 'input', id: 'pl-phrase', type: 'password', autocomplete: 'off', placeholder: 'Sync passphrase', 'aria-label': 'Sync passphrase' });
    const srvRow = (url, label, id) => el('label', { class: 'pl-opt' }, el('input', { type: 'radio', name: 'pl-srv', id, checked: srv === url, onchange: () => { srv = url; render(); } }), el('span', {}, el('b', { text: label })));
    const other = el('input', { class: 'input', id: 'pl-srv-url', type: 'url', placeholder: 'https://cloud.example.com', 'aria-label': 'Teknik Cloud address', value: otherSrv, oninput: (e) => { otherSrv = e.target.value; } });
    const go = async () => {
      const url = srv === '' ? otherSrv.trim() : srv;
      if (!url) { say('Pick where your account is.', true); return; }
      busy = true; say('Signing in...');
      try {
        const C = await import('./cloud/index.js');
        const { client, key } = await C.connect({ url, username: user.value.trim(), password: pw.value, passphrase: pp.value, device: `Teknik on ${phoneName()}` });
        const out = []; let cursor = 0;
        for (;;) {
          const page = await client.changes(cursor);
          for (const it of page.items || []) if (it.collection === 'computers' && !it.deleted) {
            try { const p = await C.decryptItem(key, 'computers', it.id, it.ciphertext); if (p && p.data && p.data.pub) out.push(p.data); } catch { /* not ours */ }
          }
          cursor = page.cursor; if (!page.more) break;
        }
        client.logout().catch(() => {});
        found = out; msg = out.length ? '' : 'No computers in this account yet. On the computer, connect Teknik Cloud under Settings, Data and backups, or scan the code instead.'; bad = !out.length;
      } catch (e) { say(e.message, true); }
      busy = false; render();
    };
    return [
      el('p', { class: 'pl-lead', text: 'Sign in to the Teknik Cloud account your computer backs up to. Your computers show up here.' }),
      el('div', { class: 'pl-opts', role: 'radiogroup', 'aria-label': 'Where your account is' },
        ...PUBLIC_CLOUD_SERVERS.map((x, i) => srvRow(x.url, x.label, `pl-srv-${i}`)), srvRow('', 'Another server', 'pl-srv-other')),
      srv === '' ? other : null, user, pw, pp,
      el('p', { class: `pl-msg${bad ? ' pl-bad' : ''}`, id: 'pl-msg', role: 'status', 'aria-live': 'polite', text: msg }),
      el('div', { class: 'pl-row' },
        el('button', { type: 'button', class: 'btn', text: 'Back', onclick: () => { mode = 'scan'; msg = ''; render(); } }),
        el('button', { type: 'button', class: 'btn btn-primary', id: 'pl-find', disabled: busy, text: 'Find my computers', onclick: go })),
    ];
  }
  function listView() {
    const ask = async (c) => {
      busy = true; waitCode = null; say(`Asking ${c.name}...`); render();
      try {
        const { record, conn } = await PL.askToLink(c, { name: phoneName(), platform: platform(),
          onTry: (r) => say(r.kind === 'relay' ? `Trying through ${hostOf(r.url)}...` : `Looking for ${c.name} on this Wi-Fi...`),
          onCode: (code) => { waitCode = code; say(`On ${c.name}, check that it shows this number, then tap Allow.`); render(); } });
        LT.saveRecord(record); ctx.onLinked(record, conn);
      } catch (e) { waitCode = null; say(e.message, true); }
      busy = false; render();
    };
    return [
      el('p', { class: 'pl-lead', text: 'Tap the computer to link. It asks you to allow this phone.' }),
      el('ul', { class: 'pl-list pl-pick' }, ...found.map((c, i) => el('li', {}, el('button', { type: 'button', class: 'pl-pickbtn', id: `pl-pc-${i}`, disabled: busy, onclick: () => ask(c) },
        el('b', { text: c.name }), el('small', { text: c.relay ? 'At home or away' : 'Only on the same Wi-Fi' }))))),
      waitCode ? el('p', { class: 'pl-num pl-num-big', id: 'pl-code', 'aria-label': `Number ${waitCode.split('').join(' ')}`, text: `${waitCode.slice(0, 3)} ${waitCode.slice(3)}` }) : null,
      el('p', { class: `pl-msg${bad ? ' pl-bad' : ''}`, id: 'pl-msg', role: 'status', 'aria-live': 'polite', text: msg }),
      el('button', { type: 'button', class: 'btn', text: 'Back', onclick: () => { found = null; mode = 'scan'; msg = ''; render(); } }),
    ];
  }

  function render() {
    const adv = ctx.advanced ? el('details', { class: 'pl-adv', id: 'pl-advanced' }, el('summary', { text: 'Advanced: type an address' }), ctx.advanced()) : null;
    fill(root, ...(mode === 'signin' ? signinView() : scanView()), mode === 'scan' ? adv : null);
  }
  render();
  return root;
}
