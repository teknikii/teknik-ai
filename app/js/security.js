// Security: two-step sign-in (authenticator app codes, passkeys, recovery codes) and signed-in devices.
// Core mode only. Exports the Settings "Security" panel and the second sign-in step used by the login screen.
import { request } from './backend-core.js';
import { el, copyText } from './render.js';

const post = (p, b, o) => request('POST', p, b ?? {}, o);

// ---------- small helpers ----------
let styled = false;
function style() {
  if (styled) return; styled = true;
  document.head.append(el('style', { text: `
.sec-card { border: 1px solid var(--border); border-radius: 16px; padding: 16px; margin: 0 0 14px; background: var(--panel); }
.sec-card h4 { margin: 0 0 4px; font-size: 15px; }
.sec-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.sec-pill { font-size: 12px; font-weight: 600; padding: 3px 10px; border-radius: 999px; background: var(--panel-2); color: var(--muted); }
.sec-pill.on { background: var(--accent-soft); color: var(--accent); }
.sec-qr { display: flex; gap: 16px; align-items: center; flex-wrap: wrap; margin: 12px 0; }
.sec-qr img { width: 176px; height: 176px; border-radius: 12px; background: #fff; padding: 8px; image-rendering: pixelated; }
.sec-secret { font-family: var(--mono, monospace); font-size: 13px; word-break: break-all; }
.sec-codes { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 6px 16px; font-family: var(--mono, monospace); font-size: 14px; margin: 10px 0; padding: 12px; border-radius: 12px; background: var(--panel-2); }
.sec-form { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; margin-top: 10px; }
.sec-form .input { flex: 1 1 180px; min-width: 0; }
.sec-err { color: var(--danger, #f07a6b); font-size: 13px; margin: 8px 0 0; }
.second-step .code-input { font-size: 22px; letter-spacing: .3em; text-align: center; font-variant-numeric: tabular-nums; }
.second-step .alt { display: flex; gap: 8px; flex-direction: column; margin-top: 8px; }
` }));
}

const b64uToBuf = (s) => { const b = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)); return Uint8Array.from(b, (c) => c.charCodeAt(0)).buffer; };
const bufToB64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const passkeysSupported = () => typeof window.PublicKeyCredential === 'function' && !!navigator.credentials;

function fmt(s) {
  if (!s) return 'never';
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? s : d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

function deviceName(ua) {
  ua = String(ua || '');
  const os = /iPhone|iPad/.test(ua) ? 'iPhone or iPad' : /Android/.test(ua) ? 'Android' : /Mac OS X/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : 'Device';
  const br = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : /Tauri|teknik/i.test(ua) ? 'Teknik app' : '';
  return br ? `${br} on ${os}` : os;
}

let qrLoading = null;
function loadQr() {
  if (window.qrcode) return Promise.resolve(window.qrcode);
  qrLoading = qrLoading || new Promise((resolve, reject) => {
    const s = document.createElement('script'); s.src = '/vendor/qrcode.js';
    s.onload = () => resolve(window.qrcode); s.onerror = () => reject(new Error('could not load the QR code library'));
    document.head.append(s);
  });
  return qrLoading;
}
async function qrImage(text) {
  const qrcode = await loadQr();
  const q = qrcode(0, 'M'); q.addData(text); q.make();
  return el('img', { src: q.createDataURL(6, 2), alt: 'QR code for your authenticator app' });
}

function codesBox(codes) {
  const text = codes.join('\n');
  const copy = el('button', { type: 'button', class: 'btn btn-sm', text: 'Copy' });
  copy.addEventListener('click', async () => { await copyText(text); copy.textContent = 'Copied'; setTimeout(() => { copy.textContent = 'Copy'; }, 1500); });
  const dl = el('button', { type: 'button', class: 'btn btn-sm', text: 'Download' });
  dl.addEventListener('click', () => {
    const a = el('a', { href: URL.createObjectURL(new Blob([`Teknik recovery codes (each works once)\n\n${text}\n`], { type: 'text/plain' })), download: 'teknik-recovery-codes.txt' });
    document.body.append(a); a.click(); a.remove();
  });
  return el('div', { class: 'key-reveal' },
    el('p', { text: 'Save these recovery codes somewhere safe. Each one signs you in once if you lose your phone or passkey. They will not be shown again.' }),
    el('div', { class: 'sec-codes' }, ...codes.map((c) => el('span', { text: c }))),
    el('div', { class: 'sec-form' }, copy, dl));
}

function pwInput(label = 'Your password') {
  return el('input', { class: 'input', type: 'password', placeholder: label, 'aria-label': label, autocomplete: 'current-password' });
}
function codeInput(label = '6-digit code') {
  return el('input', { class: 'input', inputmode: 'numeric', autocomplete: 'one-time-code', maxlength: '20', placeholder: label, 'aria-label': label });
}
const errLine = () => el('p', { class: 'sec-err', role: 'alert', hidden: true });
function showErr(node, e) { node.textContent = e && e.message ? e.message : String(e); node.hidden = false; }

// ---------- passkeys (WebAuthn) ----------
async function createPasskey(options) {
  const pub = {
    ...options,
    challenge: b64uToBuf(options.challenge),
    user: { ...options.user, id: b64uToBuf(options.user.id) },
    excludeCredentials: (options.excludeCredentials || []).map((c) => ({ ...c, id: b64uToBuf(c.id) })),
  };
  const cred = await navigator.credentials.create({ publicKey: pub });
  return {
    id: cred.id, rawId: bufToB64u(cred.rawId), type: cred.type,
    response: {
      clientDataJSON: bufToB64u(cred.response.clientDataJSON),
      attestationObject: bufToB64u(cred.response.attestationObject),
      transports: typeof cred.response.getTransports === 'function' ? cred.response.getTransports() : undefined,
    },
  };
}

async function getPasskey(options) {
  const pub = { ...options, challenge: b64uToBuf(options.challenge), allowCredentials: (options.allowCredentials || []).map((c) => ({ ...c, id: b64uToBuf(c.id) })) };
  const cred = await navigator.credentials.get({ publicKey: pub });
  return {
    id: cred.id, rawId: bufToB64u(cred.rawId), type: cred.type,
    response: {
      clientDataJSON: bufToB64u(cred.response.clientDataJSON), authenticatorData: bufToB64u(cred.response.authenticatorData),
      signature: bufToB64u(cred.response.signature), userHandle: cred.response.userHandle ? bufToB64u(cred.response.userHandle) : null,
    },
  };
}

// ---------- login: second step ----------
// Renders into `host`. methods: ['totp','passkey','recovery_code']. onDone() after the session is set.
export function secondStepForm({ ticket, methods, onDone, onBack }) {
  style();
  const err = errLine();
  const hasTotp = methods.includes('totp');
  const hasPasskey = methods.includes('passkey') && passkeysSupported();
  let useRecovery = !hasTotp && !hasPasskey;
  const input = codeInput();
  input.classList.add('code-input');
  const submit = el('button', { class: 'btn btn-primary btn-block', type: 'submit', text: 'Verify' });
  const label = el('span', { text: 'Code from your authenticator app' });
  const field = el('label', { class: 'field' }, label, input);
  const form = el('form', { class: 'login-card second-step', autocomplete: 'off' },
    el('div', { class: 'login-logo', 'aria-hidden': 'true' }, el('span', { class: 'logo-mark', 'aria-hidden': 'true' })),
    el('h1', { text: 'Two-step sign-in' }),
    el('p', { class: 'muted', text: 'One more step to confirm it is you.' }));
  const pkBtn = el('button', { type: 'button', class: hasTotp ? 'btn btn-block' : 'btn btn-primary btn-block', text: 'Use a passkey' });
  const recBtn = el('button', { type: 'button', class: 'btn btn-ghost btn-block', text: 'Use a recovery code' });
  const backBtn = el('button', { type: 'button', class: 'btn btn-ghost btn-block', text: 'Back' });
  const setMode = () => {
    const showInput = hasTotp || useRecovery;
    field.hidden = !showInput; submit.hidden = !showInput;
    label.textContent = useRecovery ? 'Recovery code' : 'Code from your authenticator app';
    input.placeholder = useRecovery ? 'xxxx-xxxx-xxxx' : '6-digit code';
    input.inputMode = useRecovery ? 'text' : 'numeric';
    input.value = ''; recBtn.textContent = useRecovery && hasTotp ? 'Use your authenticator app' : 'Use a recovery code';
    recBtn.hidden = !hasTotp && useRecovery;
    if (showInput) setTimeout(() => input.focus(), 30);
  };
  const ok = async (p) => { try { await p; onDone(); } catch (e) { submit.disabled = false; pkBtn.disabled = false; showErr(err, e.status === 401 && e.type === 'ticket_expired' ? new Error('Sign-in expired. Enter your password again.') : e); if (e.type === 'ticket_expired') setTimeout(onBack, 1800); } };
  form.addEventListener('submit', (e) => {
    e.preventDefault(); err.hidden = true;
    const v = input.value.trim(); if (!v) return;
    submit.disabled = true;
    ok(post('/api/auth/2fa', useRecovery ? { ticket, recovery_code: v } : { ticket, code: v }, { allow401: true }));
  });
  pkBtn.addEventListener('click', async () => {
    err.hidden = true; pkBtn.disabled = true;
    ok((async () => {
      const opts = await post('/api/auth/2fa/passkey/options', { ticket }, { allow401: true });
      let cred;
      try { cred = await getPasskey(opts); } catch (e) { throw new Error(e && e.name === 'NotAllowedError' ? 'The passkey request was cancelled.' : `Passkey failed: ${e.message}`); }
      return post('/api/auth/2fa/passkey', { ticket, credential: cred }, { allow401: true });
    })());
  });
  recBtn.addEventListener('click', () => { useRecovery = !useRecovery; err.hidden = true; setMode(); });
  backBtn.addEventListener('click', () => onBack());
  form.append(field, err, submit, el('div', { class: 'alt' }, hasPasskey ? pkBtn : null, methods.includes('recovery_code') ? recBtn : null, backBtn));
  setMode();
  return form;
}

// ---------- Settings: Security panel ----------
export async function securityPanel(settings) {
  style();
  const toast = settings.toast;
  const wrap = el('div', { class: 'panel' });
  const reload = async () => wrap.replaceChildren(...(await build()));

  async function build() {
    const s = await request('GET', '/api/security');
    const parts = [el('h3', { text: 'Security' }),
      el('p', { class: 'lead', text: 'Two-step sign-in asks for a second proof after your password: a code from an authenticator app, or a passkey on your phone or computer. API keys are not affected.' })];

    // Overview
    parts.push(el('div', { class: 'sec-card' }, el('div', { class: 'sec-head' },
      el('div', {}, el('h4', { text: 'Two-step sign-in' }), el('small', { class: 'muted', text: s.two_factor ? `On. ${s.recovery_codes_left} recovery codes left.` : 'Off. Anyone with your password can sign in.' })),
      el('span', { class: s.two_factor ? 'sec-pill on' : 'sec-pill', text: s.two_factor ? 'On' : 'Off' }))));

    // Authenticator app
    const totpCard = el('div', { class: 'sec-card' });
    const totpBody = el('div');
    totpCard.append(el('div', { class: 'sec-head' },
      el('div', {}, el('h4', { text: 'Authenticator app' }), el('small', { class: 'muted', text: s.totp.enabled ? `Turned on ${fmt(s.totp.enabled_at)}.` : 'Google Authenticator, 1Password, Authy, Bitwarden or any TOTP app.' })),
      el('span', { class: s.totp.enabled ? 'sec-pill on' : 'sec-pill', text: s.totp.enabled ? 'On' : 'Off' })), totpBody);
    if (!s.totp.enabled) {
      const pw = pwInput(); const err = errLine();
      const start = el('form', { class: 'sec-form' }, pw, el('button', { type: 'submit', class: 'btn btn-primary', text: 'Set up' }));
      start.addEventListener('submit', async (e) => {
        e.preventDefault(); err.hidden = true;
        try {
          const r = await post('/api/security/totp/setup', { password: pw.value }, { allow401: true });
          const code = codeInput(); const err2 = errLine();
          const confirmForm = el('form', { class: 'sec-form' }, code, el('button', { type: 'submit', class: 'btn btn-primary', text: 'Turn on' }));
          confirmForm.addEventListener('submit', async (ev) => {
            ev.preventDefault(); err2.hidden = true;
            try {
              const c = await post('/api/security/totp/confirm', { code: code.value.trim() });
              await reload();
              if (c.recovery_codes) wrap.insertBefore(codesBox(c.recovery_codes), wrap.children[2] || null);
              toast('Two-step sign-in is on. Other devices were signed out.');
            } catch (ex) { showErr(err2, ex); }
          });
          totpBody.replaceChildren(
            el('p', { text: '1. Scan this code with your authenticator app, or type the key by hand.' }),
            el('div', { class: 'sec-qr' }, await qrImage(r.uri), el('div', {}, el('small', { class: 'muted', text: 'Key' }), el('div', { class: 'sec-secret', text: r.secret.replace(/(.{4})/g, '$1 ').trim() }))),
            el('p', { text: '2. Enter the 6-digit code it shows.' }), confirmForm, err2);
          setTimeout(() => code.focus(), 30);
        } catch (ex) { showErr(err, ex); }
      });
      totpBody.append(el('p', { class: 'muted', text: 'Enter your password to start.' }), start, err);
    } else {
      const pw = pwInput(); const code = codeInput('Code or recovery code'); const err = errLine();
      const off = el('form', { class: 'sec-form' }, pw, code, el('button', { type: 'submit', class: 'btn btn-danger', text: 'Turn off' }));
      off.addEventListener('submit', async (e) => {
        e.preventDefault(); err.hidden = true;
        const v = code.value.trim();
        try { await post('/api/security/totp/disable', { password: pw.value, ...(/^\d{6}$/.test(v) ? { code: v } : { recovery_code: v }) }, { allow401: true }); toast('Authenticator app removed'); await reload(); }
        catch (ex) { showErr(err, ex); }
      });
      totpBody.append(el('details', {}, el('summary', { text: 'Turn off' }), off, err));
    }
    parts.push(totpCard);

    // Passkeys
    const pkCard = el('div', { class: 'sec-card' });
    pkCard.append(el('div', { class: 'sec-head' }, el('div', {}, el('h4', { text: 'Passkeys' }),
      el('small', { class: 'muted', text: 'Face ID, Touch ID, Windows Hello, Android or a security key.' }))));
    const list = el('div', { class: 'row-list' });
    if (!s.passkeys.length) list.append(el('div', { class: 'empty-row', text: 'No passkeys yet.' }));
    for (const p of s.passkeys) {
      const rm = el('button', { type: 'button', class: 'btn btn-sm btn-danger', text: 'Remove' });
      rm.addEventListener('click', async () => {
        const pwv = prompt(`Enter your password to remove "${p.name}".`);
        if (!pwv) return;
        try { await request('DELETE', `/api/security/passkeys/${p.id}`, { password: pwv }, { allow401: true }); toast('Passkey removed'); await reload(); }
        catch (ex) { toast(ex.message, 'error'); }
      });
      list.append(el('div', { class: 'row' }, el('div', { class: 'row-main' }, el('b', { text: p.name }), el('small', { text: `Added ${fmt(p.created_at)}, last used ${fmt(p.last_used_at)}` })), el('div', { class: 'row-actions' }, rm)));
    }
    pkCard.append(list);
    if (passkeysSupported()) {
      const name = el('input', { class: 'input', placeholder: 'Name, for example My phone', 'aria-label': 'Passkey name' });
      const pw = pwInput(); const err = errLine();
      const add = el('form', { class: 'sec-form' }, name, pw, el('button', { type: 'submit', class: 'btn btn-primary', text: 'Add passkey' }));
      add.addEventListener('submit', async (e) => {
        e.preventDefault(); err.hidden = true;
        try {
          const opts = await post('/api/security/passkeys/options', { password: pw.value }, { allow401: true });
          let cred;
          try { cred = await createPasskey(opts); } catch (ex) { throw new Error(ex && ex.name === 'NotAllowedError' ? 'The passkey request was cancelled.' : `Passkey failed: ${ex.message}`); }
          const r = await post('/api/security/passkeys', { name: name.value.trim() || 'Passkey', credential: cred });
          await reload();
          if (r.recovery_codes) wrap.insertBefore(codesBox(r.recovery_codes), wrap.children[2] || null);
          toast('Passkey added');
        } catch (ex) { showErr(err, ex); }
      });
      pkCard.append(add, err);
    } else {
      pkCard.append(el('p', { class: 'muted', text: 'This browser cannot create passkeys.' }));
    }
    parts.push(pkCard);

    // Recovery codes
    if (s.two_factor) {
      const pw = pwInput(); const code = codeInput(s.totp.enabled ? 'Code from your app' : 'Not needed'); const err = errLine();
      if (!s.totp.enabled) code.hidden = true;
      const regen = el('form', { class: 'sec-form' }, pw, code, el('button', { type: 'submit', class: 'btn', text: 'Make new codes' }));
      const slot = el('div');
      regen.addEventListener('submit', async (e) => {
        e.preventDefault(); err.hidden = true;
        try { const r = await post('/api/security/recovery-codes', { password: pw.value, code: code.value.trim() || undefined }, { allow401: true }); slot.replaceChildren(codesBox(r.recovery_codes)); }
        catch (ex) { showErr(err, ex); }
      });
      parts.push(el('div', { class: 'sec-card' }, el('h4', { text: 'Recovery codes' }),
        el('small', { class: 'muted', text: `${s.recovery_codes_left} of 10 left. Making new ones replaces the old ones.` }), regen, err, slot));
    }

    // Sessions
    const sl = el('div', { class: 'row-list' });
    for (const x of s.sessions) {
      const out = el('button', { type: 'button', class: 'btn btn-sm', text: x.current ? 'Sign out' : 'Revoke' });
      out.addEventListener('click', async () => {
        try { await request('DELETE', `/api/security/sessions/${x.id}`); if (x.current) { location.reload(); return; } toast('Signed out that device'); await reload(); }
        catch (ex) { toast(ex.message, 'error'); }
      });
      sl.append(el('div', { class: 'row' },
        el('div', { class: 'row-main' }, el('b', { text: deviceName(x.user_agent) + (x.current ? ' (this device)' : '') }), el('small', { text: `Signed in ${fmt(x.created_at)}, last active ${fmt(x.last_seen_at)}` })),
        el('div', { class: 'row-actions' }, out)));
    }
    parts.push(el('div', { class: 'sec-card' }, el('h4', { text: 'Signed-in devices' }), sl));
    return parts;
  }

  await reload();
  return wrap;
}

// ---------- API key scopes (used by Settings > API keys) ----------
const SCOPE_LABELS = {
  chat: 'Chat with models (/v1, voice)',
  conversations: 'Chats, projects, memories, schedules',
  files: 'Files',
  tools: 'Tools, MCP servers, plugins',
  crew: 'Crew',
  connectors: 'Email, calendar, notifications',
  admin: 'Settings, providers, keys',
};

const ROW = 'display:flex;align-items:center;gap:8px;font-size:14px;padding:3px 0;cursor:pointer';

// Returns { node, value() } where value() is null for full access or an array of scopes.
export function scopePicker() {
  const full = el('input', { type: 'checkbox', checked: true });
  const boxes = Object.entries(SCOPE_LABELS).map(([id, label]) => {
    const cb = el('input', { type: 'checkbox', value: id, disabled: true });
    return { id, cb, row: el('label', { class: 'scope-row', style: ROW }, cb, el('span', { text: label })) };
  });
  const list = el('div', { class: 'scope-list', hidden: true, style: 'display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:4px 16px;margin:6px 0 0 24px' }, ...boxes.map((b) => b.row));
  list.hidden = true;
  full.addEventListener('change', () => {
    list.hidden = full.checked; list.style.display = full.checked ? 'none' : 'grid';
    boxes.forEach((b) => { b.cb.disabled = full.checked; });
  });
  list.style.display = 'none';
  const node = el('div', { class: 'scope-picker', style: 'margin:10px 0 4px' },
    el('label', { class: 'scope-row', style: ROW }, full, el('span', { text: 'Full access' })), list);
  return { node, value: () => (full.checked ? null : boxes.filter((b) => b.cb.checked).map((b) => b.id)) };
}

export function scopeText(scopes) {
  return !scopes ? 'full access' : scopes.join(', ');
}
