'use strict';
// Uploaded and generated files. Bytes on disk under data/files/<uuid>, metadata in Postgres.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('./config');
const db = require('./db');

const DIR = process.env.TEKNIK_FILES_DIR || path.join(config.ROOT, 'data', 'files');
fs.mkdirSync(DIR, { recursive: true });
const MAX = 25 * 1024 * 1024;

// ---------- S11: per-user storage quota ----------
function defaultQuotaMb() {
  const v = Number(process.env.TEKNIK_FILE_QUOTA_MB);
  return Number.isFinite(v) && v > 0 ? Math.floor(v) : 2048;
}
const mb = (n) => `${(n / 1048576).toFixed(n >= 1048576 * 10 ? 0 : 1)} MB`;

// {used, quota, files} in bytes for one user.
async function usage(userId) {
  const r = await db.query(
    `SELECT COALESCE(SUM(f.size), 0)::bigint AS used, COUNT(f.id)::int AS files, MAX(u.file_quota_mb) AS quota_mb
     FROM users u LEFT JOIN files f ON f.user_id = u.id WHERE u.id = $1`, [userId]);
  const row = r.rows[0] || {};
  const quotaMb = row.quota_mb != null ? Number(row.quota_mb) : defaultQuotaMb();
  return { used: Number(row.used || 0), quota: quotaMb * 1048576, quota_mb: quotaMb, custom: row.quota_mb != null, files: Number(row.files || 0) };
}

async function setQuota(userId, quotaMb) {
  const v = quotaMb == null ? null : Math.floor(Number(quotaMb));
  if (v != null && !(v >= 1 && v <= 10 * 1024 * 1024)) throw Object.assign(new Error('quota must be between 1 MB and 10 TB, or null for the default'), { status: 400 });
  await db.query('UPDATE users SET file_quota_mb = $2 WHERE id = $1', [userId, v]);
  return usage(userId);
}

async function save(userId, name, mime, buf) {
  if (buf.length > MAX) throw Object.assign(new Error('file too large (25 MB max)'), { status: 413 });
  const u = await usage(userId);
  if (u.used + buf.length > u.quota) {
    throw Object.assign(new Error(`Storage full: you are using ${mb(u.used)} of ${mb(u.quota)}, and this file needs ${mb(buf.length)}. Delete old files or ask the owner to raise your quota.`),
      { status: 413, type: 'quota_exceeded' });
  }
  const sha = crypto.createHash('sha256').update(buf).digest('hex');
  const r = await db.query(
    'INSERT INTO files (user_id, name, mime, size, sha256) VALUES ($1,$2,$3,$4,$5) RETURNING id, name, mime, size',
    [userId, String(name || 'file').slice(0, 200), String(mime || 'application/octet-stream').slice(0, 100), buf.length, sha]);
  const f = r.rows[0];
  fs.writeFileSync(path.join(DIR, f.id), buf);
  return { ...f, size: Number(f.size), url: `/api/files/${f.id}` };
}

async function meta(userId, id) {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  const r = await db.query('SELECT id, name, mime, size FROM files WHERE id = $1 AND user_id = $2', [id, userId]);
  return r.rows[0] || null;
}

const filePath = (id) => path.join(DIR, id);

// Replace /api/files/<id> image URLs in content parts with data URLs the model server understands.
async function inlineImages(userId, content) {
  if (!Array.isArray(content)) return content;
  const out = [];
  for (const p of content) {
    const url = p && p.type === 'image_url' && p.image_url && p.image_url.url;
    const m = typeof url === 'string' && url.match(/^\/api\/files\/([0-9a-f-]{36})$/i);
    if (m) {
      const f = await meta(userId, m[1]);
      if (f && fs.existsSync(filePath(f.id))) {
        out.push({ type: 'image_url', image_url: { url: `data:${f.mime};base64,${fs.readFileSync(filePath(f.id)).toString('base64')}` } });
        continue;
      }
      out.push({ type: 'text', text: '[image no longer available]' });
      continue;
    }
    out.push(p);
  }
  return out;
}

// ---------- S11: cleanup of files nothing points at ----------
// A file is referenced when a message mentions /api/files/<id> or it belongs to a project.
// Only files older than `days` (default 30) are candidates.
async function orphans(userId, days = 30) {
  const r = await db.query(
    `WITH refs AS (
       SELECT DISTINCT (regexp_matches(m.content::text, '/api/files/([0-9a-fA-F-]{36})', 'g'))[1]::uuid AS id
       FROM messages m JOIN conversations c ON c.id = m.conversation_id
       WHERE c.user_id = $1 AND m.content::text LIKE '%/api/files/%')
     SELECT f.id, f.name, f.mime, f.size, f.created_at FROM files f
     WHERE f.user_id = $1 AND f.created_at < now() - ($2 || ' days')::interval
       AND NOT EXISTS (SELECT 1 FROM project_files pf WHERE pf.file_id = f.id)
       AND NOT EXISTS (SELECT 1 FROM refs WHERE refs.id = f.id)
     ORDER BY f.created_at`, [userId, String(Math.max(Number(days) || 30, 1))]);
  return r.rows.map((f) => ({ ...f, size: Number(f.size) }));
}

// Deletes the given ids, but only those still orphaned (re-checked now). Returns what was removed.
async function removeOrphans(userId, ids, days = 30) {
  const still = new Map((await orphans(userId, days)).map((f) => [f.id, f]));
  const removed = [];
  for (const id of ids || []) {
    const f = still.get(id);
    if (!f) continue;
    await db.query('DELETE FROM files WHERE id = $1 AND user_id = $2', [id, userId]);
    try { fs.unlinkSync(filePath(id)); } catch { /* already gone */ }
    removed.push(f);
  }
  return removed;
}

module.exports = { save, meta, filePath, inlineImages, MAX, usage, setQuota, orphans, removeOrphans, defaultQuotaMb };
