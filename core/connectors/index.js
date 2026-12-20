'use strict';
// Connector accounts: email + calendar for a user, with one driver per provider.
// Secrets (passwords, OAuth tokens) are encrypted with core/secrets.js and never leave the server.
const db = require('../db');
const secrets = require('../secrets');

const DRIVERS = { imap: () => require('./imapmail'), google: () => require('./google'), microsoft: () => require('./microsoft') };
const driver = (row) => DRIVERS[row.provider]();

const DEFAULT_WATCH = { enabled: false, interval_min: 5, notify: 'important', vip: [], keywords: [], events_ahead_min: 30, max_per_hour: 12, crew_member_id: null };

function capabilities(row) {
  if (row.provider !== 'imap') return ['mail', 'calendar'];
  const caps = [];
  if (row.config.imap && row.config.imap.host) caps.push('mail');
  if (row.config.caldav && row.config.caldav.url) caps.push('calendar');
  return caps;
}

// What the API returns: no secret, ever.
function publicView(row) {
  const cfg = row.config || {};
  return {
    id: Number(row.id), provider: row.provider, label: row.label, email: row.email, capabilities: capabilities(row),
    settings: row.provider === 'imap' ? {
      username: cfg.username || row.email,
      imap: cfg.imap || null, smtp: cfg.smtp || null,
      caldav: cfg.caldav ? { url: cfg.caldav.url, username: cfg.caldav.username || null } : null,
    } : {},
    watch: { ...DEFAULT_WATCH, ...(row.watch || {}) },
    status: row.status, last_error: row.last_error, last_checked_at: row.last_checked_at, next_check_at: row.next_check_at,
    created_at: row.created_at, updated_at: row.updated_at || null,
  };
}

async function list(userId) {
  const r = await db.query('SELECT * FROM connector_accounts WHERE user_id = $1 ORDER BY id', [userId]);
  return r.rows;
}

async function get(userId, id) {
  const r = await db.query('SELECT * FROM connector_accounts WHERE id = $1 AND user_id = $2', [Number(id) || 0, userId]);
  return r.rows[0] || null;
}

// Pick the account for a tool call: by id or email, else the first one with the capability.
async function pick(userId, cap, which) {
  const rows = (await list(userId)).filter((r) => capabilities(r).includes(cap));
  if (!rows.length) throw Object.assign(new Error(cap === 'mail' ? 'No email account is connected. Add one in Settings > Connections.' : 'No calendar is connected. Add one in Settings > Connections.'), { status: 404 });
  if (which != null && which !== '') {
    const w = String(which).toLowerCase();
    const hit = rows.find((r) => String(r.id) === w || r.email === w || r.label.toLowerCase() === w);
    if (!hit) throw Object.assign(new Error(`No connected account matches "${which}". Connected: ${rows.map((r) => r.email).join(', ')}`), { status: 404 });
    return hit;
  }
  return rows[0];
}

const hostOk = (h) => typeof h === 'string' && /^[a-z0-9.-]+$/i.test(h) && h.length < 254;
const portOk = (p) => p == null || p === '' || (Number.isInteger(Number(p)) && Number(p) > 0 && Number(p) < 65536);

// Validate the IMAP account form into {config, secret}.
function imapInput(b, prev = {}) {
  const email = String(b.email || prev.email || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+$/.test(email)) throw Object.assign(new Error('a valid email address is needed'), { status: 400 });
  const cfg = { username: String(b.username || '').trim() || email };
  if (b.imap_host || (prev.config && prev.config.imap)) {
    const host = String(b.imap_host || prev.config.imap.host).trim();
    if (!hostOk(host) || !portOk(b.imap_port)) throw Object.assign(new Error('IMAP host or port is not valid'), { status: 400 });
    cfg.imap = { host, port: Number(b.imap_port) || ((prev.config && prev.config.imap && prev.config.imap.port) || 993), secure: b.imap_secure != null ? !!b.imap_secure : true };
  }
  if (b.smtp_host || (prev.config && prev.config.smtp)) {
    const host = String(b.smtp_host || prev.config.smtp.host).trim();
    if (!hostOk(host) || !portOk(b.smtp_port)) throw Object.assign(new Error('SMTP host or port is not valid'), { status: 400 });
    const port = Number(b.smtp_port) || ((prev.config && prev.config.smtp && prev.config.smtp.port) || 465);
    cfg.smtp = { host, port, secure: b.smtp_secure != null ? !!b.smtp_secure : port === 465 };
  }
  if (b.caldav_url || (prev.config && prev.config.caldav)) {
    const url = String(b.caldav_url || prev.config.caldav.url).trim();
    let u; try { u = new URL(url); } catch { throw Object.assign(new Error('the calendar (CalDAV) address is not a valid URL'), { status: 400 }); }
    if (!['https:', 'http:'].includes(u.protocol)) throw Object.assign(new Error('the calendar address must start with https://'), { status: 400 });
    cfg.caldav = { url, username: String(b.caldav_username || '').trim() || null };
  }
  if (!cfg.imap && !cfg.caldav) throw Object.assign(new Error('add an IMAP server, a calendar (CalDAV) address, or both'), { status: 400 });
  const prevSecret = prev.secret ? JSON.parse(secrets.decrypt(prev.secret) || '{}') : {};
  const secret = { password: b.password != null && b.password !== '' ? String(b.password) : prevSecret.password, caldav_password: b.caldav_password ? String(b.caldav_password) : prevSecret.caldav_password };
  if (!secret.password && !secret.caldav_password) throw Object.assign(new Error('a password (an app password is best) is needed'), { status: 400 });
  return { email, config: cfg, secret };
}

async function createImap(userId, b, { verify = true } = {}) {
  const { email, config, secret } = imapInput(b);
  const row = { provider: 'imap', email, config, secret: secrets.encrypt(JSON.stringify(secret)), label: String(b.label || email).slice(0, 80) };
  if (verify) {
    const d = DRIVERS.imap();
    try {
      if (config.imap) await d.mail.verify(row);
      if (config.caldav) await d.cal.verify(row);
    } catch (e) { throw Object.assign(new Error(`Could not connect: ${e.message}`), { status: 400 }); }
  }
  const r = await db.query(
    'INSERT INTO connector_accounts (user_id, provider, label, email, config, secret, watch) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *',
    [userId, 'imap', row.label, email, config, row.secret, DEFAULT_WATCH]);
  return r.rows[0];
}

function cleanWatch(w, prev = {}) {
  const out = { ...DEFAULT_WATCH, ...prev };
  if (!w || typeof w !== 'object') return out;
  if ('enabled' in w) out.enabled = !!w.enabled;
  if ('interval_min' in w) out.interval_min = Math.min(Math.max(Number(w.interval_min) || 5, 1), 240);
  if ('notify' in w) out.notify = ['important', 'all', 'none'].includes(w.notify) ? w.notify : 'important';
  const strList = (v, max, len) => (Array.isArray(v) ? v : String(v || '').split(/[,\n]/)).map((x) => String(x).trim().toLowerCase()).filter(Boolean).slice(0, max).map((x) => x.slice(0, len));
  if ('vip' in w) out.vip = strList(w.vip, 100, 200);
  if ('keywords' in w) out.keywords = strList(w.keywords, 50, 80);
  if ('events_ahead_min' in w) out.events_ahead_min = Math.min(Math.max(Number(w.events_ahead_min) || 0, 0), 24 * 60);
  if ('max_per_hour' in w) out.max_per_hour = Math.min(Math.max(Number(w.max_per_hour) || 12, 1), 120);
  if ('crew_member_id' in w) out.crew_member_id = w.crew_member_id == null || w.crew_member_id === '' ? null : String(w.crew_member_id).slice(0, 64);
  return out;
}

async function update(userId, id, b) {
  const row = await get(userId, id);
  if (!row) return null;
  let { label } = row; let { config } = row; let { secret } = row; let { email } = row;
  if (typeof b.label === 'string' && b.label.trim()) label = b.label.trim().slice(0, 80);
  if (row.provider === 'imap' && (b.password || b.caldav_password || b.imap_host || b.smtp_host || b.caldav_url || b.username)) {
    const v = imapInput({ ...b, email: b.email || row.email }, row);
    config = v.config; secret = secrets.encrypt(JSON.stringify(v.secret)); email = v.email;
  }
  const watch = 'watch' in b ? cleanWatch(b.watch, row.watch) : row.watch;
  const r = await db.query(
    `UPDATE connector_accounts SET label = $3, config = $4, secret = $5, email = $6, watch = $7, updated_at = now(),
       next_check_at = CASE WHEN $8::boolean THEN now() ELSE next_check_at END
     WHERE id = $1 AND user_id = $2 RETURNING *`,
    [row.id, userId, label, config, secret, email, watch, !!(watch && watch.enabled && !(row.watch || {}).enabled)]);
  return r.rows[0];
}

async function remove(userId, id) {
  const r = await db.query('DELETE FROM connector_accounts WHERE id = $1 AND user_id = $2', [Number(id) || 0, userId]);
  return r.rowCount > 0;
}

module.exports = { driver, capabilities, publicView, list, get, pick, createImap, update, remove, cleanWatch, DEFAULT_WATCH };
