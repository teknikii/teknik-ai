'use strict';
// S10 audit log + S11 storage (quota, usage, cleanup of unreferenced files).
const db = require('../db');
const audit = require('../audit');
const files = require('../files');
const { json, error, readJson } = require('../http');

const OWNER = () => process.env.TEKNIK_OWNER || 'owner';
const isOwner = (req) => req.user && req.user.userName === OWNER();

function register(router) {
  audit.startPruner();

  // Your own security events, newest first. Admin scope (unmapped /api path).
  router.add('GET', '/api/audit', async (req, res, params, url) => {
    const q = url.searchParams;
    const before = q.get('before') ? Number(q.get('before')) || null : null;
    const data = await audit.list(req.user.userId, { action: q.get('action') || null, since: q.get('since') || null, until: q.get('until') || null, before, limit: q.get('limit'), includeAnonymous: isOwner(req) });
    json(res, 200, { data, retention_days: audit.RETENTION_DAYS, next_before: data.length ? data[data.length - 1].id : null });
  });

  // Storage used vs quota, for the Settings page. Files scope.
  router.add('GET', '/api/storage', async (req, res) => json(res, 200, await files.usage(req.user.userId)), { scope: 'files' });

  // Dry run: files nothing references, older than ?days (default 30).
  router.add('GET', '/api/storage/cleanup', async (req, res, params, url) => {
    const days = Number(url.searchParams.get('days')) || 30;
    const list = await files.orphans(req.user.userId, days);
    json(res, 200, { dry_run: true, days, count: list.length, bytes: list.reduce((n, f) => n + f.size, 0), files: list });
  });

  // Delete files from a dry run: {ids:[...], days?, confirm:true}. Only still-orphaned ids are removed.
  router.add('POST', '/api/storage/cleanup', async (req, res) => {
    const b = await readJson(req);
    if (b.confirm !== true || !Array.isArray(b.ids)) return error(res, 400, 'send {ids:[...], confirm:true} from a dry run (GET /api/storage/cleanup)', 'invalid_request');
    const removed = await files.removeOrphans(req.user.userId, b.ids.map(String).slice(0, 5000), Number(b.days) || 30);
    const bytes = removed.reduce((n, f) => n + f.size, 0);
    audit.event(req, 'files.cleanup', null, { count: removed.length, bytes, dry_run: false });
    json(res, 200, { removed: removed.length, bytes, skipped: b.ids.length - removed.length });
  });

  // Owner sets a user's quota (null = server default).
  router.add('PUT', '/api/admin/users/:name/quota', async (req, res, { name }) => {
    if (!isOwner(req)) return error(res, 403, 'only the owner can change quotas', 'forbidden');
    const u = await db.query('SELECT id FROM users WHERE name = $1', [name]);
    if (!u.rowCount) return error(res, 404, 'user not found', 'not_found');
    const b = await readJson(req);
    const r = await files.setQuota(u.rows[0].id, b.quota_mb ?? null);
    audit.event(req, 'files.quota', `user:${name}`, { quota_mb: b.quota_mb ?? null });
    json(res, 200, r);
  });
}

module.exports = { register };
