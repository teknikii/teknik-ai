'use strict';
const http = require('http');
const config = require('./config');
const db = require('./db');
const auth = require('./auth');
const nodes = require('./nodes');
const { Router, error } = require('./http');
const publicUrl = require('./public-url');

const router = new Router();
require('./api/system').register(router);
require('./api/openai').register(router);
require('./api/conversations').register(router);
require('./api/account').register(router);
require('./api/schedules').register(router);
require('./api/audio').register(router);
require('./api/providers').register(router);
require('./api/projects').register(router);
require('./api/mcp').register(router);
require('./api/cli').register(router);
require('./api/connectors').register(router);
require('./api/push').register(router);
require('./api/crew').register(router);
require('./api/audit').register(router);
require('./api/engines').register(router);
require('./api/pair').register(router);
require('./api/desktop').register(router);
require('./api/images').register(router);
require('./api/cloud').register(router);
require('./api/device').register(router);
require('./api/approvals').register(router);
require('./api/live').register(router);
require('./api/computers').register(router);
require('./api/computer-files').register(router); // WP-R4: a computer's folders (contracts section 34)
require('./browser-endpoint').register(router); // Phase 18 B2: the extension as a browser endpoint
require('./api/phone-link').register(router); // Phase 19: phones linked by a scan (contracts section 46)
const phoneLink = require('./phone-link');
const staticApp = require('./static');
const schedules = require('./schedules');

function cors(req, res) {
  // Apps on other origins (the Chrome extension, a local dev page) call the API with a bearer key.
  // No allow-credentials, so other sites can never use the web app's session cookie.
  res.setHeader('access-control-allow-origin', '*');
  res.setHeader('vary', 'origin');
  res.setHeader('access-control-allow-headers', 'authorization, content-type, x-api-key, x-teknik-app, x-teknik-backup-passphrase');
  res.setHeader('access-control-allow-methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  res.setHeader('access-control-expose-headers', 'x-teknik-via, x-teknik-model');
}

async function handle(req, res) {
  const url = new URL(req.url, 'http://core');
  cors(req, res);
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  // The phone link mailbox on Core's own address (only frames encrypted for this computer; contracts 46.3).
  if (url.pathname.startsWith('/v1/relay/') && phoneLink.handleDirect(req, res, url)) return;
  const hit = router.match(req.method, url.pathname);
  if (!hit) {
    if ((req.method === 'GET' || req.method === 'HEAD') && !/^\/(api|v1|node|install)(\/|$)/.test(url.pathname)) return staticApp.serve(req, res, url.pathname);
    return error(res, 404, `no route for ${req.method} ${url.pathname}`, 'not_found');
  }
  if (!hit.route.opts.public) {
    req.user = await auth.authenticate(req);
    if (!req.user) return error(res, 401, 'not signed in (log in, or send Authorization: Bearer tk_...)', 'unauthorized');
    // CSRF guard for cookie sessions: state-changing requests must carry a header other sites cannot set.
    if (req.user.via === 'session' && req.method !== 'GET' && req.headers['x-teknik-app'] !== '1') return error(res, 403, 'missing x-teknik-app header', 'forbidden');
    // Per-key scopes: the route's own opts.scope wins, else the path decides (auth.scopeFor).
    const need = 'scope' in hit.route.opts ? hit.route.opts.scope : auth.scopeFor(url.pathname);
    if (!auth.hasScope(req.user, need)) return error(res, 403, `this API key lacks the "${[].concat(need).join('" or "')}" scope`, 'insufficient_scope');
    if (req.user.via === 'key') auth.trackKeyRequest(req.user.keyId, res);
  }
  await hit.route.handler(req, res, hit.params, url);
}

function createServer() {
  const server = http.createServer((req, res) => {
    publicUrl.run(req, () => handle(req, res)).catch((e) => {
      if (!e.status || e.status >= 500) console.error('[core]', req.method, req.url, e);
      if (!res.headersSent) error(res, e.status || 500, e.status ? e.message : 'internal error', e.status && typeof e.type === 'string' ? e.type : undefined);
      else res.end();
    });
  });
  server.requestTimeout = 0; // long generations
  server.headersTimeout = 60000;
  nodes.attach(server);
  return server;
}

async function main() {
  if (require('./secrets').ensureSecretKey()) console.log('[core] created TEKNIK_SECRET_KEY in .env');
  if (require('./push').ensureVapidKeys()) console.log('[core] created Web Push (VAPID) keys in .env');
  const applied = await db.migrate();
  if (applied.length) console.log('[core] applied migrations:', applied.join(', '));
  const server = createServer();
  await schedules.start();
  await require('./cloud-backup').start();
  require('./connectors/watchers').start();
  server.listen(config.port, config.host, () => {
    console.log(`[core] Teknik Core listening on ${config.host}:${config.port}`);
    phoneLink.start(server).catch((e) => console.warn('[core] phone link not started:', e.message));
  });
  if (!config.publicUrlConfigured) {
    console.warn('[core] TEKNIK_PUBLIC_URL is not set: links in installers, pairing, sign-in with Google/Microsoft and passkeys use the address each request came in on.'
      + ' Set TEKNIK_PUBLIC_URL in .env (for example https://core.example.com) if people reach this Core through a proxy that does not send X-Forwarded-Proto.');
  }
  const stop = () => { console.log('[core] shutting down'); phoneLink.stop(); schedules.stop(); require('./cloud-backup').stop(); require('./connectors/watchers').stop(); require('./mcp/manager').closeAll().catch(() => {}); nodes.closeAll(); server.close(() => db.pool.end().then(() => process.exit(0))); setTimeout(() => process.exit(0), 5000).unref(); };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

if (require.main === module) main().catch((e) => { console.error(e); process.exit(1); });
module.exports = { createServer, _router: router }; // _router: tests add stand-in routes
