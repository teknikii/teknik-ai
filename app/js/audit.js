// Activity: your security log (sign-ins, 2FA, keys, providers, tools, approvals, crew) and storage use.
// Core mode only. The server keeps 180 days and never stores secrets.
import { request } from './backend-core.js';
import { el } from './render.js';

let styled = false;
function style() {
  if (styled) return; styled = true;
  document.head.append(el('style', { text: `
.act-card { border: 1px solid var(--border); border-radius: 16px; padding: 16px; margin: 0 0 14px; background: var(--panel); }
.act-card h4 { margin: 0 0 6px; font-size: 15px; }
.act-bar { height: 8px; border-radius: 999px; background: var(--panel-2); overflow: hidden; margin: 10px 0 6px; }
.act-bar > span { display: block; height: 100%; background: var(--accent); border-radius: 999px; }
.act-bar.full > span { background: var(--danger, #f07a6b); }
.act-row { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 2px 12px; padding: 10px 0; border-top: 1px solid var(--border); }
.act-row:first-child { border-top: 0; }
.act-what { font-weight: 600; font-size: 14px; overflow-wrap: anywhere; }
.act-when { color: var(--muted); font-size: 12px; white-space: nowrap; }
.act-meta { grid-column: 1 / -1; color: var(--muted); font-size: 12px; overflow-wrap: anywhere; }
.act-row.warn .act-what { color: var(--danger, #f07a6b); }
.act-tools { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; margin: 4px 0 8px; }
.act-tools select { min-width: 0; }
` }));
}

const LABELS = {
  'auth.login': 'Signed in', 'auth.login_failed': 'Wrong password', 'auth.2fa_failed': 'Second step failed', 'auth.logout': 'Signed out',
  'security.totp_enabled': 'Authenticator app turned on', 'security.totp_disabled': 'Authenticator app turned off',
  'security.recovery_codes_regenerated': 'New recovery codes made', 'security.passkey_added': 'Passkey added',
  'security.passkey_removed': 'Passkey removed', 'security.session_revoked': 'Device signed out',
  'key.create': 'API key created', 'key.revoke': 'API key revoked',
  'provider.add': 'AI provider added', 'provider.update': 'AI provider changed', 'provider.remove': 'AI provider removed',
  'mcp.add': 'MCP server added', 'mcp.update': 'MCP server changed', 'mcp.remove': 'MCP server removed',
  'plugin.add': 'Plugin installed', 'plugin.update': 'Plugin changed', 'plugin.remove': 'Plugin removed',
  'connector.add': 'Account connected', 'connector.update': 'Connection changed', 'connector.remove': 'Account disconnected',
  'approval.decided': 'Approval answered', 'crew.hire': 'Crew member hired', 'crew.fire': 'Crew member removed',
  'settings.update': 'Settings changed', 'files.cleanup': 'Unused files deleted', 'files.quota': 'Storage quota changed',
};
const FILTERS = [['', 'Everything'], ['auth', 'Sign-ins'], ['security', 'Security'], ['key', 'API keys'], ['provider', 'AI providers'],
  ['mcp', 'MCP servers'], ['plugin', 'Plugins'], ['connector', 'Connections'], ['approval', 'Approvals'], ['crew', 'Crew'], ['settings', 'Settings'], ['files', 'Files']];
const WARN = new Set(['auth.login_failed', 'auth.2fa_failed', 'key.revoke', 'security.totp_disabled']);

const size = (n) => (n >= 1073741824 ? `${(n / 1073741824).toFixed(1)} GB` : n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
function device(ua) {
  if (!ua) return '';
  const os = /iPhone|iPad/.test(ua) ? 'iPhone' : /Android/.test(ua) ? 'Android' : /Mac OS X/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : '';
  const br = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : /curl|node|undici/i.test(ua) ? 'script' : '';
  return [br, os].filter(Boolean).join(' on ') || 'unknown device';
}
function detailText(r) {
  const d = r.details || {};
  const bits = [];
  if (d.method) bits.push(d.method);
  if (d.name) bits.push(d.name);
  if (d.decision) bits.push(d.decision + (d.tool ? ` for ${d.tool}` : ''));
  if (Array.isArray(d.fields) && d.fields.length) bits.push(`changed ${d.fields.join(', ')}`);
  if (Array.isArray(d.scopes)) bits.push(`scopes: ${d.scopes.join(', ')}`);
  if (d.count != null && r.action === 'files.cleanup') bits.push(`${d.count} files, ${size(d.bytes || 0)}`);
  return bits.join(' · ');
}

function storageCard(toast) {
  const card = el('div', { class: 'act-card' }, el('h4', { text: 'Storage' }), el('p', { class: 'muted', text: 'Loading' }));
  async function load() {
    const u = await request('GET', '/api/storage');
    const pct = u.quota ? Math.min(100, (u.used / u.quota) * 100) : 0;
    const find = el('button', { type: 'button', class: 'btn btn-sm', text: 'Find unused files' });
    const out = el('div');
    find.addEventListener('click', async () => {
      find.disabled = true;
      try {
        const d = await request('GET', '/api/storage/cleanup');
        if (!d.count) { out.replaceChildren(el('p', { class: 'muted', text: 'Nothing to clean up: every file older than 30 days is still used by a chat or project.' })); return; }
        const del = el('button', { type: 'button', class: 'btn btn-sm btn-danger', text: `Delete ${d.count} files (${size(d.bytes)})` });
        del.addEventListener('click', async () => {
          del.disabled = true;
          try { const r = await request('POST', '/api/storage/cleanup', { ids: d.files.map((f) => f.id), confirm: true }); toast(`Deleted ${r.removed} files`); load(); } catch (e) { toast(e.message); del.disabled = false; }
        });
        out.replaceChildren(el('p', { class: 'muted', text: `${d.count} files older than 30 days are not used by any chat or project.` }),
          el('ul', { class: 'muted' }, d.files.slice(0, 8).map((f) => el('li', { text: `${f.name} (${size(f.size)})` }))), del);
      } catch (e) { toast(e.message); } finally { find.disabled = false; }
    });
    card.replaceChildren(el('h4', { text: 'Storage' }),
      el('div', { class: `act-bar${pct >= 95 ? ' full' : ''}`, role: 'progressbar', 'aria-valuenow': Math.round(pct), 'aria-valuemin': 0, 'aria-valuemax': 100 }, el('span', { style: `width:${pct.toFixed(1)}%` })),
      el('p', { class: 'muted', text: `${size(u.used)} of ${size(u.quota)} used by ${u.files} files.` }),
      el('div', { class: 'act-tools' }, find), out);
  }
  load().catch((e) => card.replaceChildren(el('h4', { text: 'Storage' }), el('div', { class: 'notice', text: e.message })));
  return card;
}

export async function auditPanel(settings) {
  style();
  const toast = settings.toast || (() => {});
  const list = el('div');
  const more = el('button', { type: 'button', class: 'btn btn-sm', text: 'Show older', hidden: true });
  const filter = el('select', { class: 'input', 'aria-label': 'Show' }, FILTERS.map(([v, t]) => el('option', { value: v, text: t })));
  let before = null;

  async function load(reset) {
    if (reset) { before = null; list.replaceChildren(); }
    const q = new URLSearchParams({ limit: '50' });
    if (filter.value) q.set('action', filter.value);
    if (before) q.set('before', String(before));
    const r = await request('GET', `/api/audit?${q}`);
    if (reset && !r.data.length) list.append(el('p', { class: 'muted', text: 'Nothing here yet.' }));
    for (const row of r.data) {
      const when = new Date(row.at);
      list.append(el('div', { class: `act-row${WARN.has(row.action) ? ' warn' : ''}` },
        el('div', { class: 'act-what', text: LABELS[row.action] || row.action }),
        el('div', { class: 'act-when', title: when.toISOString(), text: when.toLocaleString() }),
        el('div', { class: 'act-meta', text: [detailText(row), row.target, device(row.user_agent), row.ip].filter(Boolean).join(' · ') })));
    }
    before = r.next_before;
    more.hidden = r.data.length < 50;
  }
  filter.addEventListener('change', () => load(true).catch((e) => toast(e.message)));
  more.addEventListener('click', () => load(false).catch((e) => toast(e.message)));
  await load(true).catch((e) => list.replaceChildren(el('div', { class: 'notice', text: e.message })));

  return el('div', { class: 'panel' },
    el('h3', { text: 'Activity' }),
    el('p', { class: 'muted', text: 'Sign-ins and security changes on your Teknik, kept for 180 days. Passwords, keys and codes are never recorded.' }),
    storageCard(toast),
    el('div', { class: 'act-card' }, el('div', { class: 'act-tools' }, filter), list, more));
}
