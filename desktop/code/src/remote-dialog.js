// Dialogs for remote folders (contract section 33): "Open remote folder" (ssh target and folder), the remote folder
// browser (built on fs.listDir), and the explanation shown when a remote window cannot connect, with the install
// offer. Nothing here talks to ssh itself; callers pass the adapter's functions.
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
  o.addEventListener('keydown', (e) => { if (e.key === 'Escape') onClose(); });
  return o;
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
      el('div', { class: 'dlg-actions' }, el('button', { class: 'btn', text: 'Cancel', onclick: () => close(null) }), el('button', { class: 'btn primary', text: 'Open', onclick: ok }))));
    o.addEventListener('keydown', (e) => { if (e.key === 'Enter') ok(); });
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
  const parts = [
    el('h1', { text: missing ? `Teknik is not on ${h} yet` : `Could not open the folder on ${h}` }),
    el('p', { class: 'rp-message', text: e.message || 'The connection failed.' }),
  ];
  if (missing) {
    parts.push(el('p', { text: `Remote folders need the teknik command on ${h}. Nothing is installed without your yes.` }));
    if (e.can_install && onInstall) parts.push(el('button', { class: 'btn primary', id: 'remote-install', text: `Install teknik on ${h}`, onclick: onInstall }));
    else parts.push(el('p', { text: 'Run this in a terminal on this computer, then try again:' }), el('code', { class: 'rp-command', text: e.install_command || `teknik remote install ${h}` }));
  }
  parts.push(el('div', { class: 'rp-actions' },
    el('button', { class: missing && e.can_install ? 'btn' : 'btn primary', id: 'remote-retry', text: 'Try again', onclick: onRetry }),
    onLocal ? el('button', { class: 'btn ghost', text: 'Open a folder on this computer', onclick: onLocal }) : null));
  if (Array.isArray(e.log) && e.log.length) {
    parts.push(el('details', { class: 'rp-log' }, el('summary', { text: 'What ssh said' }), el('pre', { text: e.log.join('\n') })));
  }
  return el('section', { class: 'welcome remote-problem', role: 'alert' }, ...parts);
}
