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

// Files a computer downloads when it installs Teknik Core (headless). No secrets in any of them.
function jsIn(dir) { try { return fs.readdirSync(dir).filter((f) => f.endsWith('.js')).map((f) => f.slice(0, -3)).sort(); } catch { return []; } }

const INSTALL_FILES = {
  'teknik-engine.js': path.join(config.ROOT, 'node', 'teknik-engine.js'),
  'teknik-node.js': path.join(config.ROOT, 'node', 'teknik-node.js'), // old name: thin alias of teknik-engine.js
  'package.json': path.join(config.ROOT, 'node', 'package.json'),
  // The Engine's commands (every node/engine/*.js) and the shared Hugging Face model layer.
  ...Object.fromEntries(jsIn(path.join(config.ROOT, 'node', 'engine')).map((n) => [`engine-${n}.js`, path.join(config.ROOT, 'node', 'engine', `${n}.js`)])),
  ...Object.fromEntries(jsIn(path.join(config.ROOT, 'packages', 'hf-models')).map((n) => [`hf-models-${n}.js`, path.join(config.ROOT, 'packages', 'hf-models', `${n}.js`)])),
  // The terminal UI (picker + dashboard); installed as engine/tui.js so updaters from before it existed accept it.
  'tui-index.js': path.join(config.ROOT, 'packages', 'tui', 'index.js'),
  'core-ops-index.js': path.join(config.ROOT, 'packages', 'core-ops', 'index.js'),
  'core-ops-client.js': path.join(config.ROOT, 'packages', 'core-ops', 'client.js'),
  'teknik-tts.js': path.join(config.ROOT, 'computer', 'teknik-tts.js'),
  'tts-package.json': path.join(config.ROOT, 'computer', 'tts-package.json'),
};

// name in INSTALL_FILES -> place inside the Engine's install folder (teknik-engine/)
function engineDest(name) {
  if (name === 'teknik-engine.js' || name === 'package.json') return name;
  let m = name.match(/^engine-([\w-]+\.js)$/); if (m) return `engine/${m[1]}`;
  m = name.match(/^hf-models-([\w-]+\.js)$/); if (m) return `hf-models/${m[1]}`;
  if (name === 'tui-index.js') return 'engine/tui.js';
  if (name === 'core-ops-index.js') return 'engine/core-ops.js';
  if (name === 'core-ops-client.js') return 'engine/core-client.js';
  return null;
}
let manifestCache = null;
function engineManifest() {
  const crypto = require('crypto');
  const files = [];
  for (const [name, file] of Object.entries(INSTALL_FILES)) {
    const dest = engineDest(name); if (!dest) continue;
    let buf; try { buf = fs.readFileSync(file); } catch { continue; }
    files.push({ name, dest, size: buf.length, sha256: crypto.createHash('sha256').update(buf).digest('hex') });
  }
  const key = files.map((f) => f.sha256).join('');
  if (manifestCache && manifestCache.key === key) return manifestCache.value;
  let version = 'dev'; try { version = JSON.parse(fs.readFileSync(path.join(config.ROOT, 'node', 'package.json'), 'utf8')).version; } catch { /* dev */ }
  let changelog = '';
  try { changelog = require('child_process').execFileSync('git', ['-C', config.ROOT, 'log', '-1', '--format=%s', '--', 'node', 'packages/hf-models', 'packages/tui', 'packages/core-ops'], { encoding: 'utf8', timeout: 3000 }).trim(); } catch { /* not a git checkout */ }
  const value = { version, files, changelog, generated_at: new Date().toISOString() };
  manifestCache = { key, value };
  return value;
}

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
      engines: nodes.list(), // same list: Teknik Engines are "nodes" in the protocol
      providers: provs.map((p) => ({ id: p.id, name: p.name, slug: p.slug, kind: p.kind, enabled: p.enabled, default_model: p.default_model })),
      models: models.map((m) => ({ id: m.id, label: m.label, role: m.role, deprecated: m.deprecated, available: m.available, description: m.description, provider: m.provider, via: m.via, group: m.owned_by })),
      default_model: config.models.default,
      features: {
        voice_in: upstream.available('whisper'), voice_out: upstream.available('tts'), images: upstream.available('image'),
        pc_tools: t.pc_shell, web_search: t.web_search,
      },
    });
  });

  // Teknik Core installer for a computer without a window. /install/core.sh is the name; /install/engine.sh and
  // /install/node.sh are the old names (same script).
  const engineInstaller = async (req, res) => {
    const script = fs.readFileSync(path.join(config.ROOT, 'computer', 'install.sh'), 'utf8')
      .replace(/__TEKNIK_CORE_URL__/g, config.publicUrl);
    res.writeHead(200, { 'content-type': 'text/x-shellscript; charset=utf-8' });
    res.end(script);
  };
  router.add('GET', '/install/core.sh', engineInstaller, { public: true });
  router.add('GET', '/install/engine.sh', engineInstaller, { public: true });
  router.add('GET', '/install/node.sh', engineInstaller, { public: true });

  router.add('GET', '/install/code.sh', async (req, res) => {
    const file = path.join(config.ROOT, 'computer', 'code.sh');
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

  router.add('GET', '/install/teknik-firefox.zip', async (req, res) => {
    const file = path.join(config.ROOT, 'dist', 'teknik-firefox.zip');
    if (!fs.existsSync(file)) return error(res, 404, 'extension not built yet', 'not_found');
    res.writeHead(200, { 'content-type': 'application/zip', 'content-disposition': 'attachment; filename="teknik-firefox.zip"' });
    fs.createReadStream(file).pipe(res);
  }, { public: true });

  // What a computer running Teknik Core needs to update itself: every file with its place in the install folder and its sha256.
  router.add('GET', '/install/engine-manifest.json', async (req, res) => json(res, 200, engineManifest()), { public: true });

  router.add('GET', '/install/files/:name', async (req, res, { name }) => {
    const file = INSTALL_FILES[name];
    if (!file) return error(res, 404, 'no such file', 'not_found');
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    fs.createReadStream(file).pipe(res);
  }, { public: true });
}

module.exports = { register, engineManifest, INSTALL_FILES };
