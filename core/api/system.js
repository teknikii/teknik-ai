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

// The `teknik` command (packages/cli) for install/teknik.sh, teknik.ps1 and `teknik update`. Every .js and
// package.json under packages/cli (no tests, no node_modules), plus the packages it loads at run time as vendor/<name>
// (an installed copy looks there, see packages/cli/providers.js, local/index.js, local/sync.js and home.js): the provider
// layer, own-AI mode (local-core, an ES module, so its package.json with "type": "module" goes too, and local-store),
// sync (cloud-client) and the full-screen home (tui). name -> {file, dest}; dest is the place inside $TEKNIK_HOME/cli.
// Names are flat because /install/files/:name is one path segment.
const CLI_DIR = path.join(config.ROOT, 'packages', 'cli');
const CLI_VENDOR = [];
for (const [pkg, files] of [['providers', ['index.js', 'package.json']], ['local-core', ['index.js', 'package.json']],
  ['local-store', ['index.js', 'package.json']], ['cloud-client', ['index.js', 'package.json']], ['tui', ['index.js']],
  ['permissions', ['index.js', 'package.json']]]) {
  for (const f of files) CLI_VENDOR.push([`${pkg}/${f}`, path.join(config.ROOT, 'packages', pkg, f)]);
}
function cliFiles(root = CLI_DIR, vendor = CLI_VENDOR) {
  const rels = [];
  const walk = (dir, rel) => {
    let ents = []; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents.sort((a, b) => a.name.localeCompare(b.name))) {
      if (e.name.startsWith('.') || e.isSymbolicLink()) continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) { if (!['node_modules', 'test', 'tests', 'vendor'].includes(e.name)) walk(path.join(dir, e.name), r); continue; }
      if ((e.name.endsWith('.js') || e.name === 'package.json') && !e.name.endsWith('.test.js')) rels.push([r, path.join(dir, e.name)]);
    }
  };
  walk(root, '');
  for (const [r, file] of vendor) if (fs.existsSync(file)) rels.push([`vendor/${r}`, file]);
  const out = {};
  for (const [dest, file] of rels) {
    let name = `cli-${dest.replace(/\//g, '-')}`;
    if (out[name]) name = `cli-${require('crypto').createHash('sha1').update(dest).digest('hex').slice(0, 8)}-${path.basename(dest)}`;
    out[name] = { file, dest };
  }
  return out;
}
const CLI_FILES = cliFiles();
for (const [name, f] of Object.entries(CLI_FILES)) INSTALL_FILES[name] = f.file;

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
let cliManifestCache = null;
// The update feed for the `teknik` command (shape: packages/cli/README.md, "teknik update feed").
function cliManifest() {
  const crypto = require('crypto');
  const files = [];
  for (const [name, f] of Object.entries(CLI_FILES)) {
    let buf; try { buf = fs.readFileSync(f.file); } catch { continue; }
    files.push({ name, dest: f.dest, size: buf.length, sha256: crypto.createHash('sha256').update(buf).digest('hex') });
  }
  const key = files.map((f) => f.sha256).join('');
  if (cliManifestCache && cliManifestCache.key === key) return cliManifestCache.value;
  let version = 'dev'; try { version = JSON.parse(fs.readFileSync(path.join(CLI_DIR, 'package.json'), 'utf8')).version; } catch { /* dev */ }
  let changelog = '';
  try { changelog = require('child_process').execFileSync('git', ['-C', config.ROOT, 'log', '-1', '--format=%s', '--', 'packages/cli', 'packages/providers'], { encoding: 'utf8', timeout: 3000 }).trim(); } catch { /* not a git checkout */ }
  const value = { version, changelog, files, generated_at: new Date().toISOString() };
  cliManifestCache = { key, value };
  return value;
}

// The one installer and its steps. install/teknik.sh asks what to set up and runs each step from the Core it was
// downloaded from; the old addresses are those steps, each still the same script with the same flags, so every
// command in old docs keeps working. The same table sits in install/teknik.sh (test/installer-teknik.test.js).
const INSTALL_STEPS = {
  'core-here': { file: ['computer', 'install.sh'], fill: true },  // Teknik Core on this computer (headless, Linux)
  code: { file: ['computer', 'code.sh'], fill: true },            // the coding agent (OpenCode wired to this Core)
  server: { file: ['install', 'self-host.sh'], fill: false },     // a Teknik Core server with Docker
};
const INSTALL_ALIASES = { 'core.sh': 'core-here', 'engine.sh': 'core-here', 'node.sh': 'core-here', 'code.sh': 'code', 'self-host.sh': 'server' };
const fillCore = (text) => text.replace(/__TEKNIK_CORE_URL__/g, config.publicUrl);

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

  const hasBrowserEndpoints = () => { try { return !!require('../browser').endpoint(); } catch { return false; } };
  router.add('GET', '/api/status', async (req, res) => {
    const models = await upstream.listModels(req.user.userId);
    const t = tools.availability({ userId: req.user.userId });
    const provs = await providers.list(req.user.userId);
    const mine = nodes.list({ userId: req.user.userId }); // only this user's computers (contracts section 31)
    json(res, 200, {
      version: pkg.version,
      nodes: mine,
      engines: mine, // same list: Teknik Engines are "nodes" in the protocol
      providers: provs.map((p) => ({ id: p.id, name: p.name, slug: p.slug, kind: p.kind, enabled: p.enabled, default_model: p.default_model })),
      models: models.map((m) => ({ id: m.id, label: m.label, role: m.role, deprecated: m.deprecated, available: m.available, description: m.description, provider: m.provider, via: m.via, group: m.owned_by })),
      default_model: config.models.default,
      features: {
        voice_in: upstream.available('whisper', req.user.userId), voice_out: upstream.available('tts', req.user.userId), images: upstream.available('image', req.user.userId),
        pc_tools: t.pc_shell, web_search: t.web_search,
        // The owner's own browser through the extension (core/browser-endpoint.js, phase 18 B2) is installed here.
        browser_endpoints: hasBrowserEndpoints(),
      },
    });
  });

  const sendScript = (res, text, type = 'text/x-shellscript; charset=utf-8') => {
    res.writeHead(200, { 'content-type': type, 'cache-control': 'no-cache' });
    res.end(text);
  };
  // The one installer, with this Core's address filled in (the teknik.sh website copy has none and asks).
  router.add('GET', '/install/teknik.sh', async (req, res) => {
    sendScript(res, fillCore(fs.readFileSync(path.join(config.ROOT, 'install', 'teknik.sh'), 'utf8')));
  }, { public: true });
  router.add('GET', '/install/teknik.ps1', async (req, res) => {
    sendScript(res, fillCore(fs.readFileSync(path.join(config.ROOT, 'install', 'teknik.ps1'), 'utf8')), 'text/plain; charset=utf-8');
  }, { public: true });
  // The steps, at their old addresses: /install/core.sh (and the older /install/engine.sh, /install/node.sh) is
  // Teknik Core on this computer, /install/code.sh the coding agent, /install/self-host.sh a server.
  for (const [alias, step] of Object.entries(INSTALL_ALIASES)) {
    router.add('GET', `/install/${alias}`, async (req, res) => {
      const def = INSTALL_STEPS[step];
      const file = path.join(config.ROOT, ...def.file);
      if (!fs.existsSync(file)) return error(res, 404, 'not available yet', 'not_found');
      const text = fs.readFileSync(file, 'utf8');
      sendScript(res, def.fill ? fillCore(text) : text);
    }, { public: true });
  }
  // The `teknik` command's files, for teknik.sh / teknik.ps1 and `teknik update` (files at /install/files/<name>).
  router.add('GET', '/install/cli-manifest.json', async (req, res) => json(res, 200, cliManifest()), { public: true });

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

module.exports = { register, engineManifest, cliManifest, cliFiles, CLI_VENDOR, INSTALL_FILES, INSTALL_STEPS, INSTALL_ALIASES };
