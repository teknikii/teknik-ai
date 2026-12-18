'use strict';
const fs = require('fs');
const auth = require('../auth');
const db = require('../db');
const files = require('../files');
const settings = require('../settings');
const { json, error, readJson, readBody } = require('../http');

// Login throttle: 10 failures per IP per 15 minutes.
const fails = new Map();
function throttled(ip) {
  const now = Date.now();
  const list = (fails.get(ip) || []).filter((t) => now - t < 15 * 60 * 1000);
  fails.set(ip, list);
  return list.length >= 10;
}

function clientIp(req) { return String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim(); }

function register(router) {
  router.add('POST', '/api/auth/login', async (req, res) => {
    const ip = clientIp(req);
    if (throttled(ip)) return error(res, 429, 'too many attempts, wait 15 minutes', 'rate_limited');
    const b = await readJson(req);
    const u = typeof b.password === 'string' && b.password ? await auth.login(b.password) : null;
    if (!u) { fails.get(ip).push(Date.now()); return error(res, 401, 'wrong password', 'unauthorized'); }
    const s = await auth.createSession(u.userId, req.headers['user-agent']);
    const secure = (req.headers['x-forwarded-proto'] || '') === 'https' ? '; Secure' : '';
    res.setHeader('set-cookie', `tk_session=${s.secret}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${s.maxAge}${secure}`);
    json(res, 200, { user: { name: u.userName } });
  }, { public: true });

  router.add('POST', '/api/auth/logout', async (req, res) => {
    await auth.destroySession(req);
    res.setHeader('set-cookie', 'tk_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
    json(res, 200, { ok: true });
  }, { public: true });

  router.add('GET', '/api/me', async (req, res) => json(res, 200, { user: { name: req.user.userName }, via: req.user.via }));

  // API keys
  router.add('GET', '/api/keys', async (req, res) => {
    const r = await db.query('SELECT id, name, prefix, created_at, last_used_at FROM api_keys WHERE user_id = $1 AND revoked_at IS NULL ORDER BY id', [req.user.userId]);
    json(res, 200, { data: r.rows });
  });
  router.add('POST', '/api/keys', async (req, res) => {
    const b = await readJson(req);
    const name = String(b.name || 'key').slice(0, 60);
    const key = await auth.createApiKey(req.user.userName, name);
    const r = await db.query('SELECT id FROM api_keys WHERE hash = $1', [auth.sha256(key)]);
    json(res, 201, { id: r.rows[0].id, name, key });
  });
  router.add('DELETE', '/api/keys/:id', async (req, res, { id }) => {
    const r = await db.query('UPDATE api_keys SET revoked_at = now() WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL', [Number(id) || 0, req.user.userId]);
    if (!r.rowCount) return error(res, 404, 'key not found', 'not_found');
    json(res, 200, { revoked: true });
  });

  // Files
  router.add('POST', '/api/files', async (req, res, params, url) => {
    const buf = await readBody(req);
    if (!buf.length) return error(res, 400, 'empty file', 'invalid_request');
    const mime = String(req.headers['content-type'] || 'application/octet-stream').split(';')[0];
    json(res, 201, await files.save(req.user.userId, url.searchParams.get('name') || 'upload', mime, buf));
  });
  router.add('GET', '/api/files/:id', async (req, res, { id }) => {
    const f = await files.meta(req.user.userId, id);
    if (!f || !fs.existsSync(files.filePath(f.id))) return error(res, 404, 'file not found', 'not_found');
    res.writeHead(200, {
      'content-type': f.mime, 'content-length': f.size, 'cache-control': 'private, max-age=31536000, immutable',
      'content-disposition': `inline; filename="${f.name.replace(/[^\w.\- ]/g, '_')}"`, 'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'; sandbox",
    });
    fs.createReadStream(files.filePath(f.id)).pipe(res);
  });

  // Memories
  router.add('GET', '/api/memories', async (req, res, params, url) => {
    const q = url.searchParams.get('q');
    const r = q
      ? await db.query(`SELECT id, text, created_at FROM memories WHERE user_id = $1 AND (tsv @@ websearch_to_tsquery('english', $2) OR text ILIKE '%' || $2 || '%') ORDER BY id DESC LIMIT 100`, [req.user.userId, q])
      : await db.query('SELECT id, text, created_at FROM memories WHERE user_id = $1 ORDER BY id DESC LIMIT 500', [req.user.userId]);
    json(res, 200, { data: r.rows });
  });
  router.add('POST', '/api/memories', async (req, res) => {
    const b = await readJson(req);
    const text = String(b.text || '').trim().slice(0, 1000);
    if (!text) return error(res, 400, 'text required', 'invalid_request');
    const r = await db.query('INSERT INTO memories (user_id, text) VALUES ($1, $2) RETURNING id, text, created_at', [req.user.userId, text]);
    json(res, 201, r.rows[0]);
  });
  router.add('DELETE', '/api/memories/:id', async (req, res, { id }) => {
    const r = await db.query('DELETE FROM memories WHERE id = $1 AND user_id = $2', [Number(id) || 0, req.user.userId]);
    if (!r.rowCount) return error(res, 404, 'memory not found', 'not_found');
    json(res, 200, { deleted: true });
  });

  // Settings
  router.add('GET', '/api/settings', async (req, res) => json(res, 200, await settings.get(req.user.userId)));
  router.add('PATCH', '/api/settings', async (req, res) => json(res, 200, await settings.patch(req.user.userId, await readJson(req))));
}

module.exports = { register };
