'use strict';
// Bring-your-own AI providers stored in Core (per user). Keys are encrypted at rest and never returned.
const db = require('./db');
const secrets = require('./secrets');

let P = null; // the shared provider layer (ESM), loaded once
const lib = () => P || (P = import('../packages/providers/index.js'));

const COLS = 'id, name, slug, kind, preset, base_url, key_last4, (key_enc IS NOT NULL) AS has_key, default_model, thinking, enabled, models, created_at, updated_at';

function slugify(name) {
  const s = String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
  return s || 'provider';
}

async function uniqueSlug(userId, name, exceptId = 0) {
  const base = slugify(name); let slug = base;
  for (let i = 2; ; i++) {
    const r = await db.query('SELECT 1 FROM providers WHERE user_id = $1 AND slug = $2 AND id <> $3', [userId, slug, exceptId]);
    if (!r.rowCount) return slug;
    slug = `${base}-${i}`;
  }
}

function bad(msg) { return Object.assign(new Error(msg), { status: 400, type: 'invalid_request' }); }

function validUrl(u) {
  try { const x = new URL(String(u)); return ['http:', 'https:'].includes(x.protocol) ? String(u).replace(/\/+$/, '') : null; } catch { return null; }
}

async function list(userId) {
  return (await db.query(`SELECT ${COLS} FROM providers WHERE user_id = $1 ORDER BY id`, [userId])).rows;
}

async function get(userId, id) {
  const r = await db.query(`SELECT ${COLS} FROM providers WHERE user_id = $1 AND id = $2`, [userId, Number(id) || 0]);
  return r.rows[0] || null;
}

async function create(userId, b) {
  const kind = b.kind === 'anthropic' ? 'anthropic' : (b.kind === undefined || b.kind === 'openai' ? 'openai' : null);
  if (!kind) throw bad('kind must be openai or anthropic');
  const baseUrl = validUrl(b.base_url);
  if (!baseUrl) throw bad('base_url must be an http(s) URL');
  const name = String(b.name || '').trim().slice(0, 60) || 'Provider';
  const key = typeof b.api_key === 'string' && b.api_key.trim() ? b.api_key.trim() : null;
  const r = await db.query(
    `INSERT INTO providers (user_id, name, slug, kind, preset, base_url, key_enc, key_last4, default_model, thinking, enabled, models)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING ${COLS}`,
    [userId, name, await uniqueSlug(userId, name), kind, b.preset ? String(b.preset).slice(0, 40) : null, baseUrl,
      key ? secrets.encrypt(key) : null, key ? key.slice(-4) : null, b.default_model ? String(b.default_model).slice(0, 200) : null,
      !!b.thinking, b.enabled !== false, JSON.stringify(Array.isArray(b.models) ? b.models.slice(0, 500).map(String) : [])]);
  return r.rows[0];
}

async function update(userId, id, b) {
  const cur = await db.query('SELECT * FROM providers WHERE user_id = $1 AND id = $2', [userId, Number(id) || 0]);
  if (!cur.rowCount) return null;
  const p = cur.rows[0];
  const next = { ...p };
  if ('name' in b) { next.name = String(b.name || '').trim().slice(0, 60) || p.name; if (next.name !== p.name) next.slug = await uniqueSlug(userId, next.name, p.id); }
  if ('kind' in b) { if (!['openai', 'anthropic'].includes(b.kind)) throw bad('kind must be openai or anthropic'); next.kind = b.kind; }
  if ('base_url' in b) { next.base_url = validUrl(b.base_url); if (!next.base_url) throw bad('base_url must be an http(s) URL'); }
  if ('api_key' in b) {
    const key = typeof b.api_key === 'string' ? b.api_key.trim() : '';
    next.key_enc = key ? secrets.encrypt(key) : null; next.key_last4 = key ? key.slice(-4) : null;
  }
  if ('default_model' in b) next.default_model = b.default_model ? String(b.default_model).slice(0, 200) : null;
  if ('thinking' in b) next.thinking = !!b.thinking;
  if ('enabled' in b) next.enabled = !!b.enabled;
  if ('preset' in b) next.preset = b.preset ? String(b.preset).slice(0, 40) : null;
  if ('models' in b && Array.isArray(b.models)) next.models = b.models.slice(0, 500).map(String);
  const r = await db.query(
    `UPDATE providers SET name=$3, slug=$4, kind=$5, base_url=$6, key_enc=$7, key_last4=$8, default_model=$9, thinking=$10, enabled=$11, preset=$12, models=$13, updated_at=now()
     WHERE user_id=$1 AND id=$2 RETURNING ${COLS}`,
    [userId, p.id, next.name, next.slug, next.kind, next.base_url, next.key_enc, next.key_last4, next.default_model, next.thinking, next.enabled, next.preset, JSON.stringify(next.models || [])]);
  return r.rows[0];
}

async function remove(userId, id) {
  const r = await db.query('DELETE FROM providers WHERE user_id = $1 AND id = $2', [userId, Number(id) || 0]);
  return r.rowCount > 0;
}

// The object the shared provider layer needs (with the decrypted key). Never send this to a client.
async function runtime(userId, id) {
  const r = await db.query('SELECT * FROM providers WHERE user_id = $1 AND id = $2', [userId, Number(id) || 0]);
  if (!r.rowCount) return null;
  return toRuntime(r.rows[0]);
}

function toRuntime(row) {
  return { id: row.id, slug: row.slug, name: row.name, kind: row.kind, baseUrl: row.base_url, apiKey: row.key_enc ? secrets.decrypt(row.key_enc) : '', thinking: row.thinking, defaultModel: row.default_model, enabled: row.enabled, models: row.models || [] };
}

async function bySlug(userId, slug) {
  const r = await db.query('SELECT * FROM providers WHERE user_id = $1 AND slug = $2 AND enabled', [userId, slug]);
  return r.rowCount ? toRuntime(r.rows[0]) : null;
}

async function firstEnabled(userId) {
  const r = await db.query('SELECT * FROM providers WHERE user_id = $1 AND enabled AND default_model IS NOT NULL ORDER BY id LIMIT 1', [userId]);
  return r.rowCount ? toRuntime(r.rows[0]) : null;
}

async function testConnection(p) {
  const { listModels } = await lib();
  try {
    const models = await listModels(p, AbortSignal.timeout(10000));
    return { ok: true, models: models.slice(0, 500) };
  } catch (e) {
    return { ok: false, error: e.message, type: e.type || 'provider_error', status: e.status || 0 };
  }
}

async function refreshModels(userId, id) {
  const p = await runtime(userId, id);
  if (!p) return null;
  const t = await testConnection(p);
  if (t.ok) await db.query('UPDATE providers SET models = $3, updated_at = now() WHERE user_id = $1 AND id = $2', [userId, p.id, JSON.stringify(t.models)]);
  return t;
}

module.exports = { lib, list, get, create, update, remove, runtime, bySlug, firstEnabled, testConnection, refreshModels, toRuntime };
