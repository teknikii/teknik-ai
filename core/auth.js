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
