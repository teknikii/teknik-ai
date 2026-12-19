'use strict';
// Email + calendar connections (Phase 11). Contract: docs/contracts.md section 15.
const accounts = require('../connectors');
const audit = require('../audit');
const oauth = require('../connectors/oauth');
const watchers = require('../connectors/watchers');
const { json, error, readJson } = require('../http');

function setupSteps(provider) {
  const redirect = oauth.redirectUri(provider);
  if (provider === 'google') {
    return [
      'Open https://console.cloud.google.com and create a project (or pick one).',
      'APIs & Services > Library: enable the Gmail API and the Google Calendar API.',
      'APIs & Services > OAuth consent screen: User type External, add your email as a test user (Testing mode is fine for personal use), add the scopes gmail.modify and calendar.events.',
      'APIs & Services > Credentials > Create credentials > OAuth client ID > Web application.',
      `Authorized redirect URI: ${redirect}`,
      'Put the client ID and secret into the server .env as GOOGLE_CLIENT_ID=... and GOOGLE_CLIENT_SECRET=..., then restart Teknik Core.',
    ];
  }
  return [
    'Open https://entra.microsoft.com > Applications > App registrations > New registration.',
    'Supported account types: "Accounts in any organizational directory and personal Microsoft accounts".',
    `Redirect URI: platform Web, ${redirect}`,
    'Certificates & secrets > New client secret; copy the value.',
    'API permissions > Microsoft Graph > Delegated: offline_access, openid, email, User.Read, Mail.ReadWrite, Mail.Send, Calendars.ReadWrite.',
    'Put the Application (client) ID and secret into the server .env as MS_CLIENT_ID=... and MS_CLIENT_SECRET=..., then restart Teknik Core.',
  ];
}

function page(title, text, ok) {
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="refresh" content="${ok ? 2 : 30};url=/"><title>${esc(title)}</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0b0e0f;color:#e8eef0;font:16px/1.5 system-ui,sans-serif;padding:16px}
main{max-width:440px;border:1px solid #232b2f;border-radius:20px;padding:28px;background:#12171a}h1{font-size:20px;margin:0 0 8px}a{color:#4fc3ad}</style></head>
<body><main><h1>${esc(title)}</h1><p>${esc(text)}</p><p><a href="/">Back to Teknik</a></p></main></body></html>`;
}

function register(router) {
  router.add('GET', '/api/connectors', async (req, res) => {
    const rows = await accounts.list(req.user.userId);
    json(res, 200, {
      data: rows.map(accounts.publicView),
      providers: {
        imap: { configured: true },
        google: { configured: oauth.configured('google'), redirect_uri: oauth.redirectUri('google'), setup: setupSteps('google') },
        microsoft: { configured: oauth.configured('microsoft'), redirect_uri: oauth.redirectUri('microsoft'), setup: setupSteps('microsoft') },
      },
      crew: (() => { try { return typeof require('../crew').trigger === 'function'; } catch { return false; } })(),
    });
  });

  router.add('POST', '/api/connectors/imap', async (req, res) => {
    const b = await readJson(req);
    const row = await accounts.createImap(req.user.userId, b, { verify: b.skip_test !== true });
    audit.event(req, 'connector.add', `connector:${row.id}`, { kind: 'imap' });
    json(res, 201, accounts.publicView(row));
  });

  router.add('POST', '/api/connectors/oauth/:provider/start', async (req, res, { provider }) => {
    if (!['google', 'microsoft'].includes(provider)) return error(res, 404, 'unknown provider', 'not_found');
    json(res, 200, { url: await oauth.start(req.user.userId, provider) });
  });

  // Browser redirect target from Google / Microsoft. Public: the single-use state ties it to the user.
  router.add('GET', '/api/connectors/oauth/:provider/callback', async (req, res, { provider }, url) => {
    const send = (status, html) => { res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'", 'referrer-policy': 'no-referrer' }); res.end(html); };
    if (url.searchParams.get('error')) return send(400, page('Not connected', `The sign-in was cancelled or refused (${url.searchParams.get('error')}).`, false));
    try {
      const acct = await oauth.callback(provider, { code: url.searchParams.get('code'), state: url.searchParams.get('state') });
      audit.record(req, 'connector.add', { userId: acct.userId, target: `connector:${acct.id}`, details: { kind: provider } });
      send(200, page('Connected', 'Your account is connected. You can turn on watching in Settings > Connections.', true));
    } catch (e) {
      send(e.status && e.status < 500 ? e.status : 502, page('Not connected', e.message, false));
    }
  }, { public: true });

  router.add('PATCH', '/api/connectors/:id', async (req, res, { id }) => {
    const b = await readJson(req); const row = await accounts.update(req.user.userId, id, b);
    if (!row) return error(res, 404, 'connection not found', 'not_found');
    audit.event(req, 'connector.update', `connector:${id}`, { fields: Object.keys(b) });
    json(res, 200, accounts.publicView(row));
  });

  router.add('DELETE', '/api/connectors/:id', async (req, res, { id }) => {
    if (!(await accounts.remove(req.user.userId, id))) return error(res, 404, 'connection not found', 'not_found');
    audit.event(req, 'connector.remove', `connector:${id}`);
    json(res, 200, { deleted: true });
  });

  // Check now: runs the watcher once (even when watching is off) and returns what it saw.
  router.add('POST', '/api/connectors/:id/check', async (req, res, { id }) => {
    const row = await accounts.get(req.user.userId, id);
    if (!row) return error(res, 404, 'connection not found', 'not_found');
    const r = await watchers.runCheck(row);
    const fresh = await accounts.get(req.user.userId, id);
    json(res, r.ok ? 200 : 502, { ...r, account: accounts.publicView(fresh) });
  });
}

module.exports = { register, setupSteps };
