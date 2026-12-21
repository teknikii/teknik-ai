'use strict';
// Pair a computer with this Core using a short code instead of copying a node token.
//   POST /api/nodes/pair-codes  (owner)  {name?}         -> {code:'ABCD-EFGH', expires_at}
//   POST /api/nodes/pair        (public) {code, name}    -> {token:'tn_...', core, name}  single use, 10 minutes
const crypto = require('crypto');
const db = require('../db');
const auth = require('../auth');
const config = require('../config');
const { json, error, readJson } = require('../http');
const { safeComputerName } = require('../computer-name');

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O, 1/I
const TTL_MIN = 10;
const fails = new Map(); // ip -> [timestamps]

function newCode() {
  const b = crypto.randomBytes(8);
  let s = '';
  for (let i = 0; i < 8; i++) s += ALPHABET[b[i] % ALPHABET.length];
  return `${s.slice(0, 4)}-${s.slice(4)}`;
}
const normalize = (c) => String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const hashCode = (c) => auth.sha256(`pair:${normalize(c)}`);
const ipOf = (req) => String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
function throttled(ip) {
  const now = Date.now();
  const list = (fails.get(ip) || []).filter((t) => now - t < 15 * 60 * 1000);
  fails.set(ip, list);
  return list.length >= 10;
}

function register(router) {
  router.add('POST', '/api/nodes/pair-codes', async (req, res) => {
    const b = await readJson(req);
    const name = b.name ? safeComputerName(String(b.name).trim().slice(0, 60)) : null;
    // At most 5 live codes per user; older unused ones are dropped.
    await db.query(`DELETE FROM node_pair_codes WHERE user_id = $1 AND (expires_at < now() OR used_at IS NOT NULL)`, [req.user.userId]);
    const live = await db.query('SELECT count(*)::int AS n FROM node_pair_codes WHERE user_id = $1', [req.user.userId]);
    if (Number(live.rows[0].n) >= 5) return error(res, 429, 'too many pairing codes waiting; use or let one expire first', 'rate_limited');
    const code = newCode();
    const r = await db.query(
      `INSERT INTO node_pair_codes (user_id, hash, name, expires_at) VALUES ($1, $2, $3, now() + interval '${TTL_MIN} minutes') RETURNING expires_at`,
      [req.user.userId, hashCode(code), name]);
    json(res, 201, { code, expires_at: r.rows[0].expires_at, core: config.publicUrl });
  });

  router.add('POST', '/api/nodes/pair', async (req, res) => {
    const ip = ipOf(req);
    if (throttled(ip)) return error(res, 429, 'too many attempts, wait 15 minutes', 'rate_limited');
    const b = await readJson(req);
    const code = normalize(b.code);
    if (code.length !== 8) { fails.get(ip).push(Date.now()); return error(res, 400, 'the code has 8 letters and numbers', 'invalid_request'); }
    const name = safeComputerName(String(b.name || '').trim().slice(0, 60));
    // Claim the code atomically: single use, not expired.
    const claim = await db.query(
      `UPDATE node_pair_codes SET used_at = now() WHERE hash = $1 AND used_at IS NULL AND expires_at > now() RETURNING id, name, user_id`,
      [hashCode(code)]);
    if (!claim.rowCount) { fails.get(ip).push(Date.now()); return error(res, 401, 'that code is wrong, used or expired', 'unauthorized'); }
    const nodeName = safeComputerName(claim.rows[0].name || name);
    const token = await auth.createNodeToken(nodeName, claim.rows[0].user_id); // the computer belongs to whoever made the code
    const t = await db.query('SELECT id FROM node_tokens WHERE hash = $1', [auth.sha256(token)]);
    await db.query('UPDATE node_pair_codes SET node_token_id = $2 WHERE id = $1', [claim.rows[0].id, t.rows[0].id]);
    json(res, 201, { token, core: config.publicUrl, name: nodeName });
  }, { public: true });
}

module.exports = { register, normalize, newCode };
