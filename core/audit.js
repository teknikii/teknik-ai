'use strict';
// S10: append-only audit log of security-relevant events (logins, 2FA, keys, providers, connectors,
// MCP servers, plugins, approvals, settings, crew). Writes never throw and never store secrets.
// Retention: 180 days; the database refuses edits and refuses deletes of younger rows (migration 012).
const db = require('./db');

const RETENTION_DAYS = 180;
// Any detail key that looks like a credential is dropped, whatever its value.
const SECRET_KEY = /(pass(word)?|secret|token|api_?key|^key$|cookie|authorization|credential|private|recovery|code|otp|ticket|signature|header|env)/i;
const KEEP = new Set(['key_id', 'prefix', 'scopes', 'scope', 'kind', 'name', 'id', 'tool', 'decision', 'method', 'count', 'bytes', 'dry_run']);

function clean(v, depth = 0) {
  if (v == null || depth > 3) return v == null ? null : '[...]';
  if (typeof v === 'string') return v.length > 200 ? v.slice(0, 200) + '...' : v;
  if (typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.slice(0, 20).map((x) => clean(x, depth + 1));
  const out = {};
  for (const [k, x] of Object.entries(v)) {
    if (!KEEP.has(k) && SECRET_KEY.test(k)) continue;
    out[k] = clean(x, depth + 1);
  }
  return out;
}

function ipOf(req) {
  if (!req || !req.headers) return null;
  return String(req.headers['x-forwarded-for'] || (req.socket && req.socket.remoteAddress) || '').split(',')[0].trim().slice(0, 64) || null;
}
function actorOf(req, user) {
  const u = user || (req && req.user);
  if (!u) return req ? 'anonymous' : 'system';
  if (u.via === 'key') return `key:${u.keyId}`;
  return u.via || 'session';
}

/**
 * record(req, action, {target, details, userId, user})
 * req may be null for background events (then actor = 'system' unless user is given).
 */
async function record(req, action, opts = {}) {
  try {
    const user = opts.user || (req && req.user) || null;
    const userId = opts.userId != null ? opts.userId : (user ? user.userId : null);
    await db.query(
      `INSERT INTO audit_log (user_id, actor, action, target, details, ip, user_agent) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [userId, actorOf(req, user), String(action).slice(0, 80), opts.target != null ? String(opts.target).slice(0, 200) : null,
        JSON.stringify(clean(opts.details || {})), ipOf(req), req && req.headers ? String(req.headers['user-agent'] || '').slice(0, 300) || null : null]);
  } catch (e) {
    console.error('[audit] write failed:', e.message);
  }
}
// Fire-and-forget form for one-line hooks in request handlers.
function event(req, action, target, details) { record(req, action, { target, details }); }

async function list(userId, { action, since, until, before, limit, includeAnonymous = false } = {}) {
  const n = Math.min(Math.max(Number(limit) || 100, 1), 500);
  const r = await db.query(
    `SELECT id, actor, action, target, details, ip, user_agent, at FROM audit_log
     WHERE (user_id = $1 OR ($7::boolean AND user_id IS NULL))
       AND ($2::text IS NULL OR action = $2 OR action LIKE $2 || '.%')
       AND ($3::timestamptz IS NULL OR at >= $3) AND ($4::timestamptz IS NULL OR at < $4)
       AND ($5::bigint IS NULL OR id < $5)
     ORDER BY id DESC LIMIT $6`,
    [userId, action || null, since || null, until || null, before || null, n, !!includeAnonymous]);
  return r.rows;
}

async function prune(days = RETENTION_DAYS) {
  const d = Math.max(Number(days) || RETENTION_DAYS, RETENTION_DAYS); // never shorter than the guard allows
  const r = await db.query(`DELETE FROM audit_log WHERE at < now() - ($1 || ' days')::interval`, [String(d)]);
  return r.rowCount;
}

let timer = null;
function startPruner() {
  if (timer || process.env.NODE_ENV === 'test') return;
  const run = () => prune().then((n) => { if (n) console.log(`[audit] pruned ${n} rows older than ${RETENTION_DAYS} days`); }).catch((e) => console.error('[audit] prune', e.message));
  setTimeout(run, 60 * 1000).unref();
  timer = setInterval(run, 24 * 3600 * 1000); timer.unref();
}

module.exports = { record, event, list, prune, startPruner, clean, RETENTION_DAYS };
