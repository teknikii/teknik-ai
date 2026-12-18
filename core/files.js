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

async function save(userId, name, mime, buf) {
  if (buf.length > MAX) throw Object.assign(new Error('file too large (25 MB max)'), { status: 413 });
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

module.exports = { save, meta, filePath, inlineImages, MAX };
