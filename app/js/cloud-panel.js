// Teknik Cloud in Settings:
//   "Teknik Cloud" tab (your own AI mode): sync this browser's chats, projects, memories and settings.
//   "Backups" tab (Teknik Core): encrypted backups of this Core, daily or by hand, and restore.
// Both are end-to-end encrypted with a sync passphrase that never leaves the device (or the Core).
import { api } from './api.js';
import { el } from './render.js';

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
  return el('div', {}, el('div', { class: 'cl-meter', role: 'meter', 'aria-valuemin': '0', 'aria-valuemax': String(quota), 'aria-valuenow': String(used), 'aria-label': 'Teknik Cloud space used' }, el('span', { style: `width:${pct}%` })),
    el('small', { class: 'muted', text: `${fmtBytes(used)} of ${fmtBytes(quota)} used` }));
}

const PASS_WARNING = 'Your sync passphrase encrypts everything before it leaves this device. Teknik never sees it and cannot reset it: if you lose it, your Cloud data cannot be recovered by anyone. Write it down somewhere safe.';

// Sign in / create account form, shared by both tabs. submit({url, username, password, passphrase, create}).
function accountForm({ defaultUrl, submit, intro }) {
  let create = true;
  const url = el('input', { class: 'input', id: 'cl-url', value: defaultUrl, 'aria-label': 'Cloud address', autocomplete: 'off' });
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
    if (pp.value.length < 8) { err.textContent = 'Use a sync passphrase of at least 8 characters (longer is better).'; err.hidden = false; return; }
    go.disabled = true; note.hidden = false;
    note.textContent = create ? 'Creating your account (a short check that you are not a bot, then setting up your key)...' : 'Signing in and unlocking...';
    try { await submit({ url: url.value.trim(), username: user.value.trim(), password: pw.value, passphrase: pp.value, create }); }
    catch (e) { err.textContent = e.message; err.hidden = false; }
    finally { go.disabled = false; note.hidden = true; pw.value = ''; }
  });
  const adv = el('details', {}, el('summary', { text: 'Use another Teknik Cloud (self-hosted)' }), el('label', { class: 'field' }, el('span', { text: 'Cloud address' }), url));
  return el('div', { class: 'cl-card' },
    intro,
    el('div', { class: 'cl-tabs' }, tCreate, tSign),
    el('div', { class: 'cl-grid' },
      el('label', { class: 'field' }, el('span', { text: 'Username' }), user),
      el('label', { class: 'field' }, el('span', { text: 'Password (to sign in)' }), pw),
      el('label', { class: 'field' }, el('span', { text: 'Sync passphrase (to encrypt)' }), pp,
        el('span', { class: 'hint', text: 'Different from your password. Every device you connect needs the same passphrase.' })),
      pp2Field, adv),
    el('div', { class: 'cl-warn', text: PASS_WARNING }),
    el('div', { class: 'panel-actions' }, go), note, err);
}

const ABOUT = 'Teknik Cloud is free sync and backup for Teknik. It is end-to-end encrypted: it stores only scrambled data it cannot read, and it never touches your AI. Each account gets 100 MB.';

/* ---------- own-AI mode: sync this browser ---------- */
export async function cloudPanel(s) {
  style();
  const sync = await import('./cloud-sync.js');
  const wrap = el('div', { class: 'panel' });
  const render = async () => {
    const c = sync.loadCloud();
    if (!c) {
      wrap.replaceChildren(el('h3', { text: 'Teknik Cloud' }),
        el('p', { class: 'lead', text: ABOUT }),
        accountForm({ defaultUrl: sync.DEFAULT_URL, intro: el('p', { text: 'Sync this browser\'s chats, projects, memories and settings with your other devices.' }),
          submit: async (b) => {
            await sync.connect(b);
            s.toast(b.create ? 'Teknik Cloud account created' : 'Connected to Teknik Cloud');
            try { await sync.syncNow(); s.onLocalChanged(); } catch (e) { s.toast(e.message, 'error'); }
            sync.startAuto({ onSynced: () => s.onLocalChanged() });
            await render();
          } }));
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
      usageBox.replaceChildren(meter(u.used, u.quota), ...(u.server && u.server.full ? [el('p', { class: 'cl-err', text: 'Teknik Cloud is full right now, so uploads are paused. Your data is safe.' })] : []));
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
      if (!confirm('Stop syncing this browser? Your chats stay here and in Teknik Cloud.')) return;
      await sync.disconnect(); s.toast('Disconnected from Teknik Cloud'); render();
    });
    const del = el('button', { type: 'button', class: 'btn btn-danger', text: 'Delete my Cloud account' });
    del.addEventListener('click', async () => {
      const pw = prompt('Delete your Teknik Cloud account and everything stored in it? Your chats in this browser are kept. Type your Cloud password to confirm.');
      if (!pw) return;
      try { await client.deleteAccount(pw); await sync.disconnect({ signOut: false }); s.toast('Teknik Cloud account deleted'); render(); } catch (e) { s.toast(e.message, 'error'); }
    });
    wrap.replaceChildren(el('h3', { text: 'Teknik Cloud' }),
      el('p', { class: 'lead', text: `Signed in as ${c.username} at ${c.url.replace(/^https?:\/\//, '')}. Chats, projects, memories and settings sync end-to-end encrypted.` }),
      el('div', { class: 'cl-card' }, el('div', { class: 'panel-actions' }, now), status, usageBox),
      el('div', { class: 'cl-card' },
        el('div', { class: 'cl-row' }, el('div', {}, el('b', { text: 'Sync automatically' }), el('br'), el('small', { class: 'muted', text: 'When the app opens and every few minutes while it is open.' })),
          switchEl(c.auto, (v) => { sync.setAuto(v); s.toast(v ? 'Auto-sync on' : 'Auto-sync off'); }, 'Sync automatically')),
        el('div', { class: 'cl-row' }, el('div', {}, el('b', { text: 'Sync API keys' }), el('br'), el('small', { class: 'muted', text: 'Off: each browser keeps its own provider keys. On: keys are synced too (still end-to-end encrypted).' })),
          switchEl(c.syncKeys, (v) => { sync.setSyncKeys(v); s.toast(v ? 'API keys will sync' : 'API keys stay in each browser'); }, 'Sync API keys'))),
      el('div', { class: 'cl-card' }, el('h4', { text: 'Devices signed in' }), devices),
      el('div', { class: 'panel-actions' }, leave, del));
    refreshUsage(); refreshDevices();
  };
  await render();
  return wrap;
}

/* ---------- Teknik Core: backups ---------- */
export async function backupsPanel(s) {
  style();
  const wrap = el('div', { class: 'panel' });
  const render = async () => {
    const st = await api.get('/api/cloud');
    if (!st.linked) {
      wrap.replaceChildren(el('h3', { text: 'Backups' }),
        el('p', { class: 'lead', text: 'Back up this Teknik Core to Teknik Cloud: chats, memory, projects, Crew, schedules and settings. ' + ABOUT }),
        accountForm({ defaultUrl: st.default_url, intro: el('p', { text: 'Connect a Teknik Cloud account. Backups are encrypted on this Core before they are sent.' }),
          submit: async (b) => {
            await api.post('/api/cloud/link', b);
            s.toast(b.create ? 'Teknik Cloud account created' : 'Connected to Teknik Cloud');
            await render();
          } }));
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
    const leave = el('button', { type: 'button', class: 'btn', text: 'Disconnect Teknik Cloud' });
    leave.addEventListener('click', async () => {
      if (!confirm('Disconnect this Core from Teknik Cloud? Backups already there stay until you delete them or the account.')) return;
      try { await api.del('/api/cloud/link'); render(); } catch (e) { s.toast(e.message, 'error'); }
    });
    wrap.replaceChildren(el('h3', { text: 'Backups' }),
      el('p', { class: 'lead', text: `Teknik Cloud account ${st.username} at ${st.url.replace(/^https?:\/\//, '')}. Backups are end-to-end encrypted; the newest few are kept.` }),
      el('div', { class: 'cl-card' }, el('div', { class: 'panel-actions' }, now), status, usageBox),
      el('div', { class: 'cl-card' },
        el('div', { class: 'cl-row' }, el('div', {}, el('b', { text: 'Back up every day' }), el('br'), el('small', { class: 'muted', text: 'Automatically, once a day.' })),
          switchEl(st.schedule === 'daily', (v) => patch({ schedule: v ? 'daily' : 'off' }, v ? 'Daily backups on' : 'Daily backups off'), 'Back up every day')),
        el('div', { class: 'cl-row' }, el('div', {}, el('b', { text: 'Include provider API keys' }), el('br'), el('small', { class: 'muted', text: 'Off by default. Encrypted like everything else.' })),
          switchEl(st.include_secrets, (v) => patch({ include_secrets: v }, v ? 'API keys included' : 'API keys left out'), 'Include provider API keys')),
        el('div', { class: 'cl-row' }, el('div', {}, el('b', { text: 'Include files and images' }), el('br'), el('small', { class: 'muted', text: 'Uploads and Image Studio pictures. They count toward your space.' })),
          switchEl(st.include_files, (v) => patch({ include_files: v }, v ? 'Files included' : 'Files left out'), 'Include files and images'))),
      el('div', { class: 'cl-card' }, el('h4', { text: 'Backups in Teknik Cloud' }), list),
      el('div', { class: 'panel-actions' }, leave));
    loadList();
  };
  await render();
  return wrap;
}
