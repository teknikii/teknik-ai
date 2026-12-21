// Settings > Sync and backup (your own AI mode) and Settings > Backups (Teknik Core). The user picks where data goes,
// from equal choices with nothing selected for them:
//   a Teknik Cloud server (the project's free one, their own, or anyone's), a WebDAV folder, or a file on this device.
// Everything is end-to-end encrypted with a passphrase that never leaves the device (or the Core).
import { api, localData, coreFetch } from './api.js';
import { el } from './render.js';
import { PUBLIC_CLOUD_SERVERS } from './cloud-servers.js';

let styled = false;
function style() {
  if (styled) return; styled = true;
  document.head.append(el('style', { text: `
.cl-card { border: 1px solid var(--border); border-radius: 16px; padding: 16px; margin: 0 0 14px; background: var(--panel); }
.cl-card h4 { margin: 0 0 6px; font-size: 15px; }
.cl-grid { display: grid; gap: 10px; margin-top: 10px; }
.cl-warn { border-left: 3px solid var(--accent); padding: 8px 12px; background: var(--panel-2); border-radius: 8px; font-size: 13px; margin: 10px 0; }
.cl-meter { height: 8px; border-radius: 999px; background: var(--panel-2); overflow: hidden; margin: 6px 0 2px; }
.cl-meter > span { display: block; height: 100%; background: var(--accent); }
.cl-err { color: var(--danger, #f07a6b); font-size: 13px; margin: 8px 0 0; }
.cl-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; padding: 8px 0; border-top: 1px solid var(--border); }
.cl-row:first-child { border-top: 0; }
.cl-tabs { display: flex; gap: 6px; margin-bottom: 10px; }
.cl-choice { display: flex; gap: 10px; align-items: flex-start; padding: 10px 0; border-top: 1px solid var(--border); cursor: pointer; }
.cl-choice:first-child { border-top: 0; }
.cl-choice input { margin-top: 4px; }
` }));
}

const fmtBytes = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(n >= 10485760 ? 0 : 1)} MB` : `${Math.max(1, Math.round((n || 0) / 1024))} KB`);
function fmtDate(s) {
  if (!s) return 'never';
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? s : d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}
function switchEl(checked, onChange, label) {
  const input = el('input', { type: 'checkbox', 'aria-label': label });
  input.checked = !!checked;
  input.addEventListener('change', () => onChange(input.checked, input));
  return el('label', { class: 'switch' }, input, el('span'));
}
function meter(used, quota) {
  const pct = quota ? Math.min(100, Math.round((used / quota) * 100)) : 0;
  return el('div', {}, el('div', { class: 'cl-meter', role: 'meter', 'aria-valuemin': '0', 'aria-valuemax': String(quota), 'aria-valuenow': String(used), 'aria-label': 'Space used on the server' }, el('span', { style: `width:${pct}%` })),
    el('small', { class: 'muted', text: `${fmtBytes(used)} of ${fmtBytes(quota)} used` }));
}

const PASS_WARNING = 'Your passphrase encrypts everything before it leaves this device. The server never sees it and nobody can reset it: if you lose it, the encrypted data cannot be recovered. Write it down somewhere safe.';

// A group of radio choices with none selected. choices: [{value, title, hint?, id?}]. onPick(value).
function choiceGroup(name, label, choices, onPick) {
  return el('div', { class: 'cl-card', role: 'radiogroup', 'aria-label': label, 'data-choices': name },
    ...choices.map((c) => {
      const input = el('input', { type: 'radio', name, value: c.value, id: c.id || null });
      input.addEventListener('change', () => { if (input.checked) onPick(c.value); });
      return el('label', { class: 'cl-choice' }, input, el('span', {}, el('b', { text: c.title }), c.hint ? el('br') : null, c.hint ? el('small', { class: 'muted', text: c.hint }) : null));
    }));
}

// Which Teknik Cloud server: the ones offered by name, or any other address. Nothing is selected.
function serverPicker() {
  const url = el('input', { class: 'input', id: 'cl-url', type: 'url', placeholder: 'https://cloud.example.com', 'aria-label': 'Teknik Cloud server address', autocomplete: 'off', hidden: true });
  let picked = null;
  const group = choiceGroup('cl-server', 'Teknik Cloud server', [
    ...PUBLIC_CLOUD_SERVERS.map((x) => ({ value: x.url, title: x.label, hint: x.note })),
    { value: 'other', id: 'cl-server-other', title: 'Another Teknik Cloud server', hint: 'Your own (it is open source and runs on any server) or one a friend runs.' },
  ], (v) => { picked = v; url.hidden = v !== 'other'; if (v === 'other') url.focus(); });
  group.append(url);
  return { node: group, value: () => (picked === 'other' ? url.value.trim() : picked || '') };
}

// Sign in / create account form for a Teknik Cloud server. submit({url, username, password, passphrase, create}).
function accountForm({ submit, intro }) {
  let create = true;
  const server = serverPicker();
  const user = el('input', { class: 'input', id: 'cl-user', autocomplete: 'username', placeholder: 'username', 'aria-label': 'Username' });
  const pw = el('input', { class: 'input', id: 'cl-pass', type: 'password', autocomplete: 'new-password', placeholder: 'at least 10 characters', 'aria-label': 'Password' });
  const pp = el('input', { class: 'input', id: 'cl-phrase', type: 'password', autocomplete: 'off', placeholder: 'a long phrase only you know', 'aria-label': 'Sync passphrase' });
  const pp2 = el('input', { class: 'input', id: 'cl-phrase2', type: 'password', autocomplete: 'off', 'aria-label': 'Sync passphrase again' });
  const pp2Field = el('label', { class: 'field' }, el('span', { text: 'Sync passphrase again' }), pp2);
  const err = el('p', { class: 'cl-err', hidden: true });
  const note = el('p', { class: 'muted', hidden: true });
  const go = el('button', { type: 'button', class: 'btn btn-primary', id: 'cl-submit', text: 'Create free account' });
  const tCreate = el('button', { type: 'button', class: 'btn', 'aria-pressed': 'true', text: 'New account' });
  const tSign = el('button', { type: 'button', class: 'btn', 'aria-pressed': 'false', text: 'I have an account' });
  const setMode = (c) => {
    create = c; tCreate.setAttribute('aria-pressed', String(c)); tSign.setAttribute('aria-pressed', String(!c));
    pp2Field.hidden = !c; go.textContent = c ? 'Create free account' : 'Sign in';
    pw.setAttribute('autocomplete', c ? 'new-password' : 'current-password');
  };
  tCreate.addEventListener('click', () => setMode(true));
  tSign.addEventListener('click', () => setMode(false));
  go.addEventListener('click', async () => {
    err.hidden = true;
    if (create && pp.value !== pp2.value) { err.textContent = 'The two passphrases do not match.'; err.hidden = false; return; }
    if (!server.value()) { err.textContent = 'Choose a Teknik Cloud server first.'; err.hidden = false; return; }
    if (pp.value.length < 8) { err.textContent = 'Use a sync passphrase of at least 8 characters (longer is better).'; err.hidden = false; return; }
    go.disabled = true; note.hidden = false;
    note.textContent = create ? 'Creating your account (a short check that you are not a bot, then setting up your key)...' : 'Signing in and unlocking...';
    try { await submit({ url: server.value(), username: user.value.trim(), password: pw.value, passphrase: pp.value, create }); }
    catch (e) { err.textContent = e.message; err.hidden = false; }
    finally { go.disabled = false; note.hidden = true; pw.value = ''; }
  });
  return el('div', { class: 'cl-card' },
    intro,
    el('h4', { text: 'Server' }), server.node,
    el('div', { class: 'cl-tabs' }, tCreate, tSign),
    el('div', { class: 'cl-grid' },
      el('label', { class: 'field' }, el('span', { text: 'Username' }), user),
      el('label', { class: 'field' }, el('span', { text: 'Password (to sign in)' }), pw),
      el('label', { class: 'field' }, el('span', { text: 'Sync passphrase (to encrypt)' }), pp,
        el('span', { class: 'hint', text: 'Different from your password. Every device you connect needs the same passphrase.' })),
      pp2Field),
    el('div', { class: 'cl-warn', text: PASS_WARNING }),
    el('div', { class: 'panel-actions' }, go), note, err);
}

// WebDAV folder form. inBrowser: the browser calls the server itself, so it must allow CORS.
function webdavForm({ submit, inBrowser }) {
  const url = el('input', { class: 'input', id: 'dav-url', type: 'url', placeholder: 'https://nas.example.com/remote.php/dav/files/me/Teknik/', 'aria-label': 'WebDAV folder address', autocomplete: 'off' });
  const user = el('input', { class: 'input', id: 'dav-user', autocomplete: 'off', 'aria-label': 'WebDAV username' });
  const pw = el('input', { class: 'input', id: 'dav-pass', type: 'password', autocomplete: 'off', 'aria-label': 'WebDAV password or app password' });
  const pp = el('input', { class: 'input', id: 'dav-phrase', type: 'password', autocomplete: 'off', 'aria-label': 'Backup passphrase' });
  const err = el('p', { class: 'cl-err', hidden: true });
  const go = el('button', { type: 'button', class: 'btn btn-primary', id: 'dav-submit', text: 'Use this folder' });
  go.addEventListener('click', async () => {
    err.hidden = true;
    if (pp.value.length < 8) { err.textContent = 'Use a passphrase of at least 8 characters (longer is better).'; err.hidden = false; return; }
    go.disabled = true;
    try { await submit({ url: url.value.trim(), username: user.value.trim(), password: pw.value, passphrase: pp.value }); }
    catch (e) { err.textContent = e.message; err.hidden = false; }
    finally { go.disabled = false; }
  });
  return el('div', { class: 'cl-card', id: 'dav-form' },
    el('p', { text: 'Encrypted backups in a folder on Nextcloud, ownCloud, a Synology or QNAP NAS, or any WebDAV server. Backups only: chats do not sync live this way.' }),
    el('div', { class: 'cl-grid' },
      el('label', { class: 'field' }, el('span', { text: 'Folder address' }), url, el('span', { class: 'hint', text: 'The folder is created if it is not there. Its parent folder must exist.' })),
      el('label', { class: 'field' }, el('span', { text: 'Username' }), user),
      el('label', { class: 'field' }, el('span', { text: 'Password' }), pw, el('span', { class: 'hint', text: 'Use an app password if your server has them (Nextcloud does).' })),
      el('label', { class: 'field' }, el('span', { text: 'Backup passphrase' }), pp, el('span', { class: 'hint', text: 'Every device that uses this folder needs the same passphrase.' }))),
    el('div', { class: 'cl-warn', text: inBrowser
      ? 'This browser talks to the WebDAV server directly, so the server must allow requests from this page\'s address (CORS). Many servers need a setting or plugin for that.'
      : 'Teknik Core connects to the folder from the server, so a NAS on your home network works.' }),
    el('div', { class: 'cl-warn', text: PASS_WARNING }),
    el('div', { class: 'panel-actions' }, go), err);
}

function saveBlob(blob, name) {
  const a = el('a', { href: URL.createObjectURL(blob), download: name });
  document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

// "A file on this device": download a backup (encrypted unless unticked) and restore from a file.
// download({passphrase}) -> {blob, name, count}; restore(bytes, {passphrase, mode}) -> {conversations, memories}.
function fileCard({ download, restore, modes = false, extra = null }) {
  const encrypt = el('input', { type: 'checkbox', id: 'file-encrypt', checked: true });
  const pp = el('input', { class: 'input', id: 'file-phrase', type: 'password', autocomplete: 'off', 'aria-label': 'File passphrase' });
  const pp2 = el('input', { class: 'input', id: 'file-phrase2', type: 'password', autocomplete: 'off', 'aria-label': 'File passphrase again' });
  const ppBox = el('div', { class: 'cl-grid' }, el('label', { class: 'field' }, el('span', { text: 'Passphrase for the file' }), pp), el('label', { class: 'field' }, el('span', { text: 'Passphrase again' }), pp2));
  encrypt.addEventListener('change', () => { ppBox.hidden = !encrypt.checked; });
  const err = el('p', { class: 'cl-err', hidden: true });
  const say = (m) => { err.textContent = m; err.hidden = !m; };
  const dl = el('button', { type: 'button', class: 'btn btn-primary', id: 'file-download', text: 'Download a backup' });
  dl.addEventListener('click', async () => {
    say('');
    if (encrypt.checked && pp.value !== pp2.value) return say('The two passphrases do not match.');
    if (encrypt.checked && pp.value.length < 8) return say('Use a passphrase of at least 8 characters, or untick encryption.');
    dl.disabled = true;
    try { const r = await download({ passphrase: encrypt.checked ? pp.value : '' }); saveBlob(r.blob, r.name); } catch (e) { say(e.message); } finally { dl.disabled = false; }
  });
  const file = el('input', { type: 'file', accept: '.json,.tkbackup,.tkc,application/json,application/octet-stream', hidden: true, id: 'bk-file-input', 'aria-label': 'Backup file' });
  const rpp = el('input', { class: 'input', id: 'file-restore-phrase', type: 'password', autocomplete: 'off', 'aria-label': 'Passphrase of the file' });
  const mode = modes ? el('select', { class: 'input', id: 'file-mode', 'aria-label': 'How to restore' },
    el('option', { value: 'merge', text: 'Add what is missing here' }), el('option', { value: 'replace', text: 'Replace everything here' })) : null;
  const up = el('button', { type: 'button', class: 'btn', id: 'file-restore', text: 'Restore from a file' });
  up.addEventListener('click', () => file.click());
  file.addEventListener('change', async () => {
    const f = file.files[0]; file.value = ''; if (!f) return;
    say('');
    const m = mode ? mode.value : 'merge';
    if (m === 'replace' && !confirm('Replace the chats, memories, projects, Crew and schedules here with this backup? This cannot be undone.')) return;
    try { await restore(new Uint8Array(await f.arrayBuffer()), { passphrase: rpp.value, mode: m }); } catch (e) { say(e.message); }
  });
  return el('div', { class: 'cl-card', id: 'file-card' },
    el('h4', { text: 'A file on this device' }),
    el('p', { class: 'muted', text: 'Download a backup and keep it wherever you like. Nothing is sent anywhere.' }),
    el('label', { class: 'toggle' }, encrypt, ' Encrypt the file with a passphrase'), ppBox, extra,
    el('div', { class: 'panel-actions' }, dl),
    el('p', { class: 'muted', text: 'To restore, pick a backup file. For an encrypted file, enter its passphrase first.' }),
    el('label', { class: 'field' }, el('span', { text: 'Passphrase of the file (if it is encrypted)' }), rpp),
    mode ? el('label', { class: 'field' }, el('span', { text: 'How to restore' }), mode) : null,
    el('div', { class: 'panel-actions' }, up, file), err);
}

const TARGETS_APP = [
  { value: 'cloud', id: 'target-cloud', title: 'A Teknik Cloud server', hint: 'Live sync between your devices. Use the free server run by the Teknik project, your own, or one a friend runs.' },
  { value: 'webdav', id: 'target-webdav', title: 'A WebDAV folder', hint: 'Encrypted backups on Nextcloud, ownCloud, a NAS or any WebDAV server.' },
  { value: 'file', id: 'target-file', title: 'A file on this device', hint: 'Download a backup and restore it later. Nothing is sent anywhere.' },
];
const TARGETS_CORE = [
  { value: 'cloud', id: 'target-cloud', title: 'A Teknik Cloud server', hint: 'The free server run by the Teknik project, your own, or one a friend runs.' },
  { value: 'webdav', id: 'target-webdav', title: 'A WebDAV folder', hint: 'Nextcloud, ownCloud, a NAS on your network, or any WebDAV server.' },
  { value: 'file', id: 'target-file', title: 'A file on this device', hint: 'Download a backup and restore it later. Nothing is sent anywhere.' },
];

/* ---------- own-AI mode: sync this browser ---------- */
export async function cloudPanel(s) {
  style();
  const sync = await import('./cloud-sync.js');
  const wrap = el('div', { class: 'panel' });
  const appFile = () => fileCard({
    download: async ({ passphrase }) => { const r = await sync.backupFile(localData.exportAll, { passphrase }); s.toast(`Backup of ${r.count} chats ready`); return r; },
    restore: async (bytes, { passphrase }) => { const r = await sync.restoreFile(bytes, localData.importAll, { passphrase }); s.toast(`Restored ${r.conversations} chats and ${r.memories} memories`); s.onLocalChanged(); },
  });
  const render = async () => {
    const c = sync.loadCloud();
    const d = sync.loadDav();
    if (!c && d) { wrap.replaceChildren(...davView(d)); return; }
    if (!c) {
      const detail = el('div', { id: 'target-detail' });
      const show = (v) => {
        if (v === 'cloud') {
          detail.replaceChildren(accountForm({ intro: el('p', { text: 'Sync this browser\'s chats, projects, memories and settings with your other devices.' }),
            submit: async (b) => {
              await sync.connect(b);
              s.toast(b.create ? 'Account created' : 'Signed in');
              try { await sync.syncNow(); s.onLocalChanged(); } catch (e) { s.toast(e.message, 'error'); }
              sync.startAuto({ onSynced: () => s.onLocalChanged() });
              await render();
            } }));
        } else if (v === 'webdav') {
          detail.replaceChildren(webdavForm({ inBrowser: true, submit: async (b) => { await sync.connectDav(b); s.toast('WebDAV folder ready'); await render(); } }));
        } else detail.replaceChildren(appFile());
      };
      wrap.replaceChildren(el('h3', { text: 'Sync and backup' }),
        el('p', { class: 'lead', text: 'Choose where your chats, projects, memories and settings go. Everything is encrypted in this browser before it leaves, and none of these places touch your AI.' }),
        choiceGroup('target', 'Where to sync or back up', TARGETS_APP, show), detail);
      return;
    }
    const status = el('p', { class: 'muted', id: 'cl-status', text: c.last_error ? `Last sync failed: ${c.last_error}` : `Last synced ${fmtDate(c.last_sync_at)}.` });
    const now = el('button', { type: 'button', class: 'btn btn-primary', id: 'cl-sync-now', text: 'Sync now' });
    now.addEventListener('click', async () => {
      now.disabled = true; status.textContent = 'Syncing...';
      try {
        const st = await sync.syncNow();
        status.textContent = `Synced just now: ${st.pulled} in, ${st.pushed} out${st.deleted_here || st.deleted_there ? `, ${st.deleted_here + st.deleted_there} deleted` : ''}.`;
        s.onLocalChanged(); refreshUsage();
      } catch (e) { status.textContent = `Sync failed: ${e.message}`; } finally { now.disabled = false; }
    });
    const usageBox = el('div', {});
    const devices = el('div', {});
    const client = sync.clientOf(c);
    const refreshUsage = () => client.usage().then((u) => {
      usageBox.replaceChildren(meter(u.used, u.quota), ...(u.server && u.server.full ? [el('p', { class: 'cl-err', text: 'This server is full right now, so uploads are paused. Your data is safe.' })] : []));
    }).catch((e) => usageBox.replaceChildren(el('p', { class: 'cl-err', text: e.message })));
    const refreshDevices = () => client.devices().then((d) => {
      devices.replaceChildren(...d.data.map((x) => {
        const b = el('button', { type: 'button', class: 'btn', text: x.current ? 'This browser' : 'Sign out', disabled: x.current });
        b.addEventListener('click', async () => { try { await client.revokeDevice(x.id); s.toast(`${x.name} signed out`); refreshDevices(); } catch (e) { s.toast(e.message, 'error'); } });
        return el('div', { class: 'cl-row' }, el('div', {}, el('b', { text: x.name }), el('br'), el('small', { class: 'muted', text: `Last seen ${fmtDate(x.last_seen_at)}` })), b);
      }));
    }).catch(() => {});
    const leave = el('button', { type: 'button', class: 'btn', text: 'Disconnect this browser' });
    leave.addEventListener('click', async () => {
      if (!confirm('Stop syncing this browser? Your chats stay here and on the server.')) return;
      await sync.disconnect(); s.toast('Sync stopped'); render();
    });
    const del = el('button', { type: 'button', class: 'btn btn-danger', text: 'Delete my account on this server' });
    del.addEventListener('click', async () => {
      const pw = prompt('Delete your account on this server and everything stored in it? Your chats in this browser are kept. Type the account password to confirm.');
      if (!pw) return;
      try { await client.deleteAccount(pw); await sync.disconnect({ signOut: false }); s.toast('Account deleted'); render(); } catch (e) { s.toast(e.message, 'error'); }
    });
    wrap.replaceChildren(el('h3', { text: 'Sync and backup' }),
      el('p', { class: 'lead', text: `Signed in as ${c.username} on the Teknik Cloud server ${c.url.replace(/^https?:\/\//, '')}. Chats, projects, memories and settings sync end-to-end encrypted.` }),
      el('div', { class: 'cl-card' }, el('div', { class: 'panel-actions' }, now), status, usageBox),
      el('div', { class: 'cl-card' },
        el('div', { class: 'cl-row' }, el('div', {}, el('b', { text: 'Sync automatically' }), el('br'), el('small', { class: 'muted', text: 'When the app opens and every few minutes while it is open.' })),
          switchEl(c.auto, (v) => { sync.setAuto(v); s.toast(v ? 'Auto-sync on' : 'Auto-sync off'); }, 'Sync automatically')),
        el('div', { class: 'cl-row' }, el('div', {}, el('b', { text: 'Sync API keys' }), el('br'), el('small', { class: 'muted', text: 'Off: each browser keeps its own provider keys. On: keys are synced too (still end-to-end encrypted).' })),
          switchEl(c.syncKeys, (v) => { sync.setSyncKeys(v); s.toast(v ? 'API keys will sync' : 'API keys stay in each browser'); }, 'Sync API keys'))),
      el('div', { class: 'cl-card' }, el('h4', { text: 'Devices signed in' }), devices),
      el('div', { class: 'panel-actions' }, leave, del),
      appFile());
    refreshUsage(); refreshDevices();
  };
  // WebDAV folder set up: back up now, list, restore, delete, stop using it.
  const davView = (d) => {
    const status = el('p', { class: 'muted', id: 'dav-status', text: d.last_error ? `Last backup failed: ${d.last_error}` : `Last backup ${fmtDate(d.last_backup_at)}.` });
    const now = el('button', { type: 'button', class: 'btn btn-primary', id: 'dav-now', text: 'Back up now' });
    const list = el('div', { id: 'dav-list' });
    const load = async () => {
      try {
        const r = await sync.davList();
        if (!r.data.length) { list.replaceChildren(el('p', { class: 'muted', text: 'No backups yet.' })); return; }
        list.replaceChildren(...r.data.map((b) => {
          const restore = el('button', { type: 'button', class: 'btn', text: 'Restore' });
          const remove = el('button', { type: 'button', class: 'btn', text: 'Delete' });
          restore.addEventListener('click', async () => {
            try { const n = await sync.davRestore(b.id, localData.importAll); s.toast(`Restored ${n.conversations} chats and ${n.memories} memories`); s.onLocalChanged(); } catch (e) { s.toast(e.message, 'error'); }
          });
          remove.addEventListener('click', async () => {
            if (!confirm(`Delete the backup from ${fmtDate(b.created_at)}?`)) return;
            try { await sync.davDelete(b.id); load(); } catch (e) { s.toast(e.message, 'error'); }
          });
          return el('div', { class: 'cl-row' }, el('div', {}, el('b', { text: fmtDate(b.created_at) }), el('br'), el('small', { class: 'muted', text: fmtBytes(b.size) })), el('div', { class: 'row-actions' }, restore, remove));
        }));
      } catch (e) { list.replaceChildren(el('p', { class: 'cl-err', text: e.message })); }
    };
    now.addEventListener('click', async () => {
      now.disabled = true; status.textContent = 'Backing up...';
      try { const r = await sync.davBackupNow(localData.exportAll); status.textContent = `Backed up just now (${fmtBytes(r.size)}).`; load(); }
      catch (e) { status.textContent = `Backup failed: ${e.message}`; } finally { now.disabled = false; }
    });
    const leave = el('button', { type: 'button', class: 'btn', text: 'Stop using this folder' });
    leave.addEventListener('click', () => {
      if (!confirm('Stop backing up to this folder? Backups already there stay.')) return;
      sync.disconnectDav(); render();
    });
    load();
    return [el('h3', { text: 'Sync and backup' }),
      el('p', { class: 'lead', text: `Encrypted backups go to the WebDAV folder ${d.url}. Restoring adds the chats and memories from a backup to this browser.` }),
      el('div', { class: 'cl-card' }, el('div', { class: 'panel-actions' }, now), status),
      el('div', { class: 'cl-card' }, el('h4', { text: 'Backups in the folder' }), list),
      el('div', { class: 'panel-actions' }, leave),
      appFile()];
  };
  await render();
  return wrap;
}

/* ---------- Teknik Core: backups ---------- */
export async function backupsPanel(s) {
  style();
  const wrap = el('div', { class: 'panel' });
  const coreFile = () => {
    const secretsBox = el('input', { type: 'checkbox', id: 'file-secrets' });
    return fileCard({
      modes: true,
      extra: el('label', { class: 'toggle' }, secretsBox, ' Include provider API keys (only in an encrypted file)'),
      download: async ({ passphrase }) => {
        const r = await coreFetch('/api/cloud/export', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json', 'x-teknik-app': '1' },
          body: JSON.stringify({ passphrase, include_secrets: !!passphrase && secretsBox.checked }) });
        if (!r.ok) { const j = await r.json().catch(() => null); throw new Error((j && j.error && j.error.message) || `Download failed (HTTP ${r.status}).`); }
        const name = r.headers.get('x-teknik-backup-name') || 'teknik-core-backup';
        return { blob: await r.blob(), name };
      },
      restore: async (bytes, { passphrase, mode }) => {
        const r = await coreFetch(`/api/cloud/import?mode=${mode}&confirm=1`, { method: 'POST', credentials: 'same-origin',
          headers: { 'content-type': 'application/octet-stream', 'x-teknik-app': '1', ...(passphrase ? { 'x-teknik-backup-passphrase': encodeURIComponent(passphrase) } : {}) }, body: bytes });
        const j = await r.json().catch(() => null);
        if (!r.ok) throw new Error((j && j.error && j.error.message) || `Restore failed (HTTP ${r.status}).`);
        const n = j.counts || {};
        s.toast(`Restored ${n.conversations || 0} chats and ${n.memories || 0} memories`);
        if (s.onLocalChanged) s.onLocalChanged();
      },
    });
  };
  const render = async () => {
    const st = await api.get('/api/cloud');
    if (!st.linked) {
      const detail = el('div', { id: 'target-detail' });
      const linked = async (b, msg) => { await api.post('/api/cloud/link', b); s.toast(msg); await render(); };
      const show = (v) => {
        if (v === 'cloud') {
          detail.replaceChildren(accountForm({ intro: el('p', { text: 'Backups are encrypted on this Core before they are sent.' }),
            submit: (b) => linked({ ...b, kind: 'cloud' }, b.create ? 'Account created' : 'Signed in') }));
        } else if (v === 'webdav') {
          detail.replaceChildren(webdavForm({ inBrowser: false, submit: (b) => linked({ ...b, kind: 'webdav' }, 'WebDAV folder ready') }));
        } else detail.replaceChildren(coreFile());
      };
      wrap.replaceChildren(el('h3', { text: 'Backups' }),
        el('p', { class: 'lead', text: 'Back up this Teknik Core: chats, memory, projects, Crew, schedules and settings. Choose where backups go. They are encrypted on this Core before they leave it.' }),
        choiceGroup('target', 'Where backups go', TARGETS_CORE, show), detail);
      return;
    }
    const status = el('p', { class: 'muted', id: 'bk-status', text: st.last_status && st.last_status !== 'ok' ? `Last backup failed: ${st.last_status.replace(/^error: /, '')}` : `Last backup ${fmtDate(st.last_backup_at)}.${st.schedule === 'daily' && st.next_run_at ? ` Next ${fmtDate(st.next_run_at)}.` : ''}` });
    const now = el('button', { type: 'button', class: 'btn btn-primary', id: 'bk-now', text: 'Back up now' });
    const list = el('div', {});
    const usageBox = el('div', {});
    const loadList = async () => {
      try {
        const r = await api.get('/api/cloud/backups');
        if (r.usage) usageBox.replaceChildren(meter(r.usage.used, r.usage.quota));
        if (!r.data.length) { list.replaceChildren(el('p', { class: 'muted', text: 'No backups yet.' })); return; }
        list.replaceChildren(...r.data.map((b) => {
          const restore = el('button', { type: 'button', class: 'btn', text: 'Restore' });
          const remove = el('button', { type: 'button', class: 'btn', text: 'Delete' });
          const choice = el('div', { class: 'cl-warn', hidden: true });
          const run = async (mode) => {
            if (mode === 'replace' && !confirm('Replace this Core\'s chats, memories, projects, Crew and schedules with this backup? This cannot be undone.')) return;
            choice.querySelectorAll('button').forEach((x) => { x.disabled = true; });
            try {
              const out = await api.post(`/api/cloud/backups/${b.id}/restore`, { mode, confirm: true });
              const n = out.counts || {};
              s.toast(`Restored ${n.conversations || 0} chats and ${n.memories || 0} memories`);
              choice.hidden = true;
              if (s.onLocalChanged) s.onLocalChanged();
            } catch (e) { s.toast(e.message, 'error'); } finally { choice.querySelectorAll('button').forEach((x) => { x.disabled = false; }); }
          };
          const merge = el('button', { type: 'button', class: 'btn', text: 'Add what is missing' });
          const replace = el('button', { type: 'button', class: 'btn btn-danger', text: 'Replace everything here' });
          merge.addEventListener('click', () => run('merge'));
          replace.addEventListener('click', () => run('replace'));
          choice.append(el('p', { text: 'Add what is missing keeps everything on this Core and adds chats, memories and Crew from the backup. Replace deletes this Core\'s chats, memories, projects, Crew and schedules first, then puts the backup back exactly.' }),
            el('div', { class: 'panel-actions' }, merge, replace));
          restore.addEventListener('click', () => { choice.hidden = !choice.hidden; });
          remove.addEventListener('click', async () => {
            if (!confirm(`Delete the backup from ${fmtDate(b.created_at)}?`)) return;
            try { await api.del(`/api/cloud/backups/${b.id}`); loadList(); } catch (e) { s.toast(e.message, 'error'); }
          });
          return el('div', {}, el('div', { class: 'cl-row' }, el('div', {}, el('b', { text: fmtDate(b.created_at) }), el('br'), el('small', { class: 'muted', text: `${b.name.split(' ')[0]} backup, ${fmtBytes(b.size)}` })),
            el('div', { class: 'row-actions' }, restore, remove)), choice);
        }));
      } catch (e) { list.replaceChildren(el('p', { class: 'cl-err', text: e.message })); }
    };
    now.addEventListener('click', async () => {
      now.disabled = true; status.textContent = 'Backing up...';
      try { const r = await api.post('/api/cloud/backups', {}); status.textContent = `Backed up just now (${fmtBytes(r.size)}).`; loadList(); }
      catch (e) { status.textContent = `Backup failed: ${e.message}`; } finally { now.disabled = false; }
    });
    const patch = async (body, msg) => { try { await api.patch('/api/cloud', body); s.toast(msg); } catch (e) { s.toast(e.message, 'error'); } };
    const dav = st.kind === 'webdav';
    const leave = el('button', { type: 'button', class: 'btn', text: dav ? 'Stop using this folder' : 'Disconnect from this server' });
    leave.addEventListener('click', async () => {
      if (!confirm(dav ? 'Stop backing up to this folder? Backups already there stay.' : 'Disconnect this Core from the server? Backups already there stay until you delete them or the account.')) return;
      try { await api.del('/api/cloud/link'); render(); } catch (e) { s.toast(e.message, 'error'); }
    });
    wrap.replaceChildren(el('h3', { text: 'Backups' }),
      el('p', { class: 'lead', text: dav
        ? `Backups go to the WebDAV folder ${st.url}. They are end-to-end encrypted; the newest few are kept.`
        : `Backups go to the Teknik Cloud server ${st.url.replace(/^https?:\/\//, '')} (account ${st.username}). They are end-to-end encrypted; the newest few are kept.` }),
      el('div', { class: 'cl-card' }, el('div', { class: 'panel-actions' }, now), status, usageBox),
      el('div', { class: 'cl-card' },
        el('div', { class: 'cl-row' }, el('div', {}, el('b', { text: 'Back up every day' }), el('br'), el('small', { class: 'muted', text: 'Automatically, once a day.' })),
          switchEl(st.schedule === 'daily', (v) => patch({ schedule: v ? 'daily' : 'off' }, v ? 'Daily backups on' : 'Daily backups off'), 'Back up every day')),
        el('div', { class: 'cl-row' }, el('div', {}, el('b', { text: 'Include provider API keys' }), el('br'), el('small', { class: 'muted', text: 'Off by default. Encrypted like everything else.' })),
          switchEl(st.include_secrets, (v) => patch({ include_secrets: v }, v ? 'API keys included' : 'API keys left out'), 'Include provider API keys')),
        el('div', { class: 'cl-row' }, el('div', {}, el('b', { text: 'Include files and images' }), el('br'), el('small', { class: 'muted', text: 'Uploads and Image Studio pictures. They make backups bigger.' })),
          switchEl(st.include_files, (v) => patch({ include_files: v }, v ? 'Files included' : 'Files left out'), 'Include files and images'))),
      el('div', { class: 'cl-card' }, el('h4', { text: dav ? 'Backups in the folder' : 'Backups on the server' }), list),
      el('div', { class: 'panel-actions' }, leave),
      coreFile());
    loadList();
  };
  await render();
  return wrap;
}
