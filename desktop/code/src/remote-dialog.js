// Dialogs for remote folders (contract section 33): "Open remote folder" (ssh target and folder), the remote folder
// browser (built on fs.listDir), the explanation shown when a remote window cannot connect (with the install offer
// and "Set up an SSH key"), ssh's own questions (password, key passphrase, an unknown host key) that Rust forwards
// from the teknik-askpass program, and "Use an SSH key for this computer". Nothing here talks to ssh itself: the
// questions and the key commands go through window.__TAURI__ (Rust: src-tauri/src/remote).
import { el, icon } from './ui.js';

// The same refusals as Rust's ssh::parse (contract section 32), so the dialog can say so before trying. Rust checks
// again; this is only for a quicker message.
// eslint-disable-next-line no-control-regex
const BAD_TARGET = /^-|[\s\u0000-\u001f\u007f'";`$|&<>\\]/;
export function targetProblem(t) {
  const s = String(t || '');
  if (!s) return 'Type the computer to connect to, like me@my-server or a name from your ssh config.';
  if (s.length > 255 || BAD_TARGET.test(s)) return `"${s}" is not a valid ssh target.`;
  return null;
}

// `me@vps:/srv/app` or `me@vps:2222:~/site` or `ssh://me@vps/srv/app`: the folder part, when one is there.
export function splitTarget(input) {
  const s = String(input || '').trim();
  const url = /^ssh:\/\/([^/]+)(\/.*)?$/.exec(s);
  if (url) return { target: `ssh://${url[1]}`, folder: url[2] && url[2].length > 1 ? url[2] : '' };
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '[') depth++; else if (c === ']') depth--;
    else if (c === ':' && depth === 0 && (s[i + 1] === '/' || s[i + 1] === '~')) return { target: s.slice(0, i), folder: s.slice(i + 1) };
  }
  return { target: s, folder: '' };
}

export function folderProblem(f) {
  const s = String(f || '');
  // eslint-disable-next-line no-control-regex
  if (!s || s.length > 1024 || /[\u0000-\u001f\u007f]/.test(s) || !(s.startsWith('/') || s === '~' || s.startsWith('~/'))) {
    return 'Type a folder on that computer that starts with / or ~/ (like ~/project or /srv/app).';
  }
  return null;
}

function overlay(onClose) {
  const o = el('div', { class: 'dlg-overlay', role: 'dialog', 'aria-modal': 'true', onmousedown: (e) => { if (e.target === o) onClose(); } });
  o.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); onClose(); } });
  return o;
}

const tauri = () => (typeof window !== 'undefined' && window.__TAURI__ && window.__TAURI__.core ? window.__TAURI__ : null);
const errText = (e) => (e && typeof e === 'object' ? e.message || JSON.stringify(e) : String(e));

/* ---------- ssh's questions (contract section 33, "Prompts") ---------- */

// A short title for ssh's prompt: "me@vps's password: " -> "Password for me@vps",
// "Enter passphrase for key '/home/me/.ssh/id_ed25519': " -> "Passphrase for key /home/me/.ssh/id_ed25519".
export function askTitle(kind, prompt, host = '') {
  const p = String(prompt || '').trim();
  if (kind === 'hostkey') return `Check the identity of ${host || 'this computer'}`;
  if (kind === 'confirm') return 'ssh asks for a yes or no';
  if (kind === 'password') {
    const m = /^(?:\()?([^\s'()]+)\)?(?:'s)? ?password:?$/i.exec(p);
    return m ? `Password for ${m[1]}` : `Password for ${host || 'the remote'}`;
  }
  if (kind === 'passphrase') {
    const m = /passphrase for (?:key )?'?([^':]+?)'?:?$/i.exec(p);
    if (m && !/empty for no passphrase/i.test(p)) return `Passphrase for key ${m[1]}`;
    return 'Passphrase for the new key';
  }
  return `ssh asks (${host || 'the remote'})`;
}

// One question. Resolves the answer (a string; "yes"/"no" for yes/no questions) or null (cancelled).
// `close` gets a function that closes the dialog from outside (the question timed out in Rust).
export function askpassDialog({ kind, prompt, host = '' }, close = () => {}) {
  return new Promise((resolve) => {
    const yesNo = kind === 'hostkey' || kind === 'confirm';
    const done = (v) => { o.remove(); resolve(v); };
    const o = overlay(() => done(yesNo ? 'no' : null));
    o.classList.add('askpass');
    close(() => done(null));
    const said = el('pre', { class: 'rp-command askpass-prompt', text: String(prompt || '').trim() });
    let box;
    if (yesNo) {
      const no = el('button', { class: 'btn', id: 'askpass-no', text: kind === 'hostkey' ? 'Do not connect' : 'No', onclick: () => done('no') });
      const yes = el('button', { class: 'btn primary', id: 'askpass-yes', text: kind === 'hostkey' ? 'Trust and connect' : 'Yes', onclick: () => done('yes') });
      box = el('div', { class: 'dlg dlg-remote' },
        el('h3', { text: askTitle(kind, prompt, host) }),
        kind === 'hostkey' ? el('p', { text: `This computer has not connected to ${host || 'this host'} before. This is what ssh says about it:` }) : null,
        said,
        kind === 'hostkey' ? el('p', { text: 'Compare the fingerprint with the one the owner of that computer gives you (on that computer: ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub). Teknik never trusts a computer for you.' }) : null,
        el('div', { class: 'dlg-actions' }, no, yes));
      o.append(box); document.body.append(o); no.focus();
      return;
    }
    const input = el('input', { class: 'dlg-input', type: 'password', id: 'askpass-input', autocomplete: 'off', spellcheck: 'false', 'aria-label': askTitle(kind, prompt, host) });
    const ok = () => done(input.value);
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); ok(); } });
    box = el('div', { class: 'dlg dlg-remote' },
      el('h3', { text: askTitle(kind, prompt, host) }),
      el('p', { text: 'ssh asks:' }), said, input,
      el('p', { text: 'Sent to ssh once. Teknik does not save it.' }),
      el('div', { class: 'dlg-actions' }, el('button', { class: 'btn', id: 'askpass-cancel', text: 'Cancel', onclick: () => done(null) }), el('button', { class: 'btn primary', id: 'askpass-ok', text: 'Continue', onclick: ok })));
    o.append(box); document.body.append(o); input.focus();
  });
}

// Answer ssh's questions for this window: `remote-askpass {id, kind, prompt, host}` opens a dialog (one at a time,
// in order), its answer goes back with remote_askpass_answer; `remote-askpass-done {id}` closes one that Rust gave
// up on. Started once per window when this module loads in the app.
export function watchAskpass(T) {
  if (!T || !T.event || !T.core || T.__teknikAskpass) return;
  T.__teknikAskpass = true;
  let chain = Promise.resolve();
  const done = new Set(); const closers = new Map();
  T.event.listen('remote-askpass-done', (e) => { const id = e.payload && e.payload.id; done.add(id); const c = closers.get(id); if (c) c(); });
  T.event.listen('remote-askpass', (e) => {
    const p = e.payload || {};
    chain = chain.then(async () => {
      if (done.has(p.id)) return;
      const answer = await askpassDialog(p, (c) => closers.set(p.id, c));
      closers.delete(p.id);
      if (done.has(p.id)) return;
      await T.core.invoke('remote_askpass_answer', { id: p.id, answer }).catch(() => {});
    });
  });
}

/* ---------- "Use an SSH key for this computer" (contract section 33, "SSH key setup") ---------- */

// Resolves {installed: boolean} when closed. `target` may be empty (then the dialog asks for it).
export function keySetupDialog({ target = '' } = {}) {
  const T = tauri();
  return new Promise((resolve) => {
    if (!T) { resolve({ installed: false }); return; }
    const invoke = T.core.invoke;
    let installed = false;
    const close = () => { o.remove(); resolve({ installed }); };
    const o = overlay(close);
    const body = el('div', { class: 'keysetup-body' });
    const msg = el('p', { class: 'dlg-error', role: 'alert', hidden: true });
    const say = (text, bad = true) => { msg.textContent = text; msg.hidden = !text; msg.style.color = bad ? '' : 'var(--ok, inherit)'; };
    const tIn = el('input', { class: 'dlg-input', type: 'text', value: target, spellcheck: 'false', autocapitalize: 'off', placeholder: 'me@my-server', 'aria-label': 'Computer (ssh target)' });
    const box = el('div', { class: 'dlg dlg-remote keysetup' },
      el('h3', { text: 'Use an SSH key for this computer' }),
      el('p', { text: 'With a key, the other computer lets this one in without a password. Teknik only handles the public half (the .pub file); the private key stays in your .ssh folder and never leaves this computer.' }),
      body, msg,
      el('div', { class: 'dlg-actions' }, el('button', { class: 'btn', id: 'keysetup-close', text: 'Close', onclick: close })));
    o.append(box); document.body.append(o);

    const render = (st) => {
      const key = st.keys && st.keys[0];
      const parts = [];
      if (key) {
        const area = el('textarea', { class: 'dlg-input keysetup-pub', id: 'keysetup-pub', readonly: true, rows: 3, spellcheck: 'false', 'aria-label': 'Your public key' });
        area.value = key.public_key;
        parts.push(el('section', {},
          el('h4', { text: 'Your public key' }),
          el('p', { text: `${key.pub_path}. Safe to share: paste it wherever a public SSH key is asked for.` }),
          area,
          el('div', { class: 'dlg-actions' }, el('button', { class: 'btn ghost', id: 'keysetup-copy', text: 'Copy public key', onclick: async () => {
            try { await navigator.clipboard.writeText(key.public_key); say('Copied.', false); } catch { area.select(); say('Press Ctrl+C to copy the selected key.', false); }
          } }))));
        const add = el('button', { class: 'btn primary', id: 'keysetup-install', text: 'Add the key there', onclick: async () => {
          const t = tIn.value.trim();
          const problem = targetProblem(t) || (splitTarget(t).folder ? 'Type only the computer here, without a folder.' : null);
          if (problem) { say(problem); return; }
          say(''); add.disabled = true; add.textContent = 'Adding...';
          try {
            const r = await invoke('remote_key_install', { target: t, pubPath: key.pub_path });
            installed = true;
            say(r && r.already ? `${t} already accepts this key.` : `Done. ${t} accepts this key now, so it will not ask for a password again.`, false);
            add.textContent = 'Added';
          } catch (e) { say(errText(e)); add.disabled = false; add.textContent = 'Add the key there'; }
        } });
        parts.push(el('section', {},
          el('h4', { text: 'Put it on the other computer' }),
          el('p', { text: 'Adds the public key to ~/.ssh/authorized_keys there. ssh asks for your password on that computer once.' }),
          el('label', { class: 'dlg-label' }, el('span', { text: 'Computer' }), tIn),
          el('div', { class: 'dlg-actions' }, add)));
      } else {
        const p1 = el('input', { class: 'dlg-input', type: 'password', id: 'keysetup-pass', autocomplete: 'new-password', 'aria-label': 'Passphrase (optional)' });
        const p2 = el('input', { class: 'dlg-input', type: 'password', id: 'keysetup-pass2', autocomplete: 'new-password', 'aria-label': 'Passphrase again' });
        const make = el('button', { class: 'btn primary', id: 'keysetup-create', text: 'Make a key', disabled: !st.can_create, onclick: async () => {
          if (p1.value !== p2.value) { say('The two passphrases are not the same.'); return; }
          say(''); make.disabled = true; make.textContent = 'Making the key...';
          try { await invoke('remote_key_create', { passphrase: p1.value || null }); p1.value = ''; p2.value = ''; await load(); }
          catch (e) { say(errText(e)); make.disabled = false; make.textContent = 'Make a key'; }
        } });
        parts.push(el('section', {},
          el('h4', { text: 'No SSH key on this computer yet' }),
          el('p', { text: `Teknik can make one with ssh-keygen (ed25519) at ${st.default_path}. A passphrase is optional: it protects the key file, and ssh asks for it when the key is used.` }),
          el('label', { class: 'dlg-label' }, el('span', { text: 'Passphrase (optional)' }), p1),
          el('label', { class: 'dlg-label' }, el('span', { text: 'Passphrase again' }), p2),
          st.can_create ? null : el('p', { text: `${st.default_path} already exists without its .pub file, so Teknik will not make a key there.` }),
          el('div', { class: 'dlg-actions' }, make)));
      }
      body.replaceChildren(...parts);
    };
    const load = async () => {
      try { render(await invoke('remote_key_status')); } catch (e) { body.replaceChildren(); say(errText(e)); }
    };
    load();
  });
}

// Ask for a computer and a folder. Resolves {target, folder} or null.
export function openRemoteDialog({ target = '', folder = '' } = {}) {
  return new Promise((resolve) => {
    const tIn = el('input', { class: 'dlg-input', type: 'text', value: target, spellcheck: 'false', autocapitalize: 'off', placeholder: 'me@my-server', 'aria-label': 'Computer (ssh target)' });
    const fIn = el('input', { class: 'dlg-input', type: 'text', value: folder || '~', spellcheck: 'false', autocapitalize: 'off', placeholder: '~/project', 'aria-label': 'Folder on that computer' });
    const msg = el('p', { class: 'dlg-error', role: 'alert', hidden: true });
    const close = (v) => { o.remove(); resolve(v); };
    const ok = () => {
      const split = splitTarget(tIn.value);
      const t = split.target;
      const f = split.folder && (!fIn.value.trim() || fIn.value.trim() === '~') ? split.folder : fIn.value.trim();
      const problem = targetProblem(t) || folderProblem(f);
      if (problem) { msg.textContent = problem; msg.hidden = false; return; }
      close({ target: t, folder: f });
    };
    const o = overlay(() => close(null));
    o.append(el('div', { class: 'dlg dlg-remote' },
      el('h3', { text: 'Open remote folder' }),
      el('p', { text: 'Teknik connects with your own ssh, so your ssh config, keys and agent apply. Files, search, git, the terminal and language servers run on that computer. The AI and its key stay here.' }),
      el('label', { class: 'dlg-label' }, el('span', { text: 'Computer' }), tIn),
      el('label', { class: 'dlg-label' }, el('span', { text: 'Folder' }), fIn),
      msg,
      el('div', { class: 'dlg-actions' },
        tauri() ? el('button', { class: 'btn ghost', id: 'remote-use-key', text: 'Use an SSH key for this computer', style: 'margin-right:auto', onclick: () => keySetupDialog({ target: splitTarget(tIn.value).target }) }) : null,
        el('button', { class: 'btn', text: 'Cancel', onclick: () => close(null) }), el('button', { class: 'btn primary', text: 'Open', onclick: ok }))));
    o.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target.tagName === 'INPUT') ok(); });
    document.body.append(o);
    tIn.focus(); tIn.select();
  });
}

const parentOf = (p) => { const s = String(p).replace(/\/+$/, ''); const i = s.lastIndexOf('/'); return i > 0 ? s.slice(0, i) : '/'; };

// Browse folders on the remote with listDir, starting at `start`. Resolves the chosen folder or null.
export function browseRemoteFolder({ listDir, start = '/', host = '' }) {
  return new Promise((resolve) => {
    let cur = start || '/';
    const where = el('div', { class: 'rb-path', title: '' });
    const list = el('div', { class: 'rb-list', role: 'listbox', 'aria-label': 'Folders' });
    const msg = el('p', { class: 'dlg-error', role: 'alert', hidden: true });
    const close = (v) => { o.remove(); resolve(v); };
    const show = async (dir) => {
      msg.hidden = true;
      list.replaceChildren(el('p', { class: 'rb-note', text: 'Loading...' }));
      try {
        const items = (await listDir(dir)).filter((x) => x.dir);
        cur = dir; where.textContent = dir; where.title = dir;
        const up = dir !== '/' ? [el('button', { class: 'rb-row', onclick: () => show(parentOf(dir)) }, icon('folder'), el('span', { text: '..' }))] : [];
        list.replaceChildren(...up, ...items.map((x) => el('button', { class: 'rb-row', title: x.path, ondblclick: () => close(x.path), onclick: () => show(x.path) }, icon('folder'), el('span', { text: x.name }))),
          ...(items.length ? [] : [el('p', { class: 'rb-note', text: 'No folders here.' })]));
      } catch (e) {
        list.replaceChildren();
        msg.textContent = e && e.message ? e.message : String(e); msg.hidden = false;
      }
    };
    const o = overlay(() => close(null));
    o.append(el('div', { class: 'dlg dlg-remote' },
      el('h3', { text: host ? `Open a folder on ${host}` : 'Open a folder' }),
      where, list, msg,
      el('div', { class: 'dlg-actions' }, el('button', { class: 'btn', text: 'Cancel', onclick: () => close(null) }), el('button', { class: 'btn primary', text: 'Open this folder', onclick: () => close(cur) }))));
    document.body.append(o);
    show(cur);
    o.querySelector('.btn.primary').focus();
  });
}

// What the window shows when it cannot connect. err is remote_connect's rejection ({kind, message, host, log,
// can_install, install_command}) or a plain message.
export function remoteProblem({ err, host, onRetry, onInstall, onLocal }) {
  const e = err && typeof err === 'object' ? err : { kind: 'closed', message: String(err || 'The connection failed.') };
  const h = e.host || host || 'the remote';
  const missing = e.kind === 'missing_helper';
  const HEAD = {
    host_key_changed: `The identity of ${h} has changed`,
    host_key: `${h} was not trusted`,
    auth: `Could not sign in to ${h}`,
    auth_key: `Could not sign in to ${h}`,
    askpass: `Could not sign in to ${h}`,
    unreachable: `Could not reach ${h}`,
  };
  const parts = [
    el('h1', { text: missing ? `Teknik is not on ${h} yet` : HEAD[e.reason] || `Could not open the folder on ${h}` }),
    el('p', { class: 'rp-message', text: e.message || 'The connection failed.' }),
  ];
  // A key helps after a refused sign-in; never offered for a changed host key (that is not something to work around).
  const keyHelp = e.key_help && e.reason !== 'host_key_changed' && tauri();
  if (keyHelp) {
    parts.push(el('button', { class: 'btn primary', id: 'remote-key-setup', text: 'Set up an SSH key', onclick: async () => {
      const r = await keySetupDialog({ target: e.target || host || '' });
      if (r && r.installed && onRetry) onRetry();
    } }));
  }
  if (missing) {
    parts.push(el('p', { text: `Remote folders need the teknik command on ${h}. Nothing is installed without your yes.` }));
    if (e.can_install && onInstall) parts.push(el('button', { class: 'btn primary', id: 'remote-install', text: `Install teknik on ${h}`, onclick: onInstall }));
    else parts.push(el('p', { text: 'Run this in a terminal on this computer, then try again:' }), el('code', { class: 'rp-command', text: e.install_command || `teknik remote install ${h}` }));
  }
  parts.push(el('div', { class: 'rp-actions' },
    el('button', { class: (missing && e.can_install) || keyHelp ? 'btn' : 'btn primary', id: 'remote-retry', text: 'Try again', onclick: onRetry }),
    onLocal ? el('button', { class: 'btn ghost', text: 'Open a folder on this computer', onclick: onLocal }) : null));
  if (Array.isArray(e.log) && e.log.length) {
    parts.push(el('details', { class: 'rp-log' }, el('summary', { text: 'What ssh said' }), el('pre', { text: e.log.join('\n') })));
  }
  return el('section', { class: 'welcome remote-problem', role: 'alert' }, ...parts);
}

// The app: answer ssh's questions in this window.
if (tauri()) watchAskpass(window.__TAURI__);
