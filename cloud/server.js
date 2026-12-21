'use strict';
// Teknik Cloud: free, end-to-end encrypted sync + backup for Teknik apps. API v1 (docs/contracts.md section 24).
// The server never sees a passphrase, a key or any plaintext: items and backups arrive already encrypted.
// No framework; the only dependency is `pg`.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const cfgLib = require('./config');
const phoneRelay = require('../packages/phone-link/relay.cjs');

const VERSION = '1.0.0';

/* ---------- small HTTP helpers ---------- */
function json(res, status, obj) {
  if (res.headersSent) return;
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body), 'cache-control': 'no-store' });
  res.end(body);
}
const fail = (status, message, type = 'error', extra = {}) => Object.assign(new Error(message), { status, type, extra });
function readBody(req, max) {
  return new Promise((resolve, reject) => {
    const len = Number(req.headers['content-length'] || 0);
    if (len > max) { reject(fail(413, `Too large: the limit is ${fmt(max)}.`, 'too_large')); req.resume(); return; }
    const chunks = []; let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > max) { reject(fail(413, `Too large: the limit is ${fmt(max)}.`, 'too_large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
async function readJson(req, max = 1024 * 1024) {
  const buf = await readBody(req, max);
  if (!buf.length) return {};
  try { return JSON.parse(buf.toString('utf8')); } catch { throw fail(400, 'Body is not valid JSON.', 'invalid_request'); }
}
function fmt(n) { return n >= 1024 * 1024 ? `${Math.round(n / 1048576)} MB` : `${Math.round(n / 1024)} KB`; }

/* ---------- passwords and tokens ---------- */
function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(pw, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$${salt.toString('base64')}$${key.toString('base64')}`;
}
function verifyPassword(pw, stored) {
  if (typeof pw !== 'string' || !stored || !stored.startsWith('scrypt$')) return false;
  const [, s, k] = stored.split('$');
  const key = crypto.scryptSync(pw, Buffer.from(s, 'base64'), 64, { N: 16384, r: 8, p: 1 });
  const want = Buffer.from(k, 'base64');
  return want.length === key.length && crypto.timingSafeEqual(want, key);
}
const DUMMY_HASH = hashPassword(crypto.randomBytes(12).toString('hex')); // equal timing for unknown usernames
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

/* ---------- rate limits (in memory, per IP) ---------- */
class Limiter {
  constructor() { this.hits = new Map(); }
  // true when the key already used up `max` hits inside `windowMs`
  over(key, [max, windowMs], { add = true } = {}) {
    const now = Date.now();
    const list = (this.hits.get(key) || []).filter((t) => now - t < windowMs);
    const blocked = list.length >= max;
    if (add && !blocked) list.push(now);
    if (list.length) this.hits.set(key, list); else this.hits.delete(key);
    return blocked;
  }
  add(key) { const l = this.hits.get(key) || []; l.push(Date.now()); this.hits.set(key, l); }
  sweep() { const now = Date.now(); for (const [k, l] of this.hits) if (!l.some((t) => now - t < 3600e3)) this.hits.delete(k); }
}

// X-Forwarded-For / X-Real-IP are trusted only from a proxy on this machine (nginx), or from the addresses in
// CLOUD_TRUSTED_PROXIES (comma separated, e.g. a Docker network's Caddy); anyone else is their socket address.
const TRUSTED = new Set(['127.0.0.1', '::1', ...String(process.env.CLOUD_TRUSTED_PROXIES || '').split(',').map((s) => s.trim()).filter(Boolean)]);
function clientIp(req) {
  const sock = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  if (TRUSTED.has(sock)) {
    const real = String(req.headers['x-real-ip'] || '').trim();
    if (real) return real;
    const xff = String(req.headers['x-forwarded-for'] || '').split(',').map((s) => s.trim()).filter(Boolean);
    if (xff.length) return xff[xff.length - 1]; // the entry our own proxy appended
  }
  return sock || 'unknown';
}

// This server's own address: CLOUD_PUBLIC_URL, else from the request (Host; X-Forwarded-Proto/-Host from a trusted proxy).
function publicUrlFor(cfg, req) {
  if (cfg.publicUrl) return cfg.publicUrl;
  const sock = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  const first = (v) => String(v || '').split(',')[0].trim();
  let proto = req.socket.encrypted ? 'https' : 'http';
  let host = first(req.headers.host);
  if (TRUSTED.has(sock)) {
    const p = first(req.headers['x-forwarded-proto']).toLowerCase();
    if (p === 'https' || p === 'http') proto = p;
    if (first(req.headers['x-forwarded-host'])) host = first(req.headers['x-forwarded-host']);
  }
  if (!/^(\[[0-9a-fA-F:.]+\]|[A-Za-z0-9.-]+)(:\d{1,5})?$/.test(host)) return '';
  return `${proto}://${host.toLowerCase()}`;
}

const escHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// GET /: a plain page that says what this server is. No outside assets, no tracking.
function homePage(cfg, req) {
  const url = publicUrlFor(cfg, req) || 'this server\'s address';
  const src = /^https?:\/\//.test(cfg.sourceUrl) ? cfg.sourceUrl : '';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Teknik Cloud server</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:40rem;margin:3rem auto;padding:0 1rem;color:#d8dee0;background:#0b0e0f}code{background:#161b1d;padding:.1rem .3rem;border-radius:4px}a{color:#4fc3ad}</style>
</head><body>
<h1>Teknik Cloud server</h1>
<p>This server stores end-to-end encrypted sync data and backups for Teknik apps. It only ever sees encrypted data.</p>
<p>To use it, open Settings &gt; Sync and backup in the Teknik app, or Settings &gt; Backups in Teknik Core, choose "A Teknik Cloud server" and enter <code>${escHtml(url)}</code>.</p>
<p>API details: <code>GET /v1/info</code>.${src ? ` The server is open source: <a href="${escHtml(src)}">${escHtml(src)}</a>.` : ''}</p>
</body></html>`;
}

const USERNAME_RE = /^[a-z0-9][a-z0-9._-]{2,31}$/;
const COLLECTION_RE = /^[a-z][a-z0-9_-]{0,39}$/;
const ITEM_ID_RE = /^[A-Za-z0-9._:@-]{1,128}$/;

function createApp(cfg, pool) {
  const secret = cfg.secret ? Buffer.from(cfg.secret) : crypto.randomBytes(32);
  const limiter = new Limiter();
  const usedChallenges = new Map(); // challenge -> expiry ms
  const backupDir = path.join(cfg.dataDir, 'backups');
  fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
  const sweepTimer = setInterval(() => {
    limiter.sweep();
    const now = Date.now(); for (const [c, exp] of usedChallenges) if (exp < now) usedChallenges.delete(c);
  }, 10 * 60e3);
  sweepTimer.unref();
  // The phone link relay (contracts section 46.3): no database, no accounts, ciphertext only. CLOUD_RELAY=off turns it off.
  const relay = cfg.relay ? phoneRelay.createRelay({ ipOf: clientIp }) : null;

  const q = (text, params) => pool.query(text, params);
  async function tx(fn) {
    const c = await pool.connect();
    try { await c.query('BEGIN'); const out = await fn(c); await c.query('COMMIT'); return out; }
    catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; }
    finally { c.release(); }
  }

  async function globalUsed() {
    const r = await q('SELECT COALESCE(SUM(items_bytes + backups_bytes), 0)::bigint AS used FROM accounts');
    return Number(r.rows[0].used);
  }
  const quotaOf = (a) => (a.quota_bytes != null ? Number(a.quota_bytes) : cfg.quotaBytes);
  const usedOf = (a) => Number(a.items_bytes) + Number(a.backups_bytes);
  async function signupsOpen() { return cfg.signups && (await globalUsed()) < cfg.globalCapBytes; }
  const fullError = () => fail(507, 'Teknik Cloud is full right now, so new uploads are paused. Your existing data is safe and can still be downloaded. Try again later, or self-host Teknik Cloud.', 'cloud_full');
  const quotaError = (a, need) => fail(507, `Your Teknik Cloud space is full: ${fmt(usedOf(a))} of ${fmt(quotaOf(a))} used${need ? `, and this needs ${fmt(need)} more` : ''}. Delete old backups or sync less.`, 'quota_exceeded');

  /* ---------- proof of work ---------- */
  function newChallenge() {
    const nonce = crypto.randomBytes(16).toString('hex');
    const exp = Date.now() + 10 * 60e3;
    const body = `${nonce}.${exp}.${cfg.powBits}`;
    const sig = crypto.createHmac('sha256', secret).update(body).digest('hex').slice(0, 32);
    return { challenge: `${body}.${sig}`, difficulty: cfg.powBits, expires_at: new Date(exp).toISOString() };
  }
  function checkPow(challenge, solution) {
    const parts = String(challenge || '').split('.');
    if (parts.length !== 4) return 'Missing or malformed proof-of-work challenge.';
    const [nonce, exp, bits, sig] = parts;
    const want = crypto.createHmac('sha256', secret).update(`${nonce}.${exp}.${bits}`).digest('hex').slice(0, 32);
    if (sig.length !== want.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(want))) return 'Unknown proof-of-work challenge.';
    if (Number(exp) < Date.now()) return 'The proof-of-work challenge expired; ask for a new one.';
    if (usedChallenges.has(challenge)) return 'That proof-of-work challenge was already used.';
    if (typeof solution !== 'string' || solution.length > 64) return 'Missing proof-of-work solution.';
    const h = crypto.createHash('sha256').update(`${challenge}:${solution}`).digest();
    let z = 0; for (const b of h) { if (b === 0) { z += 8; continue; } z += Math.clz32(b) - 24; break; }
    if (z < Number(bits) || Number(bits) < cfg.powBits) return 'The proof-of-work solution is wrong.';
    usedChallenges.set(challenge, Number(exp));
    return null;
  }

  /* ---------- sessions ---------- */
  async function newSession(db, accountId, device) {
    const token = `tc_${crypto.randomBytes(32).toString('base64url')}`;
    const r = await db.query('INSERT INTO sessions (account_id, hash, device_name) VALUES ($1, $2, $3) RETURNING id',
      [accountId, sha256(token), String(device || 'device').replace(/[\u0000-\u001f]/g, '').slice(0, 80) || 'device']);
    return { token, session_id: String(r.rows[0].id) };
  }
  async function authenticate(req) {
    const m = String(req.headers.authorization || '').match(/^Bearer\s+(tc_[A-Za-z0-9_-]{20,})$/);
    if (!m) return null;
    const r = await q(`UPDATE sessions s SET last_seen_at = now() FROM accounts a
      WHERE s.hash = $1 AND a.id = s.account_id RETURNING s.id AS session_id, a.*`, [sha256(m[1])]);
    if (!r.rowCount) return null;
    const a = r.rows[0];
    // Any signed-in use counts as activity and clears an idle warning.
    if (Date.now() - new Date(a.last_active_at).getTime() > 3600e3 || a.idle_warned_at) {
      await q('UPDATE accounts SET last_active_at = now(), idle_warned_at = NULL WHERE id = $1', [a.id]);
    }
    return a;
  }
  function accountView(a) {
    return {
      username: a.username, created_at: a.created_at,
      kdf: { alg: 'pbkdf2-sha256', iterations: a.kdf_iterations, salt: a.kdf_salt },
      key_check: a.key_check || null,
      usage: { used: usedOf(a), quota: quotaOf(a), items: Number(a.items_bytes), backups: Number(a.backups_bytes) },
      idle_warning: a.idle_warned_at ? { warned_at: a.idle_warned_at, delete_after: new Date(new Date(a.last_active_at).getTime() + cfg.idleDeleteDays * 86400e3).toISOString() } : null,
    };
  }

  async function deleteAccountFiles(accountId) {
    fs.rmSync(path.join(backupDir, String(accountId)), { recursive: true, force: true });
  }

  /* ---------- routes ---------- */
  const routes = [];
  const add = (method, pattern, handler, opts = {}) => {
    const keys = [];
    const re = new RegExp('^' + pattern.replace(/:([a-z_]+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '/?$');
    routes.push({ method, re, keys, handler, opts });
  };

  add('GET', '/health', async (req, res) => { await q('SELECT 1'); json(res, 200, { ok: true, version: VERSION }); }, { public: true });

  add('GET', '/v1/info', async (req, res) => {
    const used = await globalUsed();
    json(res, 200, {
      name: 'Teknik Cloud', version: VERSION, end_to_end_encrypted: true,
      signups_open: cfg.signups && used < cfg.globalCapBytes,
      limits: { quota_bytes: cfg.quotaBytes, max_upload_bytes: cfg.maxUploadBytes, max_item_bytes: cfg.maxItemBytes, backups_keep: cfg.backupsKeep, idle_delete_days: cfg.idleDeleteDays },
      kdf: { alg: 'pbkdf2-sha256', iterations: cfg.kdfIterations },
      pow: { alg: 'sha256-leading-zero-bits', difficulty: cfg.powBits },
    });
  }, { public: true });

  add('POST', '/v1/signup/challenge', async (req, res) => {
    if (limiter.over(`ch:${req.ip}`, cfg.limits.challenge)) throw fail(429, 'Too many requests. Try again later.', 'rate_limited');
    if (!(await signupsOpen())) throw cfg.signups ? fullError() : fail(403, 'Sign-ups are closed on this Teknik Cloud.', 'signups_closed');
    json(res, 200, newChallenge());
  }, { public: true });

  add('POST', '/v1/signup', async (req, res) => {
    const b = await readJson(req);
    if (!cfg.signups) throw fail(403, 'Sign-ups are closed on this Teknik Cloud.', 'signups_closed');
    if (!(await signupsOpen())) throw fullError();
    const powErr = checkPow(b.challenge, b.solution);
    if (powErr) throw fail(400, powErr, 'pow_required');
    if (limiter.over(`su:${req.ip}`, cfg.limits.signup)) throw fail(429, 'Too many new accounts from your network. Try again in an hour.', 'rate_limited');
    const username = String(b.username || '').trim().toLowerCase();
    if (!USERNAME_RE.test(username)) throw fail(400, 'Username: 3 to 32 characters, letters, numbers, dot, dash or underscore, starting with a letter or number.', 'invalid_request');
    if (typeof b.password !== 'string' || b.password.length < 10 || b.password.length > 512) throw fail(400, 'Password: at least 10 characters.', 'invalid_request');
    const salt = crypto.randomBytes(16).toString('base64');
    const out = await tx(async (db) => {
      const r = await db.query(`INSERT INTO accounts (username, password_hash, kdf_salt, kdf_iterations) VALUES ($1,$2,$3,$4)
        ON CONFLICT (username) DO NOTHING RETURNING *`, [username, hashPassword(b.password), salt, cfg.kdfIterations]);
      if (!r.rowCount) throw fail(409, 'That username is taken.', 'username_taken');
      const s = await newSession(db, r.rows[0].id, b.device_name);
      return { ...s, account: accountView(r.rows[0]) };
    });
    json(res, 201, out);
  }, { public: true });

  add('POST', '/v1/login', async (req, res) => {
    const b = await readJson(req);
    const username = String(b.username || '').trim().toLowerCase();
    if (limiter.over(`lf:${req.ip}`, cfg.limits.loginFail, { add: false }) || limiter.over(`lu:${username}`, [cfg.limits.loginFail[0] * 2, cfg.limits.loginFail[1]], { add: false })) {
      throw fail(429, 'Too many failed sign-ins. Wait 15 minutes and try again.', 'rate_limited');
    }
    const r = await q('SELECT * FROM accounts WHERE username = $1', [username]);
    const a = r.rows[0];
    const ok = verifyPassword(String(b.password || ''), a ? a.password_hash : DUMMY_HASH) && !!a;
    if (!ok) { limiter.add(`lf:${req.ip}`); limiter.add(`lu:${username}`); throw fail(401, 'Wrong username or password.', 'unauthorized'); }
    const s = await newSession(pool, a.id, b.device_name);
    await q('UPDATE accounts SET last_active_at = now(), idle_warned_at = NULL WHERE id = $1', [a.id]);
    json(res, 200, { ...s, account: accountView(a) });
  }, { public: true });

  add('POST', '/v1/logout', async (req, res) => {
    await q('DELETE FROM sessions WHERE id = $1', [req.account.session_id]);
    json(res, 200, { ok: true });
  });

  add('GET', '/v1/account', async (req, res) => json(res, 200, accountView(req.account)));

  // Set the key check once (first device). replace:true starts over with a new passphrase: every synced item
  // and backup is deleted, because nothing encrypted with the old key could be read any more.
  add('PUT', '/v1/account/key-check', async (req, res) => {
    const b = await readJson(req);
    if (typeof b.key_check !== 'string' || b.key_check.length < 20 || b.key_check.length > 1000) throw fail(400, 'key_check is required.', 'invalid_request');
    const a = req.account;
    if (a.key_check && !b.replace) throw fail(409, 'This account already has a sync passphrase. Send replace:true to start over (deletes all synced data and backups).', 'key_check_set');
    await tx(async (db) => {
      if (b.replace) {
        await db.query('DELETE FROM items WHERE account_id = $1', [a.id]);
        await db.query('DELETE FROM backups WHERE account_id = $1', [a.id]);
        await db.query('UPDATE accounts SET items_bytes = 0, backups_bytes = 0 WHERE id = $1', [a.id]);
      }
      await db.query('UPDATE accounts SET key_check = $2 WHERE id = $1', [a.id, b.key_check]);
    });
    if (b.replace) await deleteAccountFiles(a.id);
    json(res, 200, { ok: true, replaced: !!b.replace });
  });

  add('POST', '/v1/account/password', async (req, res) => {
    const b = await readJson(req);
    if (!verifyPassword(String(b.old_password || ''), req.account.password_hash)) throw fail(401, 'Your current password is wrong.', 'unauthorized');
    if (typeof b.new_password !== 'string' || b.new_password.length < 10 || b.new_password.length > 512) throw fail(400, 'Password: at least 10 characters.', 'invalid_request');
    await q('UPDATE accounts SET password_hash = $2 WHERE id = $1', [req.account.id, hashPassword(b.new_password)]);
    await q('DELETE FROM sessions WHERE account_id = $1 AND id <> $2', [req.account.id, req.account.session_id]);
    json(res, 200, { ok: true });
  });

  add('DELETE', '/v1/account', async (req, res) => {
    const b = await readJson(req);
    if (!verifyPassword(String(b.password || ''), req.account.password_hash)) throw fail(401, 'Your password is wrong.', 'unauthorized');
    await q('DELETE FROM accounts WHERE id = $1', [req.account.id]);
    await deleteAccountFiles(req.account.id);
    json(res, 200, { deleted: true });
  });

  add('GET', '/v1/devices', async (req, res) => {
    const r = await q('SELECT id, device_name, created_at, last_seen_at FROM sessions WHERE account_id = $1 ORDER BY last_seen_at DESC', [req.account.id]);
    json(res, 200, { data: r.rows.map((s) => ({ id: String(s.id), name: s.device_name, created_at: s.created_at, last_seen_at: s.last_seen_at, current: String(s.id) === String(req.account.session_id) })) });
  });
  add('DELETE', '/v1/devices/:id', async (req, res, p) => {
    const r = await q('DELETE FROM sessions WHERE id = $1 AND account_id = $2', [Number(p.id) || 0, req.account.id]);
    if (!r.rowCount) throw fail(404, 'No such device.', 'not_found');
    json(res, 200, { revoked: true });
  });

  add('GET', '/v1/usage', async (req, res) => {
    const a = req.account;
    const g = await globalUsed();
    const n = await q('SELECT (SELECT COUNT(*) FROM items WHERE account_id = $1 AND NOT deleted)::int AS items, (SELECT COUNT(*) FROM backups WHERE account_id = $1)::int AS backups', [a.id]);
    json(res, 200, {
      used: usedOf(a), quota: quotaOf(a), items_bytes: Number(a.items_bytes), backups_bytes: Number(a.backups_bytes),
      items: n.rows[0].items, backups: n.rows[0].backups,
      max_upload: cfg.maxUploadBytes, backups_keep: cfg.backupsKeep,
      server: { full: g >= cfg.globalCapBytes },
    });
  });

  /* ---------- sync ---------- */
  add('GET', '/v1/changes', async (req, res, p, url) => {
    const since = Math.max(0, Number(url.searchParams.get('since')) || 0);
    const limit = Math.min(1000, Math.max(1, Number(url.searchParams.get('limit')) || 500));
    const r = await q(`SELECT collection, id, rev, seq, deleted, ciphertext, updated_at FROM items
      WHERE account_id = $1 AND seq > $2 ORDER BY seq LIMIT $3`, [req.account.id, since, limit + 1]);
    const more = r.rows.length > limit;
    const rows = r.rows.slice(0, limit);
    const cursor = rows.length ? Number(rows[rows.length - 1].seq) : since;
    json(res, 200, { items: rows.map((x) => ({ collection: x.collection, id: x.id, rev: x.rev, seq: Number(x.seq), deleted: x.deleted, ciphertext: x.ciphertext, updated_at: x.updated_at })), cursor, more });
  });

  add('PUT', '/v1/items', async (req, res) => {
    const b = await readJson(req, cfg.maxUploadBytes);
    const items = Array.isArray(b.items) ? b.items : null;
    if (!items || !items.length || items.length > 500) throw fail(400, 'Send items: 1 to 500 of {collection, id, base_rev, ciphertext, deleted}.', 'invalid_request');
    for (const it of items) {
      if (!COLLECTION_RE.test(String(it.collection || '')) || !ITEM_ID_RE.test(String(it.id || ''))) throw fail(400, `Bad collection or id: ${String(it.collection).slice(0, 40)}/${String(it.id).slice(0, 130)}`, 'invalid_request');
      if (typeof it.ciphertext !== 'string' || !/^[A-Za-z0-9+/=]*$/.test(it.ciphertext)) throw fail(400, 'ciphertext must be base64.', 'invalid_request');
      if (it.ciphertext.length > cfg.maxItemBytes) throw fail(413, `One item is over ${fmt(cfg.maxItemBytes)}.`, 'too_large');
      if (!Number.isInteger(it.base_rev ?? 0) || (it.base_rev ?? 0) < 0) throw fail(400, 'base_rev must be a whole number (0 for a new item).', 'invalid_request');
    }
    const out = await tx(async (db) => {
      // One writer per account at a time, so seq order equals commit order for that account's readers.
      const a = (await db.query('SELECT * FROM accounts WHERE id = $1 FOR UPDATE', [req.account.id])).rows[0];
      const results = []; const conflicts = []; let delta = 0;
      for (const it of items) {
        const cur = (await db.query('SELECT collection, id, rev, seq, deleted, ciphertext, size, updated_at FROM items WHERE account_id = $1 AND collection = $2 AND id = $3', [a.id, it.collection, it.id])).rows[0];
        const base = it.base_rev || 0;
        if ((cur ? cur.rev : 0) !== base) {
          conflicts.push({ collection: it.collection, id: it.id, current: cur ? { collection: cur.collection, id: cur.id, rev: cur.rev, seq: Number(cur.seq), deleted: cur.deleted, ciphertext: cur.ciphertext, updated_at: cur.updated_at } : null });
          continue;
        }
        const size = it.ciphertext.length;
        const change = size - (cur ? cur.size : 0);
        if (change > 0) {
          if (usedOf(a) + delta + change > quotaOf(a)) throw quotaError(a, change);
          if ((await globalUsed()) + delta + change > cfg.globalCapBytes) throw fullError();
        }
        const r = await db.query(`INSERT INTO items (account_id, collection, id, rev, seq, deleted, ciphertext, size, updated_at)
          VALUES ($1, $2, $3, $4, nextval('item_seq'), $5, $6, $7, now())
          ON CONFLICT (account_id, collection, id) DO UPDATE SET rev = EXCLUDED.rev, seq = EXCLUDED.seq, deleted = EXCLUDED.deleted,
            ciphertext = EXCLUDED.ciphertext, size = EXCLUDED.size, updated_at = now()
          RETURNING rev, seq`, [a.id, it.collection, it.id, base + 1, !!it.deleted, it.ciphertext, size]);
        delta += change;
        results.push({ collection: it.collection, id: it.id, rev: r.rows[0].rev, seq: Number(r.rows[0].seq) });
      }
      if (delta) await db.query('UPDATE accounts SET items_bytes = GREATEST(0, items_bytes + $2) WHERE id = $1', [a.id, delta]);
      return { results, conflicts };
    });
    json(res, out.conflicts.length ? 409 : 200, { ...out, ...(out.conflicts.length ? { error: { message: `${out.conflicts.length} item(s) changed on the server since you last synced; merge and retry.`, type: 'conflict', code: 409 } } : {}) });
  });

  /* ---------- backups ---------- */
  add('GET', '/v1/backups', async (req, res) => {
    const r = await q('SELECT id, name, kind, size, sha256, created_at FROM backups WHERE account_id = $1 ORDER BY created_at DESC', [req.account.id]);
    json(res, 200, { data: r.rows.map((x) => ({ ...x, size: Number(x.size) })), keep: cfg.backupsKeep });
  });

  add('POST', '/v1/backups', async (req, res, p, url) => {
    const a = req.account;
    const name = String(url.searchParams.get('name') || 'backup').replace(/[^\w .:-]/g, '').slice(0, 100) || 'backup';
    const kind = String(url.searchParams.get('kind') || 'core').replace(/[^a-z0-9-]/g, '').slice(0, 20) || 'core';
    if ((await globalUsed()) >= cfg.globalCapBytes) { req.resume(); throw fullError(); }
    const room = Math.max(0, quotaOf(a) - usedOf(a));
    const limit = Math.min(cfg.maxUploadBytes, room, Math.max(0, cfg.globalCapBytes - (await globalUsed())));
    const declared = Number(req.headers['content-length'] || 0);
    if (declared > cfg.maxUploadBytes) { req.resume(); throw fail(413, `A backup can be at most ${fmt(cfg.maxUploadBytes)}.`, 'too_large'); }
    if (declared > room) { req.resume(); throw quotaError(a, declared); }
    const dir = path.join(backupDir, String(a.id));
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const id = crypto.randomUUID();
    const tmp = path.join(dir, `.${id}.part`);
    const hash = crypto.createHash('sha256');
    let size = 0;
    await new Promise((resolve, reject) => {
      const out = fs.createWriteStream(tmp, { mode: 0o600 });
      let failed = null;
      req.on('data', (c) => {
        if (failed) return;
        size += c.length;
        if (size > limit) {
          failed = size > cfg.maxUploadBytes ? fail(413, `A backup can be at most ${fmt(cfg.maxUploadBytes)}.`, 'too_large')
            : size > room ? quotaError(a, size) : fullError();
          out.destroy(); fs.rm(tmp, { force: true }, () => {}); reject(failed); req.resume(); return;
        }
        hash.update(c);
        if (!out.write(c)) { req.pause(); out.once('drain', () => req.resume()); }
      });
      req.on('end', () => { if (!failed) out.end(resolve); });
      req.on('error', (e) => { out.destroy(); fs.rm(tmp, { force: true }, () => {}); reject(e); });
      out.on('error', (e) => { if (!failed) { failed = e; reject(e); } });
    });
    if (!size) { fs.rmSync(tmp, { force: true }); throw fail(400, 'Empty backup.', 'invalid_request'); }
    let removed = [];
    try {
      removed = await tx(async (db) => {
        const cur = (await db.query('SELECT * FROM accounts WHERE id = $1 FOR UPDATE', [a.id])).rows[0];
        if (usedOf(cur) + size > quotaOf(cur)) throw quotaError(cur, size);
        if ((await globalUsed()) + size > cfg.globalCapBytes) throw fullError();
        await db.query('INSERT INTO backups (id, account_id, name, kind, size, sha256) VALUES ($1,$2,$3,$4,$5,$6)', [id, a.id, name, kind, size, hash.digest('hex')]);
        // Keep the newest N of this kind.
        const old = await db.query(`DELETE FROM backups WHERE id IN (SELECT id FROM backups WHERE account_id = $1 AND kind = $2
          ORDER BY created_at DESC, id OFFSET $3) RETURNING id, size`, [a.id, kind, cfg.backupsKeep]);
        const freed = old.rows.reduce((s, x) => s + Number(x.size), 0);
        await db.query('UPDATE accounts SET backups_bytes = GREATEST(0, backups_bytes + $2) WHERE id = $1', [a.id, size - freed]);
        return old.rows.map((x) => x.id);
      });
    } catch (e) { fs.rmSync(tmp, { force: true }); throw e; }
    fs.renameSync(tmp, path.join(dir, id));
    for (const r of removed) fs.rmSync(path.join(dir, r), { force: true });
    json(res, 201, { id, name, kind, size, created_at: new Date().toISOString(), removed });
  });

  add('GET', '/v1/backups/:id', async (req, res, p) => {
    const r = await q('SELECT id, size FROM backups WHERE id::text = $1 AND account_id = $2', [p.id, req.account.id]);
    if (!r.rowCount) throw fail(404, 'No such backup.', 'not_found');
    const file = path.join(backupDir, String(req.account.id), r.rows[0].id);
    if (!fs.existsSync(file)) throw fail(410, 'This backup file is missing on the server.', 'gone');
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': Number(r.rows[0].size), 'cache-control': 'no-store' });
    fs.createReadStream(file).pipe(res);
  });

  add('DELETE', '/v1/backups/:id', async (req, res, p) => {
    const r = await tx(async (db) => {
      const d = await db.query('DELETE FROM backups WHERE id::text = $1 AND account_id = $2 RETURNING id, size', [p.id, req.account.id]);
      if (d.rowCount) await db.query('UPDATE accounts SET backups_bytes = GREATEST(0, backups_bytes - $2) WHERE id = $1', [req.account.id, Number(d.rows[0].size)]);
      return d;
    });
    if (!r.rowCount) throw fail(404, 'No such backup.', 'not_found');
    fs.rmSync(path.join(backupDir, String(req.account.id), r.rows[0].id), { force: true });
    json(res, 200, { deleted: true });
  });

  /* ---------- dispatch ---------- */
  async function handle(req, res) {
    const url = new URL(req.url, 'http://cloud');
    // Bearer tokens only, never cookies, so any origin may call (the web app on any address, a self-hosted app).
    res.setHeader('access-control-allow-origin', '*');
    res.setHeader('access-control-allow-headers', 'authorization, content-type');
    res.setHeader('access-control-allow-methods', 'GET, POST, PUT, DELETE, OPTIONS');
    res.setHeader('access-control-max-age', '600');
    res.setHeader('x-content-type-options', 'nosniff');
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
    // The relay has its own per-address and per-id limits (it carries chat streams, so many small requests).
    if (relay && url.pathname.startsWith('/v1/relay') && relay.handle(req, res, url)) return;
    if (relay && req.method === 'GET' && url.pathname === '/link') return phoneRelay.serveLinkPage(req, res);
    req.ip = clientIp(req);
    if (limiter.over(`rq:${req.ip}`, cfg.limits.request)) throw fail(429, 'Too many requests. Slow down.', 'rate_limited');
    let hit = null; let params = {};
    for (const r of routes) {
      if (r.method !== req.method) continue;
      const m = url.pathname.match(r.re);
      if (!m) continue;
      hit = r; r.keys.forEach((k, i) => { params[k] = decodeURIComponent(m[i + 1]); }); break;
    }
    if (!hit) {
      if (req.method === 'GET' && url.pathname === '/') {
        if (/^https?:\/\//.test(cfg.homeUrl)) { res.writeHead(302, { location: cfg.homeUrl }); return res.end(); }
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'", 'cache-control': 'no-cache' });
        return res.end(homePage(cfg, req));
      }
      throw fail(404, `No route for ${req.method} ${url.pathname}`, 'not_found');
    }
    if (!hit.opts.public) {
      req.account = await authenticate(req);
      if (!req.account) throw fail(401, 'Not signed in to Teknik Cloud (send Authorization: Bearer tc_...).', 'unauthorized');
    }
    await hit.handler(req, res, params, url);
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((e) => {
      if (!e.status || e.status >= 500 && e.status !== 507) console.error('[cloud]', req.method, req.url, e);
      if (!res.headersSent) json(res, e.status || 500, { error: { message: e.status ? e.message : 'internal error', type: e.type || 'error', code: e.status || 500 } });
      else res.end();
    });
  });
  server.headersTimeout = 60000;
  server.requestTimeout = 15 * 60e3;
  server.on('close', () => { clearInterval(sweepTimer); if (relay) relay.close(); });
  return server;
}

/* ---------- database ---------- */
function createPool(cfg) {
  const { Pool } = require('pg');
  const p = new Pool({ connectionString: cfg.databaseUrl, max: 8 });
  p.on('error', (err) => console.error('[cloud db] idle client error', err.message));
  return p;
}
async function migrate(pool) {
  await pool.query('CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
  const dir = path.join(__dirname, 'migrations');
  const done = new Set((await pool.query('SELECT name FROM schema_migrations')).rows.map((r) => r.name));
  const applied = [];
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    if (done.has(file)) continue;
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await c.query(fs.readFileSync(path.join(dir, file), 'utf8'));
      await c.query('INSERT INTO schema_migrations (name) VALUES ($1)', [file]);
      await c.query('COMMIT');
      applied.push(file);
    } catch (e) { await c.query('ROLLBACK'); throw new Error(`migration ${file} failed: ${e.message}`); } finally { c.release(); }
  }
  return applied;
}

// Self-hosting (Docker): CLOUD_CREATE_DB=1 creates the database on first start when the user may do so.
async function ensureDatabase(cfg) {
  const { Client } = require('pg');
  const c = new Client({ connectionString: cfg.databaseUrl });
  try { await c.connect(); await c.end(); return false; } catch (e) {
    if (e.code !== '3D000') throw e;
  }
  const u = new URL(cfg.databaseUrl);
  const name = decodeURIComponent(u.pathname.slice(1));
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error(`refusing to create database with name ${name}`);
  u.pathname = '/postgres';
  const admin = new Client({ connectionString: u.toString() });
  await admin.connect();
  try { await admin.query(`CREATE DATABASE ${name}`); } finally { await admin.end(); }
  return true;
}

async function main() {
  const cfg = cfgLib.load();
  if (process.env.CLOUD_CREATE_DB === '1' && await ensureDatabase(cfg)) console.log('[cloud] created the database');
  const pool = createPool(cfg);
  const applied = await migrate(pool);
  if (applied.length) console.log('[cloud] applied migrations:', applied.join(', '));
  const server = createApp(cfg, pool);
  server.listen(cfg.port, cfg.host, () => console.log(`[cloud] Teknik Cloud listening on ${cfg.host}:${cfg.port} (quota ${fmt(cfg.quotaBytes)}/account, cap ${fmt(cfg.globalCapBytes)})`));
  const stop = () => { server.close(() => pool.end().then(() => process.exit(0))); setTimeout(() => process.exit(0), 5000).unref(); };
  process.on('SIGTERM', stop); process.on('SIGINT', stop);
}

if (require.main === module) main().catch((e) => { console.error(e); process.exit(1); });
module.exports = { createApp, createPool, migrate, hashPassword, verifyPassword, clientIp, VERSION };
