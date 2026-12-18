'use strict';
const http = require('http');
const config = require('./config');
const db = require('./db');
const auth = require('./auth');
const nodes = require('./nodes');
const { Router, error } = require('./http');

const router = new Router();
require('./api/system').register(router);
require('./api/openai').register(router);
require('./api/conversations').register(router);

function cors(req, res) {
  // Apps on other origins (the Chrome extension, a local dev page) call the API with a bearer key,
  // never cookies, so a permissive CORS policy is safe here.
  res.setHeader('access-control-allow-origin', req.headers.origin || '*');
  res.setHeader('vary', 'origin');
  res.setHeader('access-control-allow-headers', 'authorization, content-type, x-api-key');
  res.setHeader('access-control-allow-methods', 'GET, POST, PATCH, DELETE, OPTIONS');
  res.setHeader('access-control-expose-headers', 'x-teknik-via, x-teknik-model');
}

async function handle(req, res) {
  const url = new URL(req.url, 'http://core');
  cors(req, res);
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  const hit = router.match(req.method, url.pathname);
  if (!hit) return error(res, 404, `no route for ${req.method} ${url.pathname}`, 'not_found');
  if (!hit.route.opts.public) {
    req.user = await auth.checkApiKey(req);
    if (!req.user) return error(res, 401, 'missing or invalid API key (send Authorization: Bearer tk_...)', 'unauthorized');
  }
  await hit.route.handler(req, res, hit.params, url);
}

function createServer() {
  const server = http.createServer((req, res) => {
    handle(req, res).catch((e) => {
      if (!e.status || e.status >= 500) console.error('[core]', req.method, req.url, e);
      if (!res.headersSent) error(res, e.status || 500, e.status ? e.message : 'internal error');
      else res.end();
    });
  });
  server.requestTimeout = 0; // long generations
  server.headersTimeout = 60000;
  nodes.attach(server);
  return server;
}

async function main() {
  const applied = await db.migrate();
  if (applied.length) console.log('[core] applied migrations:', applied.join(', '));
  const server = createServer();
  server.listen(config.port, config.host, () => console.log(`[core] Teknik Core listening on ${config.host}:${config.port}`));
  const stop = () => { console.log('[core] shutting down'); nodes.closeAll(); server.close(() => db.pool.end().then(() => process.exit(0))); setTimeout(() => process.exit(0), 5000).unref(); };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

if (require.main === module) main().catch((e) => { console.error(e); process.exit(1); });
module.exports = { createServer };
