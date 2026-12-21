// "Open a project" (docs/plans/redesign.md, RD3): one sheet with three places a project's folder can be. On this
// computer, On a linked computer, Over SSH. A folder becomes a project: its files, its conversations and a terminal,
// in this window. Used by the app (Projects +, Ctrl+O, File > Open folder) and by the Code view's project page.
//
// No imports and no native powers: what each choice does comes from the caller. In the app (which may be a remote
// Teknik Core page) "Choose a folder" and "Connect" only navigate to the desktop app's internal addresses; the folder
// picker, ssh's password and host key questions and "Add my key" run in the bundled Code view (WP-U4's dialogs).
// Styles: app/components.css.

function h(tag, attrs, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'text') n.textContent = v;
    else if (k === 'class') n.className = v;
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else n.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of kids.flat()) if (c !== null && c !== undefined && c !== false) n.append(c);
  return n;
}
// replaceChildren without the empty parts (null would show as the text "null").
function fill(node, ...kids) { node.replaceChildren(...kids.flat().filter((c) => c !== null && c !== undefined && c !== false)); }

// The ssh target from the sheet's fields: [user@]server[:port] (contract section 32), port 22 left out.
export function sshTarget({ server, user, port }) {
  const s = String(server || '').trim(); if (!s) return '';
  const u = String(user || '').trim();
  const p = String(port || '').trim();
  const host = s.includes(':') && !s.startsWith('[') && p && p !== '22' ? `[${s}]` : s;
  return `${u ? `${u}@` : ''}${host}${p && p !== '22' ? `:${p}` : ''}`;
}
// And back: "me@vps:2222" -> {user:'me', server:'vps', port:'2222'}.
export function splitSsh(target) {
  const t = String(target || '');
  const at = t.lastIndexOf('@');
  const user = at > 0 ? t.slice(0, at) : '';
  let rest = at > 0 ? t.slice(at + 1) : t;
  let port = '';
  const m = /^\[([^\]]+)\](?::(\d+))?$/.exec(rest) || (/^[^:]+:(\d+)$/.test(rest) ? [rest, rest.split(':')[0], rest.split(':')[1]] : null);
  if (m) { rest = m[1]; port = m[2] || ''; }
  return { user, server: rest, port: port || '22' };
}

/**
 * openProjectSheet(opts) -> { close() }
 * opts.local:  { recent: [{name, where, open()}], choose(), note?, unavailable? } or null (no folders on this computer here)
 * opts.linked: { computers: [{name, detail}], browse(name), empty } or null
 * opts.ssh:    { target, folder, open({target, folder}), keySetup?(target), note } or null
 *              A tab with `unavailable` (text) shows it and why, and offers nothing (the browser, WP-W1).
 * opts.notes:  () => void, a project without a folder (instructions and files), or null
 * opts.start:  'local' | 'linked' | 'ssh'
 */
export function openProjectSheet(opts = {}) {
  document.querySelectorAll('.op-scrim').forEach((n) => n.remove());
  const tabs = [['local', 'On this computer', opts.local], ['linked', 'On a linked computer', opts.linked], ['ssh', 'Over SSH', opts.ssh]].filter((t) => t[2]);
  let cur = tabs.some((t) => t[0] === opts.start) ? opts.start : (tabs[0] && tabs[0][0]);
  const lastFocus = document.activeElement;
  const scrim = h('div', { class: 'op-scrim', onmousedown: (e) => { if (e.target === scrim) close(); } });
  const sheet = h('div', { class: 'op-sheet', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'op-title' });
  const seg = h('div', { class: 'op-seg', role: 'tablist' });
  const body = h('div', { class: 'op-body' });
  const foot = h('div', { class: 'op-foot' });
  sheet.append(h('h2', { id: 'op-title', text: 'Open a project' }),
    h('p', { class: 'op-sub', text: 'A folder becomes a project: its files, its conversations and a terminal, in this window.' }),
    tabs.length > 1 ? seg : null, body, foot);
  scrim.append(sheet);
  document.body.append(scrim);

  function close() { scrim.remove(); document.removeEventListener('keydown', onKey, true); if (lastFocus && lastFocus.focus) lastFocus.focus(); }
  function onKey(e) { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); } }
  document.addEventListener('keydown', onKey, true);

  const cancel = () => h('button', { type: 'button', class: 'btn op-cancel', text: 'Cancel', onclick: close });
  function footer(note, primary) {
    fill(foot, h('p', { class: 'op-note', text: note || '' }), cancel(), primary || null);
  }

  function render() {
    fill(seg, ...tabs.map(([id, label]) => h('button', { type: 'button', role: 'tab', class: 'op-tab', 'data-tab': id, 'aria-selected': String(cur === id), text: label, onclick: () => { cur = id; render(); } })));
    const t = tabs.find((x) => x[0] === cur);
    if (!t) { fill(body, h('p', { text: 'Nothing to open here.' })); footer('', null); return; }
    const o = t[2];
    if (o.unavailable) {
      fill(body, h('p', { class: 'op-empty op-unavailable', text: o.unavailable }));
      footer('', null);
      return;
    }
    if (cur === 'local') {
      const list = (o.recent || []).slice(0, 8);
      fill(body, 
        list.length ? h('div', { class: 'op-label', text: 'Recent' }) : null,
        list.length ? h('div', { class: 'op-list' }, list.map((r) => h('button', { type: 'button', class: 'op-row', onclick: () => { close(); r.open(); } },
          h('span', { class: 'op-row-name', text: r.name }), h('span', { class: 'op-row-where', text: r.where || '' })))) : h('p', { class: 'op-empty', text: 'Pick any folder on this computer. Teknik remembers it in Projects.' }),
        opts.notes ? h('button', { type: 'button', class: 'op-link', text: 'Or start a project without a folder, for notes and files', onclick: () => { close(); opts.notes(); } }) : null);
      footer(o.note || 'The folder picker opens. Nothing opens until you choose.', h('button', { type: 'button', class: 'btn btn-primary primary op-go', text: 'Choose a folder', onclick: () => { close(); o.choose(); } }));
    } else if (cur === 'linked') {
      const list = o.computers || [];
      fill(body, list.length
        ? h('div', { class: 'op-list' }, list.map((c) => h('button', { type: 'button', class: 'op-row', onclick: () => { close(); o.browse(c.name); } },
          h('span', { class: 'op-row-name', text: c.name }), h('span', { class: 'op-row-where', text: c.detail || 'Browse folders' }))))
        : h('p', { class: 'op-empty', text: o.empty || 'No linked computer can share folders right now. Link one in Computers and models, and turn on folders for it.' }));
      footer('Files and the terminal run on that computer. The AI stays where it runs now.', null);
    } else {
      const parts = splitSsh(o.target || '');
      const server = h('input', { class: 'op-input', id: 'op-server', type: 'text', value: parts.server, placeholder: 'vps.example.net', spellcheck: 'false', autocapitalize: 'off', 'aria-label': 'Server' });
      const user = h('input', { class: 'op-input', id: 'op-user', type: 'text', value: parts.user, placeholder: 'Your user there', spellcheck: 'false', autocapitalize: 'off', 'aria-label': 'User' });
      const port = h('input', { class: 'op-input op-port', id: 'op-port', type: 'text', inputmode: 'numeric', value: parts.port, 'aria-label': 'Port' });
      const folder = h('input', { class: 'op-input', id: 'op-folder', type: 'text', value: o.folder || '~', placeholder: '/srv/www/shop', spellcheck: 'false', autocapitalize: 'off', 'aria-label': 'Folder' });
      const msg = h('p', { class: 'op-error', role: 'alert', hidden: true });
      const go = () => {
        const target = sshTarget({ server: server.value, user: user.value, port: port.value });
        const f = folder.value.trim() || '~';
        if (!target) { msg.textContent = 'Type the server to connect to.'; msg.hidden = false; server.focus(); return; }
        if (port.value.trim() && !/^\d{1,5}$/.test(port.value.trim())) { msg.textContent = 'The port is a number, like 22.'; msg.hidden = false; port.focus(); return; }
        if (!(f.startsWith('/') || f === '~' || f.startsWith('~/'))) { msg.textContent = 'Type a folder that starts with / or ~/ (like ~/project or /srv/app).'; msg.hidden = false; folder.focus(); return; }
        close(); o.open({ target, folder: f });
      };
      sheet.onkeydown = (e) => { if (cur === 'ssh' && e.key === 'Enter' && e.target.tagName === 'INPUT') { e.preventDefault(); go(); } };
      fill(body, 
        h('div', { class: 'op-grid' },
          h('label', { class: 'op-field' }, h('span', { text: 'Server' }), server),
          h('label', { class: 'op-field' }, h('span', { text: 'User' }), user),
          h('label', { class: 'op-field op-field-port' }, h('span', { text: 'Port' }), port)),
        h('label', { class: 'op-field' }, h('span', { text: 'Folder' }), folder),
        h('div', { class: 'op-info' }, h('p', { text: o.note || 'The first time, Teknik shows the server\'s fingerprint for you to check, and asks for your password there if your key is not set up yet. A password is used once and never saved.' }),
          o.keySetup ? h('button', { type: 'button', class: 'btn btn-sm op-key', text: 'Use an SSH key for this server', onclick: () => o.keySetup(sshTarget({ server: server.value, user: user.value, port: port.value })) }) : null),
        msg);
      footer('Files, git and the terminal run on the server. The AI stays on your computers.', h('button', { type: 'button', class: 'btn btn-primary primary op-go', text: 'Connect and open', onclick: go }));
      setTimeout(() => (server.value ? folder : server).focus(), 0);
      return;
    }
    const first = foot.querySelector('.op-go') || body.querySelector('button');
    if (first) setTimeout(() => first.focus(), 0);
  }
  render();
  return { close, get tab() { return cur; } };
}
