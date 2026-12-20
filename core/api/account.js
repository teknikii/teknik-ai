'use strict';
const fs = require('fs');
const audit = require('../audit');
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

async function startSession(req, res, user) {
  const s = await auth.createSession(user.userId, req.headers['user-agent']);
  const secure = (req.headers['x-forwarded-proto'] || '') === 'https' ? '; Secure' : '';
  res.setHeader('set-cookie', `tk_session=${s.secret}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${s.maxAge}${secure}`);
}

// Security settings change how you sign in, so they need the web session (not an API key),
// and the risky ones also need the password.
function needSession(req, res) {
  if (req.user.via === 'session') return true;
  error(res, 403, 'security settings need a signed-in browser session, not an API key', 'forbidden');
  return false;
}
async function checkPassword(req, b) {
  if (typeof b.password !== 'string' || !b.password) return false;
  const u = await auth.login(b.password);
  return !!u && u.userId === req.user.userId;
}

function clientIp(req) { return String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim(); }

function register(router) {
  router.add('POST', '/api/auth/login', async (req, res) => {
    const ip = clientIp(req);
    if (throttled(ip)) return error(res, 429, 'too many attempts, wait 15 minutes', 'rate_limited');
    const b = await readJson(req);
    const r = typeof b.password === 'string' && b.password ? await auth.passwordStep(b.password) : null;
    if (!r) { fails.get(ip).push(Date.now()); audit.event(req, 'auth.login_failed', null, { method: 'password' }); return error(res, 401, 'wrong password', 'unauthorized'); }
    // Two-factor accounts get a short-lived single-use ticket, not a session.
    if (r.needs_2fa) return json(res, 200, { needs_2fa: true, ticket: r.ticket, methods: r.methods });
    await startSession(req, res, r.user);
    audit.record(req, 'auth.login', { user: { userId: r.user.userId, via: 'session' }, details: { method: 'password' } });
    json(res, 200, { user: { name: r.user.userName } });
  }, { public: true });

  // Second step: {ticket, code} or {ticket, recovery_code}
  router.add('POST', '/api/auth/2fa', async (req, res) => {
    const b = await readJson(req);
    const r = await auth.secondStep(String(b.ticket || ''), { code: b.code ? String(b.code) : '', recovery_code: b.recovery_code ? String(b.recovery_code) : '' });
    if (!r.ok) { audit.event(req, 'auth.2fa_failed', null, { method: b.recovery_code ? 'recovery' : 'totp' }); return error(res, r.status, r.message, r.type); }
    await startSession(req, res, r.user);
    audit.record(req, 'auth.login', { user: { userId: r.user.userId, via: 'session' }, details: { method: r.used_recovery ? 'recovery' : 'totp' } });
    const st = await auth.twoFactorState(r.user.userId);
    json(res, 200, { user: { name: r.user.userName }, used_recovery_code: r.used_recovery, recovery_codes_left: st.recovery_codes_left });
  }, { public: true });

  router.add('POST', '/api/auth/2fa/passkey/options', async (req, res) => {
    const b = await readJson(req);
    const o = await auth.passkeyLoginOptions(String(b.ticket || ''));
    if (!o) return error(res, 401, 'Sign-in expired. Enter your password again.', 'ticket_expired');
    json(res, 200, o);
  }, { public: true });

  router.add('POST', '/api/auth/2fa/passkey', async (req, res) => {
    const b = await readJson(req);
    const r = await auth.passkeySecondStep(String(b.ticket || ''), b.credential);
    if (!r.ok) { audit.event(req, 'auth.2fa_failed', null, { method: 'passkey' }); return error(res, r.status, r.message, r.type); }
    await startSession(req, res, r.user);
    audit.record(req, 'auth.login', { user: { userId: r.user.userId, via: 'session' }, details: { method: 'passkey' } });
    json(res, 200, { user: { name: r.user.userName } });
  }, { public: true });

  router.add('POST', '/api/auth/logout', async (req, res) => {
    const who = await auth.authenticate(req).catch(() => null); if (who) audit.record(req, 'auth.logout', { user: who });
    await auth.destroySession(req);
    res.setHeader('set-cookie', 'tk_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
    json(res, 200, { ok: true });
  }, { public: true });

  router.add('GET', '/api/me', async (req, res) => json(res, 200, { user: { name: req.user.userName }, via: req.user.via }));


  // ---------- security: two-factor login, passkeys, sessions ----------
  router.add('GET', '/api/security', async (req, res) => {
    if (!needSession(req, res)) return;
    const st = await auth.twoFactorState(req.user.userId);
    const pk = await db.query('SELECT id, name, created_at, last_used_at FROM passkeys WHERE user_id = $1 ORDER BY id', [req.user.userId]);
    const ss = await db.query('SELECT id, created_at, last_seen_at, user_agent FROM sessions WHERE user_id = $1 AND expires_at > now() ORDER BY last_seen_at DESC', [req.user.userId]);
    json(res, 200, {
      two_factor: st.enabled,
      totp: { enabled: st.totp, enabled_at: st.totp_enabled_at },
      recovery_codes_left: st.recovery_codes_left,
      passkeys: pk.rows,
      sessions: ss.rows.map((r) => ({ ...r, current: String(r.id) === String(req.user.sessionId) })),
      webauthn: { rp_id: auth.webauthnRp().rpId },
    });
  });

  router.add('POST', '/api/security/totp/setup', async (req, res) => {
    if (!needSession(req, res)) return;
    const b = await readJson(req);
    if (!(await checkPassword(req, b))) return error(res, 401, 'wrong password', 'unauthorized');
    json(res, 200, await auth.totpSetup(req.user));
  });

  router.add('POST', '/api/security/totp/confirm', async (req, res) => {
    if (!needSession(req, res)) return;
    const b = await readJson(req);
    const r = await auth.totpConfirm(req.user, String(b.code || ''), req.user.sessionId);
    if (!r.ok) return error(res, r.status, r.message, 'invalid_request');
    audit.event(req, 'security.totp_enabled');
    json(res, 200, { enabled: true, recovery_codes: r.recovery_codes });
  });

  router.add('POST', '/api/security/totp/disable', async (req, res) => {
    if (!needSession(req, res)) return;
    const b = await readJson(req);
    if (!(await checkPassword(req, b))) return error(res, 401, 'wrong password', 'unauthorized');
    if (!(await auth.verifySecondFactorForUser(req.user.userId, { code: b.code, recovery_code: b.recovery_code }))) return error(res, 401, 'That code is not right.', 'bad_code');
    await auth.totpDisable(req.user.userId);
    audit.event(req, 'security.totp_disabled');
    json(res, 200, { disabled: true });
  });

  router.add('POST', '/api/security/recovery-codes', async (req, res) => {
    if (!needSession(req, res)) return;
    const b = await readJson(req);
    if (!(await checkPassword(req, b))) return error(res, 401, 'wrong password', 'unauthorized');
    const st = await auth.twoFactorState(req.user.userId);
    if (!st.enabled) return error(res, 400, 'Turn on two-factor sign-in first.', 'invalid_request');
    if (st.totp && !(await auth.verifySecondFactorForUser(req.user.userId, { code: b.code, recovery_code: b.recovery_code }))) return error(res, 401, 'That code is not right.', 'bad_code');
    const codes = await auth.newRecoveryCodes(req.user.userId); audit.event(req, 'security.recovery_codes_regenerated', null, { count: codes.length });
    json(res, 200, { recovery_codes: codes });
  });

  router.add('POST', '/api/security/passkeys/options', async (req, res) => {
    if (!needSession(req, res)) return;
    const b = await readJson(req);
    if (!(await checkPassword(req, b))) return error(res, 401, 'wrong password', 'unauthorized');
    json(res, 200, await auth.passkeyRegistrationOptions(req.user));
  });

  router.add('POST', '/api/security/passkeys', async (req, res) => {
    if (!needSession(req, res)) return;
    const b = await readJson(req);
    const r = await auth.passkeyRegister(req.user, b.credential, b.name, req.user.sessionId);
    audit.event(req, 'security.passkey_added', null, { name: b.name || null });
    json(res, 201, r);
  });

  router.add('DELETE', '/api/security/passkeys/:id', async (req, res, { id }) => {
    if (!needSession(req, res)) return;
    const b = await readJson(req);
    if (!(await checkPassword(req, b))) return error(res, 401, 'wrong password', 'unauthorized');
    if (!(await auth.passkeyDelete(req.user.userId, id))) return error(res, 404, 'passkey not found', 'not_found');
    audit.event(req, 'security.passkey_removed', `passkey:${id}`);
    json(res, 200, { deleted: true });
  });

  router.add('DELETE', '/api/security/sessions/:id', async (req, res, { id }) => {
    if (!needSession(req, res)) return;
    const r = await db.query('DELETE FROM sessions WHERE id = $1 AND user_id = $2', [Number(id) || 0, req.user.userId]);
    if (!r.rowCount) return error(res, 404, 'session not found', 'not_found');
    audit.event(req, 'security.session_revoked', `session:${id}`);
    json(res, 200, { revoked: true, current: String(id) === String(req.user.sessionId) });
  });

  // API keys
  // scopes: null = full access. Shown as `scopes: null | [..]`.
  router.add('GET', '/api/keys', async (req, res) => {
    const r = await db.query('SELECT id, name, prefix, scopes, created_at, last_used_at, expires_at FROM api_keys WHERE user_id = $1 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now()) ORDER BY id', [req.user.userId]);
    json(res, 200, { data: r.rows, available_scopes: auth.SCOPES });
  });
  router.add('POST', '/api/keys', async (req, res) => {
    const b = await readJson(req);
    const name = String(b.name || 'key').slice(0, 60);
    const scopes = auth.normalizeScopes(b.scopes);
    // A key can never mint a key with more power than itself.
    if (req.user.via === 'key' && req.user.scopes) {
      const wanted = scopes || Object.keys(auth.SCOPES);
      const extra = wanted.filter((x) => !req.user.scopes.includes(x));
      if (extra.length) return error(res, 403, `this key cannot grant scopes it does not have: ${extra.join(', ')}`, 'insufficient_scope');
    }
    const key = await auth.createApiKey(req.user.userName, name, scopes);
    const r = await db.query('SELECT id FROM api_keys WHERE hash = $1', [auth.sha256(key)]);
    audit.event(req, 'key.create', `key:${r.rows[0].id}`, { name, scopes });
    json(res, 201, { id: r.rows[0].id, name, scopes, key });
  });
  router.add('DELETE', '/api/keys/:id', async (req, res, { id }) => {
    const r = await db.query('UPDATE api_keys SET revoked_at = now() WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL', [Number(id) || 0, req.user.userId]);
    if (!r.rowCount) return error(res, 404, 'key not found', 'not_found');
    audit.event(req, 'key.revoke', `key:${Number(id)}`);
    auth.emitRevoke('key', Number(id)); // also cut this process's streams at once (NOTIFY covers other processes)
    json(res, 200, { revoked: true });
  });

  // Owner health view: the latest result of ops/teknik-health.sh (cron writes the status JSON).
  router.add('GET', '/api/admin/health', async (req, res) => {
    const file = process.env.TEKNIK_HEALTH_FILE || '/srv/apps/teknik-ai/data/health/status.json';
    let status = null;
    try { status = JSON.parse(require('fs').readFileSync(file, 'utf8')); } catch { /* not run yet */ }
    const stale = !status || (Date.now() - Date.parse(status.checked_at || 0)) > 15 * 60 * 1000;
    json(res, 200, { status, stale, hint: status ? undefined : 'ops/teknik-health.sh has not run yet (see docs/security.md, Monitoring)' });
  }, { scope: 'admin' });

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
  // Edit a memory's text.
  router.add('PATCH', '/api/memories/:id', async (req, res, { id }) => {
    const b = await readJson(req);
    const text = String(b.text || '').trim().slice(0, 1000);
    if (!text) return error(res, 400, 'text required', 'invalid_request');
    const r = await db.query('UPDATE memories SET text = $3 WHERE id = $1 AND user_id = $2 RETURNING id, text, created_at', [Number(id) || 0, req.user.userId, text]);
    if (!r.rowCount) return error(res, 404, 'memory not found', 'not_found');
    json(res, 200, r.rows[0]);
  });
  // Everything Teknik remembers, in one place: your memories, each project's instructions, each Crew member's notes.
  router.add('GET', '/api/memories/overview', async (req, res) => {
    const uid = req.user.userId;
    const mine = await db.query('SELECT id, text, created_at FROM memories WHERE user_id = $1 ORDER BY id DESC LIMIT 500', [uid]);
    const proj = await db.query("SELECT id, name, instructions FROM projects WHERE user_id = $1 AND instructions <> '' ORDER BY updated_at DESC LIMIT 200", [uid]);
    const crew = await db.query("SELECT id, name, notes FROM crew_members WHERE user_id = $1 AND jsonb_array_length(notes) > 0 ORDER BY id LIMIT 200", [uid]);
    json(res, 200, { memories: mine.rows, projects: proj.rows, crew: crew.rows });
  });
  router.add('DELETE', '/api/memories/:id', async (req, res, { id }) => {
    const r = await db.query('DELETE FROM memories WHERE id = $1 AND user_id = $2', [Number(id) || 0, req.user.userId]);
    if (!r.rowCount) return error(res, 404, 'memory not found', 'not_found');
    json(res, 200, { deleted: true });
  });

  // Settings
  router.add('GET', '/api/settings', async (req, res) => json(res, 200, await settings.get(req.user.userId)));
  router.add('PATCH', '/api/settings', async (req, res) => { const b = await readJson(req); const out = await settings.patch(req.user.userId, b); audit.event(req, 'settings.update', null, { fields: Object.keys(b) }); json(res, 200, out); });
}

module.exports = { register };
