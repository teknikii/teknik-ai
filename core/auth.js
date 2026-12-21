'use strict';
// API keys (tk_...) for apps and node tokens (tn_...) for compute nodes.
// Only SHA-256 hashes are stored; the full secret is shown once when created.
const crypto = require('crypto');
const db = require('./db');

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const newSecret = (kind) => `${kind}_${crypto.randomBytes(32).toString('base64url')}`;

async function ensureUser(name) {
  const r = await db.query(
    `INSERT INTO users (name) VALUES ($1) ON CONFLICT (name) DO UPDATE SET name = EXCLUDED.name RETURNING id, name`,
    [name]);
  return r.rows[0];
}

// ---------- API key scopes ----------
// A key with scopes NULL has full access (all keys made before scopes existed).
// Web sessions always have full access. Routes map to one scope by path (scopeFor);
// a route may override with opts.scope (a scope, or an array meaning "any one of these"),
// or opts.scope = null for "any signed-in caller".
const SCOPES = {
  chat: 'Talk to models: /v1 (OpenAI-compatible) and voice',
  conversations: 'Chats, projects, memories and schedules',
  files: 'Upload and read files, and make images in the Image Studio',
  tools: 'Run tools directly, manage MCP servers and plugins',
  crew: 'Crew members, their chats, routines and tasks',
  connectors: 'Email and calendar accounts, push notifications',
  engines: 'Manage the models on your computers (owner only)',
  computers: 'Browse, edit and run commands in folders on your computers (owner only)',
  admin: 'Settings, providers, API keys and anything not listed above',
};
const SCOPE_BY_PREFIX = [
  [/^\/v1\//, 'chat'], [/^\/api\/audio(\/|$)/, 'chat'],
  [/^\/api\/(conversations|projects|memories|schedules)(\/|$)/, 'conversations'],
  [/^\/api\/(files|images)(\/|$)/, 'files'],
  [/^\/api\/(tools|mcp|plugins)(\/|$)/, 'tools'],
  [/^\/api\/crew(\/|$)/, 'crew'],
  [/^\/api\/(connectors|push)(\/|$)/, 'connectors'],
  [/^\/api\/engines(\/|$)/, 'engines'],
  [/^\/api\/computers(\/|$)/, 'computers'], // contracts 31, 34, 36 (GET /api/computers also takes conversations)
  [/^\/api\/live(\/|$)/, 'conversations'], // contract 35
  [/^\/api\/(me|status)$/, null],
];
function scopeFor(pathname) {
  for (const [re, scope] of SCOPE_BY_PREFIX) if (re.test(pathname)) return scope;
  return 'admin'; // default-deny: anything new needs admin until it is mapped
}
function normalizeScopes(list) {
  if (list === undefined || list === null) return null;
  if (!Array.isArray(list)) throw Object.assign(new Error('scopes must be an array'), { status: 400 });
  const out = [...new Set(list.map(String))];
  const bad = out.filter((x) => !SCOPES[x]);
  if (bad.length) throw Object.assign(new Error(`unknown scope: ${bad.join(', ')} (valid: ${Object.keys(SCOPES).join(', ')})`), { status: 400 });
  if (!out.length) throw Object.assign(new Error('pick at least one scope'), { status: 400 });
  return out.sort();
}
function hasScope(user, scope) {
  if (!scope || !user || user.via !== 'key' || !user.scopes) return true;
  if (Array.isArray(scope)) return scope.some((x) => user.scopes.includes(x));
  return user.scopes.includes(scope);
}

async function createApiKey(userName, keyName, scopes = null) {
  const user = await ensureUser(userName);
  return (await insertApiKey(db, user.id, keyName, scopes)).key;
}

// Same as createApiKey for a known user id, on any client (a transaction's client works). Returns {id, key}.
// expiresAt (a Date): the key stops working then (contracts section 36, migration 020); none = it never ends.
async function insertApiKey(client, userId, keyName, scopes = null, { expiresAt = null } = {}) {
  const secret = newSecret('tk');
  const r = expiresAt
    ? await client.query('INSERT INTO api_keys (user_id, name, prefix, hash, scopes, expires_at) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id',
      [userId, keyName, secret.slice(0, 10), sha256(secret), normalizeScopes(scopes), new Date(expiresAt)])
    : await client.query('INSERT INTO api_keys (user_id, name, prefix, hash, scopes) VALUES ($1,$2,$3,$4,$5) RETURNING id',
      [userId, keyName, secret.slice(0, 10), sha256(secret), normalizeScopes(scopes)]);
  return { id: r.rows[0].id, key: secret };
}

// The Core's owner (TEKNIK_OWNER, default 'owner'): computers made on the command line belong to them.
const ownerName = () => process.env.TEKNIK_OWNER || 'owner';

// A token for a computer that joins this Core. userId: whose computer it is (contracts section 31); the owner when
// not given (the command line, this computer in the desktop Core).
async function createNodeToken(name, userId = null) {
  name = require('./computer-name').safeComputerName(name); // contracts section 31: every route checks the name
  const secret = newSecret('tn');
  const uid = userId || (await ensureUser(ownerName())).id;
  await db.query('INSERT INTO node_tokens (name, prefix, hash, user_id) VALUES ($1,$2,$3,$4)',
    [name, secret.slice(0, 10), sha256(secret), uid]);
  return secret;
}

function bearer(req) {
  const h = req.headers.authorization || '';
  const m = h.match(/^Bearer\s+(\S+)$/i);
  if (m) return m[1];
  // Some OpenAI-style clients send x-api-key instead.
  return req.headers['x-api-key'] || null;
}

// Returns {userId, keyId, userName} or null.
async function checkApiKey(req) {
  const token = bearer(req);
  if (!token || !token.startsWith('tk_')) return null;
  const r = await db.query(
    `UPDATE api_keys k SET last_used_at = now() FROM users u
     WHERE k.hash = $1 AND k.revoked_at IS NULL AND (k.expires_at IS NULL OR k.expires_at > now()) AND u.id = k.user_id
     RETURNING k.id AS key_id, k.scopes, u.id AS user_id, u.name AS user_name`, [sha256(token)]);
  if (!r.rowCount) return null;
  const row = r.rows[0];
  return { keyId: row.key_id, userId: row.user_id, userName: row.user_name, scopes: row.scopes || null };
}

async function checkNodeToken(req) {
  const token = bearer(req);
  if (!token || !token.startsWith('tn_')) return null;
  const r = await db.query(
    `UPDATE node_tokens SET last_seen_at = now(), user_id = COALESCE(user_id, (SELECT id FROM users WHERE name = $2))
      WHERE hash = $1 AND revoked_at IS NULL RETURNING id, name, user_id`,
    [sha256(token), ownerName()]);
  // {id, name, user_id}: user_id is whose computer this is (an old token with none belongs to the owner).
  return r.rowCount ? r.rows[0] : null;
}

// ---------- instant revocation ----------
// Migration 010 fires pg_notify('teknik_revoke', {kind:'node'|'key', id}) when a node token or API key is
// revoked or deleted, from any process (the web app, the CLI, psql). One dedicated connection listens.
const revokeHandlers = { node: new Set(), key: new Set() };
const keyStreams = new Map(); // keyId -> Set(res) of requests still open on that key (SSE streams)
let revokeClient = null; let revokeRetry = null;

function onRevoke(kind, fn) { revokeHandlers[kind].add(fn); return () => revokeHandlers[kind].delete(fn); }
function emitRevoke(kind, id) {
  for (const fn of revokeHandlers[kind] || []) { try { fn(Number(id)); } catch (e) { console.error('[auth] revoke handler', e.message); } }
}

// Long requests made with an API key (streams) are closed the moment that key is revoked.
function trackKeyRequest(keyId, res) {
  keyId = Number(keyId);
  if (!keyId) return;
  const set = keyStreams.get(keyId) || keyStreams.set(keyId, new Set()).get(keyId);
  set.add(res);
  res.on('close', () => { set.delete(res); if (!set.size) keyStreams.delete(keyId); });
}
onRevoke('key', (id) => {
  const set = keyStreams.get(id);
  if (!set) return;
  for (const res of set) { try { res.destroy(); } catch { /* gone */ } }
  keyStreams.delete(id);
});

function startRevokeListener() {
  if (revokeClient || process.env.TEKNIK_NO_REVOKE_LISTENER) return;
  if (db.kind === 'pglite') {
    // Embedded database: notifications arrive on the same in-process connection.
    revokeClient = { end: async () => {} };
    db.pool.listen('teknik_revoke', (payload) => {
      let p; try { p = JSON.parse(payload); } catch { return; }
      if (p && (p.kind === 'node' || p.kind === 'key')) emitRevoke(p.kind, p.id);
    }).then((unsub) => { revokeClient = { end: async () => { try { await unsub(); } catch { /* closed */ } } }; })
      .catch((e) => console.error('[auth] revoke listener:', e.message));
    return;
  }
  const { Client } = require('pg');
  const c = new Client({ connectionString: require('./config').databaseUrl });
  revokeClient = c;
  const retry = (why) => {
    if (revokeClient !== c) return;
    revokeClient = null;
    try { c.end().catch(() => {}); } catch { /* closed */ }
    if (why) console.error('[auth] revoke listener lost:', why);
    clearTimeout(revokeRetry);
    revokeRetry = setTimeout(startRevokeListener, 5000); revokeRetry.unref();
  };
  c.on('notification', (m) => {
    let p; try { p = JSON.parse(m.payload); } catch { return; }
    if (p && (p.kind === 'node' || p.kind === 'key')) emitRevoke(p.kind, p.id);
  });
  c.on('error', (e) => retry(e.message));
  c.on('end', () => retry(null));
  c.connect().then(() => {
    // Never keep the process alive just for this listener (tests and CLI scripts must be able to exit).
    try { if (c.connection && c.connection.stream && c.connection.stream.unref) c.connection.stream.unref(); } catch { /* best effort */ }
    return c.query('LISTEN teknik_revoke');
  }).catch((e) => retry(e.message));
}
async function stopRevokeListener() {
  const c = revokeClient; revokeClient = null; clearTimeout(revokeRetry);
  if (c) await c.end().catch(() => {});
}

// ---------- keys that end by themselves (contracts section 36) ----------
// checkApiKey already refuses a key past expires_at; the sweep marks those revoked (the NOTIFY from migration 010 then
// cuts their streams in every process, and this one is told at once). Hourly while a Core runs (nodes.attach).
async function sweepExpiredKeys() {
  const r = await db.query('UPDATE api_keys SET revoked_at = now() WHERE expires_at IS NOT NULL AND expires_at <= now() AND revoked_at IS NULL RETURNING id');
  for (const row of r.rows) emitRevoke('key', row.id);
  return r.rows.map((row) => Number(row.id));
}
let expiryTimer = null;
function startKeyExpirySweep(everyMs = 60 * 60 * 1000) {
  if (expiryTimer) return;
  expiryTimer = setInterval(() => sweepExpiredKeys().catch((e) => console.error('[auth] key expiry sweep', e.message)), everyMs);
  expiryTimer.unref();
}
function stopKeyExpirySweep() { clearInterval(expiryTimer); expiryTimer = null; }

module.exports = { createApiKey, insertApiKey, createNodeToken, checkApiKey, checkNodeToken, ensureUser, sha256,
  SCOPES, scopeFor, normalizeScopes, hasScope, onRevoke, emitRevoke, trackKeyRequest, startRevokeListener, stopRevokeListener,
  sweepExpiredKeys, startKeyExpirySweep, stopKeyExpirySweep };

// ---------- passwords + web sessions (v0.2) ----------
const SESSION_DAYS = 30;

function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(pw, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$${salt.toString('base64')}$${key.toString('base64')}`;
}
function verifyPassword(pw, stored) {
  if (!stored || !stored.startsWith('scrypt$')) return false;
  const [, s, k] = stored.split('$');
  const key = crypto.scryptSync(pw, Buffer.from(s, 'base64'), 64, { N: 16384, r: 8, p: 1 });
  const want = Buffer.from(k, 'base64');
  return want.length === key.length && crypto.timingSafeEqual(want, key);
}

async function setPassword(userName, pw) {
  const user = await ensureUser(userName);
  await db.query('UPDATE users SET password_hash = $2 WHERE id = $1', [user.id, hashPassword(pw)]);
  await db.query('DELETE FROM sessions WHERE user_id = $1', [user.id]); // log out everywhere
}

// Single-owner login: any user with a password matching. Returns {userId, userName} or null.
async function login(password) {
  const r = await db.query('SELECT id, name, password_hash FROM users WHERE password_hash IS NOT NULL');
  for (const u of r.rows) if (verifyPassword(password, u.password_hash)) return { userId: u.id, userName: u.name };
  return null;
}

async function createSession(userId, userAgent) {
  const secret = crypto.randomBytes(32).toString('base64url');
  await db.query(
    `INSERT INTO sessions (user_id, hash, expires_at, user_agent) VALUES ($1, $2, now() + interval '${SESSION_DAYS} days', $3)`,
    [userId, sha256(secret), String(userAgent || '').slice(0, 300)]);
  return { secret, maxAge: SESSION_DAYS * 86400 };
}

function cookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

async function checkSession(req) {
  const s = cookies(req).tk_session;
  if (!s) return null;
  const r = await db.query(
    `UPDATE sessions SET last_seen_at = now(), expires_at = now() + interval '${SESSION_DAYS} days'
     FROM users u WHERE sessions.hash = $1 AND sessions.expires_at > now() AND u.id = sessions.user_id
     RETURNING sessions.id AS session_id, u.id AS user_id, u.name AS user_name`, [sha256(s)]);
  if (!r.rowCount) return null;
  return { userId: r.rows[0].user_id, userName: r.rows[0].user_name, sessionId: r.rows[0].session_id };
}

async function destroySession(req) {
  const s = cookies(req).tk_session;
  if (s) await db.query('DELETE FROM sessions WHERE hash = $1', [sha256(s)]);
}

// Key first (explicit), then session cookie. Returns user with `via`.
async function authenticate(req) {
  if (bearer(req)) {
    const k = await checkApiKey(req);
    return k ? { ...k, via: 'key' } : null;
  }
  const s = await checkSession(req);
  return s ? { ...s, via: 'session' } : null;
}

module.exports.setPassword = setPassword;
module.exports.login = login;
module.exports.createSession = createSession;
module.exports.destroySession = destroySession;
module.exports.authenticate = authenticate;
module.exports.hashPassword = hashPassword;
module.exports.verifyPassword = verifyPassword;

module.exports.hasSessionCookie = (req) => !!cookies(req).tk_session;

// ======================================================================================
// Two-factor login (v0.3): TOTP (RFC 6238), one-time recovery codes, passkeys (WebAuthn).
// A password login for a user with 2FA returns a short-lived single-use ticket instead of a
// session; the ticket plus a second factor creates the session. API keys are unaffected.
// ======================================================================================
const secrets = require('./secrets');
const config = require('./config');

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function base32Encode(buf) {
  let bits = 0; let value = 0; let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte; bits += 8;
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}
function base32Decode(str) {
  const clean = String(str).toUpperCase().replace(/[\s=-]/g, '');
  let bits = 0; let value = 0; const out = [];
  for (const ch of clean) {
    const i = B32.indexOf(ch);
    if (i < 0) throw new Error('bad base32');
    value = (value << 5) | i; bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(out);
}

// HOTP (RFC 4226) / TOTP (RFC 6238). digits 6..8, algo sha1|sha256|sha512.
function hotp(key, counter, digits = 6, algo = 'sha1') {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac(algo, key).update(msg).digest();
  const off = h[h.length - 1] & 0x0f;
  const bin = ((h[off] & 0x7f) << 24) | (h[off + 1] << 16) | (h[off + 2] << 8) | h[off + 3];
  return String(bin % 10 ** digits).padStart(digits, '0');
}
const TOTP_STEP = 30;
function totpAt(key, timeMs, digits = 6, algo = 'sha1') { return hotp(key, Math.floor(timeMs / 1000 / TOTP_STEP), digits, algo); }

// Returns the matched time step (window +/-1) or null. Constant-time compare per candidate.
function totpMatch(secretB32, code, nowMs = Date.now()) {
  const c = String(code || '').replace(/\s/g, '');
  if (!/^\d{6}$/.test(c)) return null;
  const key = base32Decode(secretB32);
  const step = Math.floor(nowMs / 1000 / TOTP_STEP);
  for (const s of [step - 1, step, step + 1]) {
    const want = Buffer.from(hotp(key, s)); const got = Buffer.from(c);
    if (crypto.timingSafeEqual(want, got)) return s;
  }
  return null;
}

// ---------- tickets (password step passed, second factor pending) ----------
const TICKET_TTL_MS = Number(process.env.TEKNIK_2FA_TICKET_TTL_MS || 5 * 60 * 1000);
const TICKET_MAX_FAILS = 5;
const tickets = new Map(); // sha256(ticket) -> {userId, userName, exp, fails, challenge}
function newTicket(user) {
  const t = crypto.randomBytes(32).toString('base64url');
  tickets.set(sha256(t), { userId: user.userId, userName: user.userName, exp: Date.now() + TICKET_TTL_MS, fails: 0, challenge: null });
  return t;
}
function peekTicket(t) {
  if (typeof t !== 'string' || !t) return null;
  const k = sha256(t); const v = tickets.get(k);
  if (!v) return null;
  if (Date.now() > v.exp) { tickets.delete(k); return null; }
  return { key: k, ...v, ref: v };
}
function consumeTicket(key) { tickets.delete(key); }
function failTicket(key) { const v = tickets.get(key); if (!v) return; v.fails += 1; if (v.fails >= TICKET_MAX_FAILS) tickets.delete(key); }
setInterval(() => { const now = Date.now(); for (const [k, v] of tickets) if (now > v.exp) tickets.delete(k); }, 60000).unref();

// Per-user second-factor failures: 10 per 15 minutes.
const userFails = new Map();
function secondFactorThrottled(userId) {
  const now = Date.now();
  const list = (userFails.get(userId) || []).filter((t) => now - t < 15 * 60 * 1000);
  userFails.set(userId, list);
  return list.length >= 10;
}
function noteSecondFactorFail(userId) { (userFails.get(userId) || userFails.set(userId, []).get(userId)).push(Date.now()); }

// ---------- per-user 2FA state ----------
async function twoFactorState(userId) {
  const u = (await db.query('SELECT totp_secret, totp_enabled_at FROM users WHERE id = $1', [userId])).rows[0] || {};
  const pk = Number((await db.query('SELECT count(*) FROM passkeys WHERE user_id = $1', [userId])).rows[0].count);
  const rc = Number((await db.query('SELECT count(*) FROM recovery_codes WHERE user_id = $1 AND used_at IS NULL', [userId])).rows[0].count);
  const totp = !!u.totp_secret;
  return { enabled: totp || pk > 0, totp, totp_enabled_at: u.totp_enabled_at || null, passkeys: pk, recovery_codes_left: rc };
}

function methodsFor(state) {
  const m = [];
  if (state.totp) m.push('totp');
  if (state.passkeys > 0) m.push('passkey');
  if (state.recovery_codes_left > 0) m.push('recovery_code');
  return m;
}

// Password step. Returns {user} when no 2FA, or {needs_2fa, ticket, methods}.
async function passwordStep(password) {
  const u = await login(password);
  if (!u) return null;
  const st = await twoFactorState(u.userId);
  if (!st.enabled) return { user: u };
  return { needs_2fa: true, ticket: newTicket(u), methods: methodsFor(st) };
}

async function checkTotpForUser(userId, code) {
  const r = await db.query('SELECT totp_secret, totp_last_step FROM users WHERE id = $1', [userId]);
  const row = r.rows[0];
  if (!row || !row.totp_secret) return false;
  const step = totpMatch(secrets.decrypt(row.totp_secret), code);
  if (step === null) return false;
  // Single use per time step: atomically move totp_last_step forward.
  const upd = await db.query('UPDATE users SET totp_last_step = $2 WHERE id = $1 AND (totp_last_step IS NULL OR totp_last_step < $2) RETURNING id', [userId, step]);
  return upd.rowCount === 1;
}

const normRecovery = (c) => String(c || '').toLowerCase().replace(/[^a-z0-9]/g, '');
async function useRecoveryCode(userId, code) {
  const n = normRecovery(code);
  if (n.length < 10) return false;
  const r = await db.query('UPDATE recovery_codes SET used_at = now() WHERE user_id = $1 AND hash = $2 AND used_at IS NULL RETURNING id', [userId, sha256(n)]);
  return r.rowCount === 1;
}

async function newRecoveryCodes(userId) {
  await db.query('DELETE FROM recovery_codes WHERE user_id = $1', [userId]);
  const codes = [];
  for (let i = 0; i < 10; i++) {
    const raw = base32Encode(crypto.randomBytes(8)).toLowerCase().slice(0, 12);
    codes.push(`${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}`);
    await db.query('INSERT INTO recovery_codes (user_id, hash) VALUES ($1, $2)', [userId, sha256(normRecovery(raw))]);
  }
  return codes;
}

// Second step with a code. Returns {ok, user} | {ok:false, status, message}.
async function secondStep(ticket, { code, recovery_code }) {
  const t = peekTicket(ticket);
  if (!t) return { ok: false, status: 401, message: 'Sign-in expired. Enter your password again.', type: 'ticket_expired' };
  if (secondFactorThrottled(t.userId)) return { ok: false, status: 429, message: 'Too many wrong codes. Wait 15 minutes.', type: 'rate_limited' };
  let ok = false;
  if (code) ok = await checkTotpForUser(t.userId, code);
  else if (recovery_code) ok = await useRecoveryCode(t.userId, recovery_code);
  if (!ok) { failTicket(t.key); noteSecondFactorFail(t.userId); return { ok: false, status: 401, message: 'That code is not right.', type: 'bad_code' }; }
  consumeTicket(t.key);
  return { ok: true, user: { userId: t.userId, userName: t.userName }, used_recovery: !!recovery_code && !code };
}

// ---------- TOTP enrollment ----------
async function totpSetup(user) {
  const secret = base32Encode(crypto.randomBytes(20));
  await db.query('UPDATE users SET totp_pending = $2 WHERE id = $1', [user.userId, secrets.encrypt(secret)]);
  const label = encodeURIComponent(`Teknik:${user.userName}`);
  const issuer = encodeURIComponent(`Teknik (${new URL(config.publicUrl).hostname})`);
  return { secret, uri: `otpauth://totp/${label}?secret=${secret}&issuer=${issuer}&algorithm=SHA1&digits=6&period=30` };
}

// Confirm enrollment with a code. Returns recovery codes (new ones if this is the first factor).
async function totpConfirm(user, code, keepSessionId) {
  const r = await db.query('SELECT totp_pending FROM users WHERE id = $1', [user.userId]);
  const pending = r.rows[0] && r.rows[0].totp_pending;
  if (!pending) return { ok: false, status: 400, message: 'Start setup first.' };
  const secret = secrets.decrypt(pending);
  const step = totpMatch(secret, code);
  if (step === null) return { ok: false, status: 400, message: 'That code is not right. Check the time on your phone and try again.' };
  const before = await twoFactorState(user.userId);
  await db.query('UPDATE users SET totp_secret = totp_pending, totp_pending = NULL, totp_enabled_at = now(), totp_last_step = $2 WHERE id = $1', [user.userId, step]);
  const codes = before.enabled && before.recovery_codes_left > 0 ? null : await newRecoveryCodes(user.userId);
  if (!before.enabled) await revokeOtherSessions(user.userId, keepSessionId);
  return { ok: true, recovery_codes: codes };
}

async function totpDisable(userId) {
  await db.query('UPDATE users SET totp_secret = NULL, totp_pending = NULL, totp_enabled_at = NULL, totp_last_step = NULL WHERE id = $1', [userId]);
  await dropRecoveryIfNoFactor(userId);
}

async function dropRecoveryIfNoFactor(userId) {
  const st = await twoFactorState(userId);
  if (!st.enabled) await db.query('DELETE FROM recovery_codes WHERE user_id = $1', [userId]);
}

async function revokeOtherSessions(userId, keepSessionId) {
  await db.query('DELETE FROM sessions WHERE user_id = $1 AND ($2::bigint IS NULL OR id <> $2)', [userId, keepSessionId || null]);
}

async function verifySecondFactorForUser(userId, { code, recovery_code }) {
  if (code) return checkTotpForUser(userId, code);
  if (recovery_code) return useRecoveryCode(userId, recovery_code);
  return false;
}

// ---------- CBOR (just enough for WebAuthn: attestation objects and COSE keys) ----------
function cborDecode(buf) {
  let pos = 0;
  function len(info) {
    if (info < 24) return info;
    if (info === 24) return buf[pos++];
    if (info === 25) { const v = buf.readUInt16BE(pos); pos += 2; return v; }
    if (info === 26) { const v = buf.readUInt32BE(pos); pos += 4; return v; }
    if (info === 27) { const v = Number(buf.readBigUInt64BE(pos)); pos += 8; return v; }
    throw new Error('CBOR: indefinite lengths not supported');
  }
  function item() {
    if (pos >= buf.length) throw new Error('CBOR: truncated');
    const b = buf[pos++]; const major = b >> 5; const info = b & 31;
    switch (major) {
      case 0: return len(info);
      case 1: return -1 - len(info);
      case 2: { const n = len(info); if (pos + n > buf.length) throw new Error('CBOR: truncated'); const v = buf.subarray(pos, pos + n); pos += n; return Buffer.from(v); }
      case 3: { const n = len(info); const v = buf.toString('utf8', pos, pos + n); pos += n; return v; }
      case 4: { const n = len(info); const a = []; for (let i = 0; i < n; i++) a.push(item()); return a; }
      case 5: { const n = len(info); const m = new Map(); for (let i = 0; i < n; i++) { const k = item(); m.set(k, item()); } return m; }
      case 6: len(info); return item(); // tag: ignore
      case 7:
        if (info === 20) return false; if (info === 21) return true; if (info === 22 || info === 23) return null;
        if (info === 25) { const v = buf.readUInt16BE(pos); pos += 2; return v; }
        if (info === 26) { const v = buf.readFloatBE(pos); pos += 4; return v; }
        if (info === 27) { const v = buf.readDoubleBE(pos); pos += 8; return v; }
        throw new Error('CBOR: unsupported simple value');
      default: throw new Error('CBOR: bad major type');
    }
  }
  const value = item();
  return { value, rest: buf.subarray(pos) };
}

function coseToJwk(cose) {
  const kty = cose.get(1); const alg = cose.get(3);
  if (kty === 2 && alg === -7 && cose.get(-1) === 1) {
    const x = cose.get(-2); const y = cose.get(-3);
    if (!Buffer.isBuffer(x) || !Buffer.isBuffer(y) || x.length !== 32 || y.length !== 32) throw new Error('bad EC2 key');
    return { alg: -7, jwk: { kty: 'EC', crv: 'P-256', x: x.toString('base64url'), y: y.toString('base64url') } };
  }
  if (kty === 3 && alg === -257) {
    const n = cose.get(-1); const e = cose.get(-2);
    if (!Buffer.isBuffer(n) || !Buffer.isBuffer(e)) throw new Error('bad RSA key');
    return { alg: -257, jwk: { kty: 'RSA', n: n.toString('base64url'), e: e.toString('base64url') } };
  }
  throw new Error('unsupported key type (only ES256 and RS256)');
}

function parseAuthData(ad) {
  if (ad.length < 37) throw new Error('authenticator data too short');
  const out = { rpIdHash: ad.subarray(0, 32), flags: ad[32], signCount: ad.readUInt32BE(33) };
  out.up = !!(out.flags & 0x01); out.uv = !!(out.flags & 0x04); out.at = !!(out.flags & 0x40);
  if (out.at) {
    if (ad.length < 55) throw new Error('attested credential data too short');
    const idLen = ad.readUInt16BE(53);
    out.credentialId = ad.subarray(55, 55 + idLen);
    const { value } = cborDecode(ad.subarray(55 + idLen));
    out.cose = value;
  }
  return out;
}

// ---------- WebAuthn config ----------
function webauthnRp() {
  const pub = new URL(config.publicUrl);
  const rpId = process.env.TEKNIK_WEBAUTHN_RP_ID || pub.hostname;
  const origins = new Set([pub.origin, ...String(process.env.TEKNIK_WEBAUTHN_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean)]);
  return { rpId, origins };
}
const b64u = (b) => Buffer.from(b).toString('base64url');
const fromB64u = (s) => Buffer.from(String(s || ''), 'base64url');

function checkClientData(clientDataJSON, type, challenge) {
  const raw = fromB64u(clientDataJSON);
  let cd; try { cd = JSON.parse(raw.toString('utf8')); } catch { throw new Error('bad clientDataJSON'); }
  const { origins } = webauthnRp();
  if (cd.type !== type) throw new Error('wrong ceremony type');
  if (!challenge || cd.challenge !== challenge) throw new Error('challenge mismatch');
  if (!origins.has(cd.origin)) throw new Error(`origin ${cd.origin} not allowed`);
  if (cd.crossOrigin === true) throw new Error('cross-origin ceremony not allowed');
  return raw;
}

const regChallenges = new Map(); // userId -> {challenge, exp}

async function passkeyRegistrationOptions(user) {
  const { rpId } = webauthnRp();
  const challenge = b64u(crypto.randomBytes(32));
  regChallenges.set(user.userId, { challenge, exp: Date.now() + 5 * 60 * 1000 });
  const existing = await db.query('SELECT credential_id, transports FROM passkeys WHERE user_id = $1', [user.userId]);
  return {
    challenge, rp: { id: rpId, name: 'Teknik' },
    user: { id: b64u(crypto.createHash('sha256').update(`teknik-user-${user.userId}`).digest()), name: user.userName, displayName: user.userName },
    pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
    timeout: 120000, attestation: 'none',
    authenticatorSelection: { residentKey: 'preferred', userVerification: 'preferred' },
    excludeCredentials: existing.rows.map((r) => ({ type: 'public-key', id: r.credential_id, transports: r.transports || undefined })),
  };
}

// cred = {id, rawId, response:{clientDataJSON, attestationObject, transports?}} (base64url strings)
async function passkeyRegister(user, cred, name, keepSessionId) {
  const pending = regChallenges.get(user.userId);
  regChallenges.delete(user.userId);
  if (!pending || Date.now() > pending.exp) throw Object.assign(new Error('Setup timed out. Try again.'), { status: 400 });
  if (!cred || !cred.response) throw Object.assign(new Error('missing credential'), { status: 400 });
  try {
    checkClientData(cred.response.clientDataJSON, 'webauthn.create', pending.challenge);
    const { value: att } = cborDecode(fromB64u(cred.response.attestationObject));
    if (!(att instanceof Map) || !Buffer.isBuffer(att.get('authData'))) throw new Error('bad attestation object');
    // We ask for attestation "none" and never trust an attestation statement, whatever the format.
    const ad = parseAuthData(att.get('authData'));
    const { rpId } = webauthnRp();
    if (!ad.rpIdHash.equals(crypto.createHash('sha256').update(rpId).digest())) throw new Error('rpId mismatch');
    if (!ad.up) throw new Error('user presence flag not set');
    if (!ad.at || !ad.credentialId || !ad.cose) throw new Error('no credential in attestation');
    const rawId = fromB64u(cred.rawId || cred.id);
    if (!rawId.equals(ad.credentialId)) throw new Error('credential id mismatch');
    const key = coseToJwk(ad.cose);
    crypto.createPublicKey({ key: key.jwk, format: 'jwk' }); // validates the key
    const before = await twoFactorState(user.userId);
    const transports = Array.isArray(cred.response.transports) ? cred.response.transports.filter((t) => typeof t === 'string').slice(0, 8) : null;
    const r = await db.query(
      'INSERT INTO passkeys (user_id, credential_id, public_key, alg, sign_count, name, transports) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id, name, created_at',
      [user.userId, b64u(ad.credentialId), key.jwk, key.alg, ad.signCount, String(name || 'Passkey').slice(0, 60), transports ? JSON.stringify(transports) : null]);
    const codes = before.enabled && before.recovery_codes_left > 0 ? null : await newRecoveryCodes(user.userId);
    if (!before.enabled) await revokeOtherSessions(user.userId, keepSessionId);
    return { passkey: r.rows[0], recovery_codes: codes };
  } catch (e) {
    if (e.code === '23505') throw Object.assign(new Error('That passkey is already added.'), { status: 409 });
    throw Object.assign(new Error(`Passkey not accepted: ${e.message}`), { status: 400 });
  }
}

async function passkeyLoginOptions(ticket) {
  const t = peekTicket(ticket);
  if (!t) return null;
  const challenge = b64u(crypto.randomBytes(32));
  t.ref.challenge = challenge;
  const { rpId } = webauthnRp();
  const creds = await db.query('SELECT credential_id, transports FROM passkeys WHERE user_id = $1', [t.userId]);
  return { challenge, rpId, timeout: 120000, userVerification: 'preferred',
    allowCredentials: creds.rows.map((r) => ({ type: 'public-key', id: r.credential_id, transports: r.transports || undefined })) };
}

// cred = {id, rawId, response:{clientDataJSON, authenticatorData, signature, userHandle}}
async function passkeySecondStep(ticket, cred) {
  const t = peekTicket(ticket);
  if (!t) return { ok: false, status: 401, message: 'Sign-in expired. Enter your password again.', type: 'ticket_expired' };
  if (secondFactorThrottled(t.userId)) return { ok: false, status: 429, message: 'Too many failed tries. Wait 15 minutes.', type: 'rate_limited' };
  const challenge = t.challenge;
  t.ref.challenge = null; // one assertion per challenge
  try {
    if (!cred || !cred.response) throw new Error('missing credential');
    const credId = b64u(fromB64u(cred.rawId || cred.id));
    const pk = (await db.query('SELECT * FROM passkeys WHERE user_id = $1 AND credential_id = $2', [t.userId, credId])).rows[0];
    if (!pk) throw new Error('unknown passkey');
    const cdRaw = checkClientData(cred.response.clientDataJSON, 'webauthn.get', challenge);
    const adRaw = fromB64u(cred.response.authenticatorData);
    const ad = parseAuthData(adRaw);
    const { rpId } = webauthnRp();
    if (!ad.rpIdHash.equals(crypto.createHash('sha256').update(rpId).digest())) throw new Error('rpId mismatch');
    if (!ad.up) throw new Error('user presence flag not set');
    const data = Buffer.concat([adRaw, crypto.createHash('sha256').update(cdRaw).digest()]);
    const key = crypto.createPublicKey({ key: pk.public_key, format: 'jwk' });
    const sig = fromB64u(cred.response.signature);
    const ok = pk.alg === -7
      ? crypto.verify('sha256', data, { key, dsaEncoding: 'der' }, sig)
      : crypto.verify('sha256', data, { key, padding: crypto.constants.RSA_PKCS1_PADDING }, sig);
    if (!ok) throw new Error('bad signature');
    const stored = Number(pk.sign_count);
    if ((ad.signCount !== 0 || stored !== 0) && ad.signCount <= stored) throw new Error('sign counter did not increase (possible cloned passkey)');
    await db.query('UPDATE passkeys SET sign_count = $2, last_used_at = now() WHERE id = $1', [pk.id, ad.signCount]);
  } catch (e) {
    failTicket(t.key); noteSecondFactorFail(t.userId);
    return { ok: false, status: 401, message: `Passkey not accepted: ${e.message}`, type: 'bad_passkey' };
  }
  consumeTicket(t.key);
  return { ok: true, user: { userId: t.userId, userName: t.userName } };
}

async function passkeyDelete(userId, id) {
  const r = await db.query('DELETE FROM passkeys WHERE id = $1 AND user_id = $2', [Number(id) || 0, userId]);
  if (r.rowCount) await dropRecoveryIfNoFactor(userId);
  return r.rowCount === 1;
}

// For the CLI: switch every second factor off.
async function disableAllTwoFactor(userName) {
  const u = (await db.query('SELECT id FROM users WHERE name = $1', [userName])).rows[0];
  if (!u) return false;
  await db.query('UPDATE users SET totp_secret = NULL, totp_pending = NULL, totp_enabled_at = NULL, totp_last_step = NULL WHERE id = $1', [u.id]);
  await db.query('DELETE FROM passkeys WHERE user_id = $1', [u.id]);
  await db.query('DELETE FROM recovery_codes WHERE user_id = $1', [u.id]);
  return true;
}

Object.assign(module.exports, {
  base32Encode, base32Decode, hotp, totpAt, totpMatch, cborDecode, parseAuthData, coseToJwk,
  passwordStep, secondStep, twoFactorState, totpSetup, totpConfirm, totpDisable, newRecoveryCodes,
  verifySecondFactorForUser, revokeOtherSessions, passkeyRegistrationOptions, passkeyRegister,
  passkeyLoginOptions, passkeySecondStep, passkeyDelete, disableAllTwoFactor, webauthnRp,
  _tickets: tickets, _userFails: userFails, _regChallenges: regChallenges,
});
