'use strict';
// OAuth 2.0 authorization-code flow with PKCE for Google and Microsoft, plus token refresh.
// Client ids/secrets come from .env (each self-hoster registers their own apps; docs/connectors.md).
const crypto = require('crypto');
const config = require('../config');
const db = require('../db');
const secrets = require('../secrets');

const b64u = (buf) => Buffer.from(buf).toString('base64url');

function providers() {
  return {
    google: {
      name: 'Google',
      clientId: process.env.GOOGLE_CLIENT_ID || '', clientSecret: process.env.GOOGLE_CLIENT_SECRET || '',
      authUrl: process.env.TEKNIK_GOOGLE_AUTH_URL || 'https://accounts.google.com/o/oauth2/v2/auth',
      tokenUrl: process.env.TEKNIK_GOOGLE_TOKEN_URL || 'https://oauth2.googleapis.com/token',
      userinfoUrl: process.env.TEKNIK_GOOGLE_USERINFO_URL || 'https://openidconnect.googleapis.com/v1/userinfo',
      scopes: ['openid', 'email', 'https://www.googleapis.com/auth/gmail.modify', 'https://www.googleapis.com/auth/calendar.events'],
      extra: { access_type: 'offline', prompt: 'consent', include_granted_scopes: 'true' },
    },
    microsoft: {
      name: 'Microsoft',
      clientId: process.env.MS_CLIENT_ID || '', clientSecret: process.env.MS_CLIENT_SECRET || '',
      authUrl: `${process.env.TEKNIK_MS_LOGIN_URL || 'https://login.microsoftonline.com'}/${process.env.MS_TENANT || 'common'}/oauth2/v2.0/authorize`,
      tokenUrl: `${process.env.TEKNIK_MS_LOGIN_URL || 'https://login.microsoftonline.com'}/${process.env.MS_TENANT || 'common'}/oauth2/v2.0/token`,
      userinfoUrl: `${process.env.TEKNIK_MS_GRAPH_URL || 'https://graph.microsoft.com/v1.0'}/me`,
      scopes: ['offline_access', 'openid', 'email', 'User.Read', 'Mail.ReadWrite', 'Mail.Send', 'Calendars.ReadWrite'],
      extra: { prompt: 'select_account' },
    },
  };
}

const redirectUri = (p) => `${config.publicUrl}/api/connectors/oauth/${p}/callback`;
const configured = (p) => { const c = providers()[p]; return !!(c && c.clientId && c.clientSecret); };

async function start(userId, provider) {
  const p = providers()[provider];
  if (!p) throw Object.assign(new Error('unknown provider'), { status: 400 });
  if (!configured(provider)) throw Object.assign(new Error(`${p.name} sign-in is not set up on this server yet (see Settings > Connections for the steps)`), { status: 400, type: 'not_configured' });
  const state = b64u(crypto.randomBytes(24));
  const verifier = b64u(crypto.randomBytes(48));
  const challenge = b64u(crypto.createHash('sha256').update(verifier).digest());
  await db.query("DELETE FROM connector_oauth_states WHERE created_at < now() - interval '10 minutes'");
  await db.query('INSERT INTO connector_oauth_states (state, user_id, provider, verifier) VALUES ($1,$2,$3,$4)', [state, userId, provider, verifier]);
  const q = new URLSearchParams({
    client_id: p.clientId, redirect_uri: redirectUri(provider), response_type: 'code', scope: p.scopes.join(' '),
    state, code_challenge: challenge, code_challenge_method: 'S256', ...p.extra,
  });
  return `${p.authUrl}?${q}`;
}

async function tokenRequest(p, params) {
  const r = await fetch(p.tokenUrl, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams({ client_id: p.clientId, client_secret: p.clientSecret, ...params }), signal: AbortSignal.timeout(15000),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw Object.assign(new Error(`${p.name} token request failed: ${j.error_description || j.error || r.status}`), { status: 502 });
  return j;
}

const toStored = (j, prev = {}) => ({
  access_token: j.access_token,
  refresh_token: j.refresh_token || prev.refresh_token || null,
  expires_at: Date.now() + (Number(j.expires_in) || 3600) * 1000,
  scope: j.scope || prev.scope || null,
});

// Finish sign-in: returns the saved account row id. State is single use and bound to the user who started it.
async function callback(provider, { code, state }) {
  const p = providers()[provider];
  if (!p || !code || !state) throw Object.assign(new Error('missing code or state'), { status: 400 });
  const r = await db.query(
    "DELETE FROM connector_oauth_states WHERE state = $1 AND provider = $2 AND created_at > now() - interval '10 minutes' RETURNING user_id, verifier",
    [String(state), provider]);
  if (!r.rowCount) throw Object.assign(new Error('this sign-in link expired or was already used; start again from Settings'), { status: 400 });
  const { user_id: userId, verifier } = r.rows[0];
  const tok = await tokenRequest(p, { grant_type: 'authorization_code', code: String(code), redirect_uri: redirectUri(provider), code_verifier: verifier });
  const me = await fetch(p.userinfoUrl, { headers: { authorization: `Bearer ${tok.access_token}` }, signal: AbortSignal.timeout(15000) }).then((x) => x.json()).catch(() => ({}));
  const email = String(me.email || me.mail || me.userPrincipalName || '').toLowerCase();
  if (!email) throw Object.assign(new Error(`${p.name} did not return an email address`), { status: 502 });
  const stored = secrets.encrypt(JSON.stringify(toStored(tok)));
  const existing = await db.query('SELECT id FROM connector_accounts WHERE user_id = $1 AND provider = $2 AND email = $3', [userId, provider, email]);
  if (existing.rowCount) {
    await db.query("UPDATE connector_accounts SET secret = $2, status = 'ok', last_error = NULL, fail_count = 0, updated_at = now() WHERE id = $1", [existing.rows[0].id, stored]);
    return { id: existing.rows[0].id, userId };
  }
  const ins = await db.query(
    `INSERT INTO connector_accounts (user_id, provider, label, email, config, secret, watch)
     VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
    [userId, provider, `${p.name}: ${email}`, email, { capabilities: ['mail', 'calendar'] }, stored, { enabled: false, interval_min: 5, notify: 'important', vip: [], keywords: [], events_ahead_min: 30, max_per_hour: 12 }]);
  return { id: ins.rows[0].id, userId };
}

// Valid access token for an account row (refreshes and saves when close to expiry).
async function accessToken(row) {
  const p = providers()[row.provider];
  const cur = JSON.parse(secrets.decrypt(row.secret) || '{}');
  if (cur.access_token && cur.expires_at > Date.now() + 60000) return cur.access_token;
  if (!cur.refresh_token) throw Object.assign(new Error(`${p.name} sign-in expired; reconnect the account in Settings`), { status: 401, reconnect: true });
  let tok;
  try { tok = await tokenRequest(p, { grant_type: 'refresh_token', refresh_token: cur.refresh_token }); } catch (e) {
    throw Object.assign(new Error(`${p.name} sign-in expired; reconnect the account in Settings (${e.message})`), { status: 401, reconnect: true });
  }
  const next = toStored(tok, cur);
  await db.query('UPDATE connector_accounts SET secret = $2, updated_at = now() WHERE id = $1', [row.id, secrets.encrypt(JSON.stringify(next))]);
  row.secret = secrets.encrypt(JSON.stringify(next));
  return next.access_token;
}

module.exports = { start, callback, accessToken, configured, redirectUri, providers };
