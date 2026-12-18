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

async function createApiKey(userName, keyName) {
  const user = await ensureUser(userName);
  const secret = newSecret('tk');
  await db.query('INSERT INTO api_keys (user_id, name, prefix, hash) VALUES ($1,$2,$3,$4)',
    [user.id, keyName, secret.slice(0, 10), sha256(secret)]);
  return secret;
}

async function createNodeToken(name) {
  const secret = newSecret('tn');
  await db.query('INSERT INTO node_tokens (name, prefix, hash) VALUES ($1,$2,$3)',
    [name, secret.slice(0, 10), sha256(secret)]);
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
     WHERE k.hash = $1 AND k.revoked_at IS NULL AND u.id = k.user_id
     RETURNING k.id AS key_id, u.id AS user_id, u.name AS user_name`, [sha256(token)]);
  if (!r.rowCount) return null;
  const row = r.rows[0];
  return { keyId: row.key_id, userId: row.user_id, userName: row.user_name };
}

async function checkNodeToken(req) {
  const token = bearer(req);
  if (!token || !token.startsWith('tn_')) return null;
  const r = await db.query(
    `UPDATE node_tokens SET last_seen_at = now() WHERE hash = $1 AND revoked_at IS NULL RETURNING id, name`,
    [sha256(token)]);
  return r.rowCount ? r.rows[0] : null;
}

module.exports = { createApiKey, createNodeToken, checkApiKey, checkNodeToken, ensureUser, sha256 };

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
