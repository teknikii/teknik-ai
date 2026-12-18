'use strict';
const fs = require('fs');
const path = require('path');
const config = require('../config');
const nodes = require('../nodes');
const upstream = require('../upstream');
const pkg = require('../../package.json');
const { json, error } = require('../http');

// Files a home PC downloads during install. No secrets in any of them.
const INSTALL_FILES = {
  'teknik-node.js': path.join(config.ROOT, 'node', 'teknik-node.js'),
  'package.json': path.join(config.ROOT, 'node', 'package.json'),
};

function register(router) {
  router.add('GET', '/health', async (req, res) => {
    json(res, 200, { ok: true, service: 'teknik-core', version: pkg.version, nodes_online: nodes.list().length });
  }, { public: true });

  router.add('GET', '/api/me', async (req, res) => json(res, 200, { user: req.user.userName, key_id: req.user.keyId }));

  router.add('GET', '/api/status', async (req, res) => {
    const models = upstream.listModels();
    json(res, 200, {
      version: pkg.version,
      nodes: nodes.list(),
      models: models.map((m) => ({ id: m.id, available: m.available })),
      default_model: config.models.default,
    });
  });

  router.add('GET', '/install/node.sh', async (req, res) => {
    const script = fs.readFileSync(path.join(config.ROOT, 'home-pc', 'install.sh'), 'utf8')
      .replace(/__TEKNIK_CORE_URL__/g, config.publicUrl);
    res.writeHead(200, { 'content-type': 'text/x-shellscript; charset=utf-8' });
    res.end(script);
  }, { public: true });

  router.add('GET', '/install/files/:name', async (req, res, { name }) => {
    const file = INSTALL_FILES[name];
    if (!file) return error(res, 404, 'no such file', 'not_found');
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    fs.createReadStream(file).pipe(res);
  }, { public: true });
}

module.exports = { register };
