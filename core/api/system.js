'use strict';
const fs = require('fs');
const path = require('path');
const config = require('../config');
const nodes = require('../nodes');
const upstream = require('../upstream');
const tools = require('../tools');
const providers = require('../providers');
const pkg = require('../../package.json');
const { json, error } = require('../http');

// Files a home PC downloads during install. No secrets in any of them.
const INSTALL_FILES = {
  'teknik-node.js': path.join(config.ROOT, 'node', 'teknik-node.js'),
  'package.json': path.join(config.ROOT, 'node', 'package.json'),
  'teknik-tts.js': path.join(config.ROOT, 'home-pc', 'teknik-tts.js'),
  'tts-package.json': path.join(config.ROOT, 'home-pc', 'tts-package.json'),
};

function register(router) {
  router.add('GET', '/health', async (req, res) => {
    json(res, 200, { ok: true, service: 'teknik-core', version: pkg.version, nodes_online: nodes.list().length });
  }, { public: true });

  router.add('GET', '/api/status', async (req, res) => {
    const models = await upstream.listModels(req.user.userId);
    const t = tools.availability();
    const provs = await providers.list(req.user.userId);
    json(res, 200, {
      version: pkg.version,
      nodes: nodes.list(),
      providers: provs.map((p) => ({ id: p.id, name: p.name, slug: p.slug, kind: p.kind, enabled: p.enabled, default_model: p.default_model })),
      models: models.map((m) => ({ id: m.id, available: m.available, description: m.description, provider: m.provider, via: m.via, group: m.owned_by })),
      default_model: config.models.default,
      features: {
        voice_in: upstream.available('whisper'), voice_out: upstream.available('tts'), images: upstream.available('image'),
        pc_tools: t.pc_shell, web_search: t.web_search,
      },
    });
  });

  router.add('GET', '/install/node.sh', async (req, res) => {
    const script = fs.readFileSync(path.join(config.ROOT, 'home-pc', 'install.sh'), 'utf8')
      .replace(/__TEKNIK_CORE_URL__/g, config.publicUrl);
    res.writeHead(200, { 'content-type': 'text/x-shellscript; charset=utf-8' });
    res.end(script);
  }, { public: true });

  router.add('GET', '/install/code.sh', async (req, res) => {
    const file = path.join(config.ROOT, 'home-pc', 'code.sh');
    if (!fs.existsSync(file)) return error(res, 404, 'not available yet', 'not_found');
    res.writeHead(200, { 'content-type': 'text/x-shellscript; charset=utf-8' });
    res.end(fs.readFileSync(file, 'utf8').replace(/__TEKNIK_CORE_URL__/g, config.publicUrl));
  }, { public: true });

  router.add('GET', '/install/teknik-chrome.zip', async (req, res) => {
    const file = path.join(config.ROOT, 'dist', 'teknik-chrome.zip');
    if (!fs.existsSync(file)) return error(res, 404, 'extension not built yet', 'not_found');
    res.writeHead(200, { 'content-type': 'application/zip', 'content-disposition': 'attachment; filename="teknik-chrome.zip"' });
    fs.createReadStream(file).pipe(res);
  }, { public: true });

  router.add('GET', '/install/files/:name', async (req, res, { name }) => {
    const file = INSTALL_FILES[name];
    if (!file) return error(res, 404, 'no such file', 'not_found');
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    fs.createReadStream(file).pipe(res);
  }, { public: true });
}

module.exports = { register };
