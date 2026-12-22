'use strict';
// Device link (contracts section 25): sign a program in by approving it in the app.
//   POST /api/device/start        (public)  {name, client, host?, scopes?} -> {device_code, user_code, verify_url, ...}
//   POST /api/device/token        (public)  {device_code}                 -> {api_key, ...} once approved
//   GET  /api/device/pending      (browser session)                       -> {data:[link]}
//   POST /api/device/:id/approve  (browser session) {scopes?, name?}
//   POST /api/device/:id/deny     (browser session)
//   GET  /api/device/here         (public)  {approve_in_app}: this Core is the Teknik app's own and the caller is on
//                                           this computer, so the app shows the request (no /link page, no password)
// Shaped like OAuth device authorization (RFC 8628). Only a sha256 of the device code is stored, and the API key is
// created when the program collects it, so an approved link that is never collected never becomes a key.
const crypto = require('crypto');
const db = require('../db');
const auth = require('../auth');
const audit = require('../audit');
const publicUrl = require('../public-url');
const { json, error, readJson } = require('../http');

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no I, O, 0, 1
const INTERVAL = 5;           // seconds between polls
const EXPIRES_IN = 600;       // 10 minutes
const WINDOW_MS = 15 * 60 * 1000;
const START_LIMIT = 10;       // starts per address per 15 minutes
const WAITING_LIMIT = 20;     // waiting links per Core
const BAD_GRANT_LIMIT = 30;   // invalid_grant answers per address per 15 minutes
const FILTER_FAILS = 5;       // wrong user_code filters in a row per session
const CLIENTS = ['cli', 'code', 'extension', 'desktop', 'other'];
const DEFAULT_SCOPES = ['chat', 'conversations', 'files', 'tools'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEVICE_CODE = /^tkd_[A-Za-z0-9_-]{43}$/;

const starts = new Map();    // ip -> [timestamps]
const badGrants = new Map(); // ip -> [timestamps]
const filterFails = new Map(); // sessionId -> {n, until}

function fail(res, status, type, message, extra) {
  json(res, status, { error: { message, type, code: status, ...(extra || {}) } });
}

// The caller's address. X-Forwarded-For only counts when the request came through a proxy this Core trusts.
function ipOf(req) {
  const sock = (req.socket && req.socket.remoteAddress) || '';
  if (publicUrl.trustedProxy(sock)) {
    const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    if (fwd) return fwd.slice(0, 64);
  }
  return sock.slice(0, 64);
}
function recent(map, key) {
  const now = Date.now();
  const list = (map.get(key) || []).filter((t) => now - t < WINDOW_MS);
  map.set(key, list);
  return list;
}
const retryAfter = (list) => Math.max(1, Math.ceil((list[0] + WINDOW_MS - Date.now()) / 1000));

function newUserCode() {
  const b = crypto.randomBytes(8);
  let s = '';
  for (let i = 0; i < 8; i++) s += ALPHABET[b[i] % ALPHABET.length];
  return `${s.slice(0, 4)}-${s.slice(4)}`;
}
// Case and dashes are ignored on input. Returns 'ABCD-EFGH' or null.
function normalizeUserCode(c) {
  const s = String(c || '').toUpperCase().replace(/[\s-]/g, '');
  if (s.length !== 8 || [...s].some((ch) => !ALPHABET.includes(ch))) return null;
  return `${s.slice(0, 4)}-${s.slice(4)}`;
}

// 1-80 printable characters, or null.
function cleanName(v) {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  if (!s || s.length > 80 || /[\u0000-\u001f\u007f-\u009f]/.test(s)) return null;
  return s;
}

// Section 17 scope list or null (full access). Throws a 400 invalid_scope.
function parseScopes(v) {
  try { return auth.normalizeScopes(v); } catch (e) { throw Object.assign(new Error(e.message), { status: 400, type: 'invalid_scope' }); }
}

function linkOut(r) {
  return {
    id: r.id, user_code: r.user_code, name: r.name, client: r.client, host: r.host,
    scopes: r.requested_scopes || null, ip: r.ip, user_agent: r.user_agent, created_at: r.created_at, expires_at: r.expires_at,
  };
}

// The Teknik desktop app runs this Core, and the request comes from this same computer (not through a proxy): the app
// shows the request itself ("Firefox wants to connect", Allow or Deny), so nobody needs the /link page or a password.
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
function approveInApp(req) {
  return !!process.env.TEKNIK_DESKTOP_SECRET && LOOPBACK.has((req.socket && req.socket.remoteAddress) || '') && !req.headers['x-forwarded-for'];
}

// What the owner reads: "Firefox wants to connect" for the browser extension (its name starts with the browser),
// else "<name> wants to connect".
function askTitle(r) {
  const m = r.client === 'extension' ? /^(Firefox|Chrome|Edge|Brave|Opera)\b/i.exec(r.name || '') : null;
  return `${m ? m[1][0].toUpperCase() + m[1].slice(1).toLowerCase() : r.name} wants to connect`;
}

// Approve, deny and the pending list need a browser session: a key, even a full one, can never mint another key here.
function sessionOnly(req, res) {
  if (req.user && req.user.via === 'session') return true;
  fail(res, 403, 'session_required', 'approve devices from the Teknik app, signed in with your password');
  return false;
}

async function sweep() {
  const r = await db.query(`DELETE FROM device_links WHERE created_at < now() - interval '1 day'`);
  return r.rowCount;
}

async function start(req, res) {
  const b = await readJson(req);
  const name = cleanName(b.name);
  if (!name) return fail(res, 400, 'invalid_request', 'name must be 1-80 printable characters');
  const client = b.client === undefined ? 'other' : b.client;
  if (!CLIENTS.includes(client)) return fail(res, 400, 'invalid_request', `client must be one of: ${CLIENTS.join(', ')}`);
  let host = null;
  if (b.host !== undefined && b.host !== null) {
    host = cleanName(b.host);
    if (!host || host.length > 120) return fail(res, 400, 'invalid_request', 'host must be up to 120 printable characters');
  }
  const scopes = b.scopes === undefined ? DEFAULT_SCOPES.slice() : parseScopes(b.scopes);

  const ip = ipOf(req);
  const mine = recent(starts, ip);
  if (mine.length >= START_LIMIT) return fail(res, 429, 'rate_limited', 'too many sign-in requests from this address, try again later', { retry_after: retryAfter(mine) });
  const waiting = await db.query(`SELECT count(*)::int AS n, min(created_at) AS oldest FROM device_links WHERE status = 'pending' AND expires_at > now()`);
  if (Number(waiting.rows[0].n) >= WAITING_LIMIT) {
    const oldest = waiting.rows[0].oldest ? Date.parse(waiting.rows[0].oldest) : Date.now();
    return fail(res, 429, 'rate_limited', 'too many devices are waiting for approval, try again later',
      { retry_after: Math.max(1, Math.ceil((oldest + EXPIRES_IN * 1000 - Date.now()) / 1000)) });
  }
  mine.push(Date.now());

  const deviceCode = `tkd_${crypto.randomBytes(32).toString('base64url')}`;
  let userCode = newUserCode();
  for (let i = 0; i < 5; i++) {
    const clash = await db.query(`SELECT 1 FROM device_links WHERE user_code = $1 AND status = 'pending' AND expires_at > now()`, [userCode]);
    if (!clash.rowCount) break;
    userCode = newUserCode();
  }
  await db.query(
    `INSERT INTO device_links (device_hash, user_code, name, client, host, requested_scopes, full_access, ip, user_agent, expires_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9, now() + interval '${EXPIRES_IN} seconds')`,
    [auth.sha256(deviceCode), userCode, name, client, host, scopes, scopes === null, ip || null,
      String(req.headers['user-agent'] || '').slice(0, 300) || null]);
  const core = publicUrl.current();
  json(res, 201, {
    device_code: deviceCode, user_code: userCode,
    verify_url: `${core}/link`, verify_url_complete: `${core}/link?code=${userCode}`,
    interval: INTERVAL, expires_in: EXPIRES_IN,
    approve_in_app: approveInApp(req),
  });
}

async function token(req, res) {
  const ip = ipOf(req);
  const bad = recent(badGrants, ip);
  if (bad.length >= BAD_GRANT_LIMIT) return fail(res, 429, 'rate_limited', 'too many wrong device codes from this address, try again later', { retry_after: retryAfter(bad) });
  const invalid = () => { bad.push(Date.now()); return fail(res, 400, 'invalid_grant', 'unknown, malformed or already used device code'); };
  const b = await readJson(req);
  const code = typeof b.device_code === 'string' ? b.device_code : '';
  if (!DEVICE_CODE.test(code)) return invalid();
  const hash = auth.sha256(code);
  const r = await db.query(
    `SELECT id, status, client, (expires_at <= now()) AS expired, extract(epoch FROM (now() - last_poll_at)) AS since_poll
     FROM device_links WHERE device_hash = $1`, [hash]);
  if (!r.rowCount) return invalid();
  const link = r.rows[0];
  if (link.status === 'delivered') return invalid();
  if (link.status === 'denied') return fail(res, 403, 'access_denied', 'the owner denied this device');
  if (link.status === 'expired' || link.expired) {
    if (link.status !== 'expired') await db.query(`UPDATE device_links SET status = 'expired' WHERE id = $1 AND status IN ('pending','approved')`, [link.id]);
    return fail(res, 410, 'expired_token', 'this sign-in request expired, start again');
  }
  if (link.status === 'pending') {
    await db.query('UPDATE device_links SET last_poll_at = now() WHERE id = $1', [link.id]);
    if (link.since_poll !== null && Number(link.since_poll) < INTERVAL - 0.5) return fail(res, 429, 'slow_down', `poll at most every ${INTERVAL} seconds`);
    return fail(res, 400, 'authorization_pending', 'waiting for approval in the Teknik app');
  }

  // Approved: move to delivered and create the key in one transaction, so only one caller ever gets a key.
  const c = await db.pool.connect();
  let out;
  try {
    await c.query('BEGIN');
    const claim = await c.query(
      `UPDATE device_links SET status = 'delivered', last_poll_at = now()
       WHERE id = $1 AND status = 'approved' AND expires_at > now()
       RETURNING id, user_id, name, client, granted_scopes`, [link.id]);
    if (!claim.rowCount) { await c.query('ROLLBACK'); return invalid(); }
    const row = claim.rows[0];
    const key = await auth.insertApiKey(c, row.user_id, row.name, row.granted_scopes);
    await c.query('UPDATE device_links SET key_id = $2 WHERE id = $1', [row.id, key.id]);
    const u = await c.query('SELECT name FROM users WHERE id = $1', [row.user_id]);
    await c.query('COMMIT');
    out = { row, key, userName: u.rows[0] ? u.rows[0].name : null };
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally { c.release(); }
  const { row, key, userName } = out;
  audit.record(req, 'key.create', { target: `key:${key.id}`, user: { userId: row.user_id, via: 'device_link' },
    details: { name: row.name, scopes: row.granted_scopes || null, via: 'device_link', link_id: row.id, client: row.client } });
  json(res, 200, {
    api_key: key.key, key_id: key.id, name: row.name, scopes: row.granted_scopes || null,
    core: publicUrl.current(), user: { name: userName },
  });
}

async function pending(req, res, params, url) {
  if (!sessionOnly(req, res)) return;
  const sid = String(req.user.sessionId || req.user.userId);
  const lock = filterFails.get(sid);
  if (lock && lock.until > Date.now()) return fail(res, 429, 'rate_limited', 'too many wrong codes, wait 15 minutes', { retry_after: Math.ceil((lock.until - Date.now()) / 1000) });
  const raw = url.searchParams.get('user_code');
  let code = null;
  if (raw !== null && raw !== '') {
    code = normalizeUserCode(raw);
    if (!code) return noteFilterFail(sid, res);
  }
  const r = await db.query(
    `SELECT * FROM device_links WHERE status = 'pending' AND expires_at > now() AND created_at > now() - interval '10 minutes'
       AND ($1::text IS NULL OR user_code = $1) ORDER BY created_at DESC LIMIT 50`, [code]);
  if (code) {
    if (!r.rowCount) return noteFilterFail(sid, res);
    filterFails.delete(sid);
  }
  json(res, 200, { data: r.rows.map(linkOut) });
}
function noteFilterFail(sid, res) {
  const f = filterFails.get(sid) || { n: 0, until: 0 };
  if (f.until && f.until <= Date.now()) { f.n = 0; f.until = 0; }
  f.n += 1;
  if (f.n >= FILTER_FAILS) { f.n = 0; f.until = Date.now() + WINDOW_MS; }
  filterFails.set(sid, f);
  // A wrong code is not an error for the page: it simply has nothing waiting under that code.
  return json(res, 200, { data: [] });
}

// Loads the link for a decision. Returns the row, or {status, error} for 404 / 409 / 410.
async function decidable(c, id) {
  const no = (status, type, message) => ({ status, error: { type, message } });
  if (!UUID.test(id)) return no(404, 'not_found', 'no such device link');
  const r = await c.query(`SELECT *, (expires_at <= now()) AS expired FROM device_links WHERE id = $1 FOR UPDATE`, [id]);
  if (!r.rowCount) return no(404, 'not_found', 'no such device link');
  const row = r.rows[0];
  if (row.status === 'expired' || (row.status === 'pending' && row.expired)) return no(410, 'expired_token', 'this sign-in request expired');
  if (row.status !== 'pending') return no(409, 'already_decided', `this device link was already ${row.status === 'delivered' ? 'approved' : row.status}`);
  return row;
}

async function decide(req, res, id, approve) {
  if (!sessionOnly(req, res)) return;
  const b = approve ? await readJson(req) : {};
  const out = await decideLink(req, id, approve, b);
  if (out.error) return fail(res, out.status, out.error.type, out.error.message);
  return json(res, 200, out.body);
}

// Approve (with the scopes the program asked for unless b.scopes narrows them) or deny one waiting link, for a browser
// session. Returns {body} or {status, error: {type, message}}. Also used by the approvals inbox (core/api/approvals.js).
async function decideLink(req, id, approve, b = {}) {
  const no = (status, type, message) => ({ status, error: { type, message } });
  if (!req.user || req.user.via !== 'session') return no(403, 'session_required', 'approve devices from the Teknik app, signed in with your password');
  let name = null;
  if (approve && b.name !== undefined) {
    name = cleanName(b.name);
    if (!name) return no(400, 'invalid_request', 'name must be 1-80 printable characters');
  }
  let wanted;
  if (approve && b.scopes !== undefined) { try { wanted = parseScopes(b.scopes); } catch (e) { return no(400, 'invalid_scope', e.message); } }
  const c = await db.pool.connect();
  let row; let granted = null;
  try {
    await c.query('BEGIN');
    row = await decidable(c, id);
    if (row.error) { await c.query('ROLLBACK'); return row; }
    if (approve) {
      const asked = row.requested_scopes; // null = full access
      granted = wanted === undefined ? asked : wanted;
      if (asked && granted === null) { await c.query('ROLLBACK'); return no(400, 'invalid_scope', 'this device did not ask for full access'); }
      if (asked && granted.some((s) => !asked.includes(s))) {
        await c.query('ROLLBACK');
        return no(400, 'invalid_scope', `only the scopes the device asked for can be given: ${asked.join(', ')}`);
      }
      await c.query(
        `UPDATE device_links SET status = 'approved', user_id = $2, granted_scopes = $3, name = coalesce($4, name), decided_at = now() WHERE id = $1`,
        [row.id, req.user.userId, granted, name]);
    } else {
      await c.query(`UPDATE device_links SET status = 'denied', user_id = $2, decided_at = now() WHERE id = $1`, [row.id, req.user.userId]);
    }
    await c.query('COMMIT');
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally { c.release(); }
  const finalName = name || row.name;
  if (approve) {
    audit.event(req, 'device.approve', `device:${row.id}`, { name: finalName, client: row.client, scopes: granted });
    return { body: { id: row.id, status: 'approved', name: finalName, scopes: granted } };
  }
  audit.event(req, 'device.deny', `device:${row.id}`, { name: row.name, client: row.client });
  return { body: { id: row.id, status: 'denied' } };
}

// Waiting links for the approvals inbox ("Waiting for you") and the app's "Firefox wants to connect" sheet. Only for a
// browser session, like the pending list.
async function waitingItems(req) {
  if (!req.user || req.user.via !== 'session') return [];
  const r = await db.query(
    `SELECT * FROM device_links WHERE status = 'pending' AND expires_at > now() AND created_at > now() - interval '10 minutes' ORDER BY created_at LIMIT 20`);
  return r.rows.map((l) => {
    const x = linkOut(l);
    return {
      id: `device:${x.id}`, kind: 'device', tool: null, title: askTitle(l),
      arguments: { code: x.user_code, program: x.name, client: x.client, computer: x.host, address: x.ip, scopes: x.scopes },
      code: x.user_code, client: x.client, name: x.name, scopes: x.scopes,
      conversation_id: null, call_id: null, task_id: null, computer: x.host || null, member: null, live: true,
      created_at: new Date(x.created_at).toISOString(), expires_at: new Date(x.expires_at).toISOString(),
      decisions: ['once', 'refuse'],
      // here: a program on this same computer asked the Teknik app's own Core, so the app pops the sheet up
      // ("Firefox wants to connect"). Anything else waits in the list and on /link.
      here: !!process.env.TEKNIK_DESKTOP_SECRET && LOOPBACK.has(String(l.ip || '')),
    };
  });
}

let timer = null;
function startSweep() {
  if (timer || process.env.NODE_ENV === 'test') return;
  timer = setInterval(() => sweep().catch((e) => console.error('[device] sweep', e.message)), 3600 * 1000);
  timer.unref();
}

function register(router) {
  router.add('POST', '/api/device/start', start, { public: true });
  router.add('POST', '/api/device/token', token, { public: true });
  router.add('GET', '/api/device/pending', pending, { scope: null });
  router.add('POST', '/api/device/:id/approve', (req, res, { id }) => decide(req, res, id, true), { scope: null });
  router.add('POST', '/api/device/:id/deny', (req, res, { id }) => decide(req, res, id, false), { scope: null });
  // Public: whether a sign-in here is approved in the Teknik app on this computer (the /link page then says so instead
  // of asking for a password the owner never set).
  router.add('GET', '/api/device/here', (req, res) => json(res, 200, { approve_in_app: approveInApp(req) }), { public: true });
  startSweep();
}

module.exports = { register, sweep, normalizeUserCode, decideLink, waitingItems, approveInApp, _reset() { starts.clear(); badGrants.clear(); filterFails.clear(); } };
