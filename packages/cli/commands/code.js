'use strict';
// teknik code: OpenCode (upstream, pinned) wired to Teknik, in this terminal. Plan section 2.5 (C1 to C12) and 5.1.
//
//   teknik code [dir] [opencode options]      OpenCode in this folder (or dir), with the teknik provider and plugin
//   teknik code --continue <conversation id>  continue a Teknik conversation in the terminal (a private OpenCode
//                                             server, --standalone, so this run's plugin sees TEKNIK_CONTINUE)
//   teknik code --review                      OpenCode asks before every edit (this run only)
//   teknik code --desktop [dir]               open the folder in the Code view of the Teknik desktop app instead
//   teknik code --setup                       install or update OpenCode, the Teknik plugin, the provider config and
//                                             the teknik-code command (what computer/code.sh runs)
//   teknik code --ssh <target>[:/path]        OpenCode on another computer over ssh; the AI key stays here
//                                             (packages/cli/ssh/run.js, docs/contracts.md section 32). --install
//                                             answers the "install teknik there?" question.
//   teknik code --tunnel <id> [dir]           the remote side of --ssh (hidden; only the local side runs it)
//   teknik code --headless [dir]              OpenCode with no terminal, shared live with the Core (what a computer runs
//                                             for a session started from the app, docs/contracts.md section 36):
//                                             `opencode serve --stdio` in the folder, the plugin from
//                                             OPENCODE_CONFIG_CONTENT with share:{mode:'full'}; prints {"live_id":".."}
//                                             once shared; ends when the live session ends or on SIGTERM.
//                                             --probe prints {"teknik", "opencode"} versions instead.
//   teknik-code ...                           the older command: `teknik code --compat`, parsed exactly as before
//
// The OpenCode config (~/.config/opencode/opencode.json, JSONC allowed) keeps everything else the user has there: a
// `teknik` provider and one Teknik plugin entry are merged in, the previous file is copied to opencode.json.bak-teknik
// first, and the file is only written when something changed. A Core profile writes the Core's coder/main/quick
// models with the key from code.key (so plain `opencode` works too); an own-AI profile writes the user's provider with
// provider.key and runs the plugin in local mode over the local store (when this install has one).
// Overrides: TEKNIK_OPENCODE_VERSION (or prefs.opencode.version), TEKNIK_PLUGIN (plugin spec or a local folder),
// TEKNIK_PLUGIN_OPTIONS (JSON merged into the plugin options), TEKNIK_OPENCODE_BIN (use this OpenCode, never install),
// TEKNIK_OPENCODE_INSTALLER (a local copy of OpenCode's install script), TEKNIK_LOCAL_STORE (the store adapter module),
// TEKNIK_DESKTOP_BIN (the desktop app), TEKNIK_BIN_DIR (where teknik-code goes), OPENCODE_CONFIG_DIR.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const { Config, dirs, files, writeAtomic, checkUrl, cleanUrl, checkName } = require('../config');
const { CliError, EXIT, usage, notSetUp } = require('../errors');
const { UA } = require('../core');
const pt = require('../passthrough');

const WIN = process.platform === 'win32';
const OPENCODE_VERSION = '2.6.4'; // the release the plugin is tested with (nightly also checks the latest)
const PLUGIN_SPEC = 'git+https://github.com/teknikii/teknik-ai.git#path:packages/opencode-plugin';
const OPENCODE_INSTALL = 'https://opencode.ai/install'; // OpenCode's own installer (upstream, not a Teknik service)
const UUID = /^[0-9a-fA-F-]{36}$/;
const CLI_ROOT = path.join(__dirname, '..');
// The home folder of the env a run was given (tests and children pass their own HOME), else the user's.
const homeOf = (env = process.env) => (WIN ? env.USERPROFILE : env.HOME) || os.homedir();

// The provider entries are shared with the desktop app's Code view agent (packages/cli/opencode-providers.js).
const { CORE_MODELS, coreProvider } = require('../opencode-providers');

// ---------- arguments ----------

// --mode words (the full list of aliases is in packages/permissions; these are the ones the help names).
const PERM_ALIASES = { ask: 'ask', manual: 'ask', edits: 'edits', 'accept-edits': 'edits', accept: 'edits', auto: 'auto', plan: 'plan', bypass: 'bypass' };

// Words after `teknik code`. Ours: --continue <uuid>, --review, --desktop, --setup, --profile, and with --setup or
// --desktop: --json, --core, --key, --key-stdin, --yes. Everything else goes to OpenCode in the same order
// (`--continue` without a conversation id is OpenCode's own "continue the last session").
// compat (teknik-code): only a leading `--continue <uuid>` is ours, exactly like the old wrapper.
function parseArgs(argv, { compat = false } = {}) {
  const o = { compat, continueId: null, review: false, desktop: false, setup: false, json: false, profile: null, core: null, key: null, keyStdin: false, yes: false,
    ssh: null, install: false, nodeFromNodejs: false, tunnel: null, opencode: [] };
  if (compat) {
    if (argv[0] === '--continue' && UUID.test(argv[1] || '')) { o.continueId = argv[1]; o.opencode = argv.slice(2); } else o.opencode = argv.slice();
    return o;
  }
  const end = argv.indexOf('--');
  const head = end < 0 ? argv : argv.slice(0, end);
  const ours = head.includes('--setup') || head.includes('--desktop');
  const setupOnly = new Set(['--core', '--key', '--key-stdin']);
  for (let i = 0; i < head.length; i++) {
    const a = head[i];
    const eq = a.startsWith('--') ? a.indexOf('=') : -1;
    const name = eq > 0 ? a.slice(0, eq) : a;
    const inline = eq > 0 ? a.slice(eq + 1) : undefined;
    const value = () => {
      if (inline !== undefined) return inline;
      if (i + 1 >= head.length) throw usage(`${name} needs a value`);
      return head[++i];
    };
    const flag = () => { if (inline !== undefined) throw usage(`${name} takes no value`); return true; };
    if (setupOnly.has(name) && !head.includes('--setup')) throw usage(`${name} goes with --setup.`);
    switch (name) {
      case '--continue': {
        const v = inline !== undefined ? inline : head[i + 1];
        if (UUID.test(v || '')) { o.continueId = v; if (inline === undefined) i++; } else o.opencode.push(a);
        break;
      }
      case '--review': o.review = flag(); break;
      // Permission modes (docs/plans/permission-modes.md): OpenCode rules for this run, Plan uses its plan agent.
      case '--mode': case '--permission-mode': o.mode = value(); break;
      case '--desktop': o.desktop = flag(); break;
      case '--setup': o.setup = flag(); break;
      case '--profile': o.profile = checkName(value()); break;
      case '--core': o.core = value(); break;
      case '--key': o.key = value(); break;
      case '--key-stdin': o.keyStdin = flag(); break;
      // WP-R5a: share this run with the Core (docs/contracts.md section 35). --share is full, --share=view watch-only.
      case '--share': if (inline !== undefined && inline !== 'full' && inline !== 'view') throw usage('--share is --share or --share=view'); o.share = inline || 'full'; break;
      case '--ssh': o.ssh = value(); break;
      case '--install': o.install = flag(); break;
      case '--node-from-nodejs-org': o.nodeFromNodejs = flag(); break;
      case '--tunnel': o.tunnel = value(); break;
      // WP-R6: a session on this computer started from the app (docs/contracts.md section 36).
      case '--headless': o.headless = flag(); break;
      case '--probe': o.probe = flag(); break;
      case '--json': if (ours) o.json = flag(); else o.opencode.push(a); break;
      case '--yes': case '-y': if (ours) o.yes = true; else o.opencode.push(a); break;
      default: o.opencode.push(a);
    }
  }
  if (end >= 0) o.opencode.push(...argv.slice(end + 1));
  if (o.setup && o.desktop) throw usage('Pick one: --setup or --desktop.');
  if (o.setup && (o.continueId || o.review)) throw usage('--setup only sets things up; start `teknik code` again afterwards.');
  if (o.core) o.core = checkUrl(o.core);
  if ((o.install || o.nodeFromNodejs) && !o.ssh) throw usage(`${o.install ? '--install' : '--node-from-nodejs-org'} goes with --ssh.`);
  if (o.ssh && (o.setup || o.desktop || o.tunnel)) throw usage(`--ssh does not go with ${o.setup ? '--setup' : o.desktop ? '--desktop' : '--tunnel'}.`);
  if (o.tunnel && (o.setup || o.desktop)) throw usage('--tunnel is only run by `teknik code --ssh`.');
  if (o.ssh) require('../ssh/target').parseTarget(o.ssh); // exit 2 before anything runs
  if (o.probe && !o.headless) throw usage('--probe goes with --headless.');
  if (o.mode !== undefined) {
    const other = o.setup ? '--setup' : o.desktop ? '--desktop' : o.ssh ? '--ssh' : o.tunnel ? '--tunnel' : o.headless ? '--headless' : null;
    if (other) throw usage(`--mode does not go with ${other}.`);
    const m = PERM_ALIASES[String(o.mode).trim().toLowerCase()];
    if (!m) throw usage('--mode is one of ask, edits, auto, plan, bypass.');
    o.mode = m;
  }
  if (o.headless) {
    const other = o.setup ? '--setup' : o.desktop ? '--desktop' : o.ssh ? '--ssh' : o.tunnel ? '--tunnel' : o.continueId ? '--continue' : o.review ? '--review' : null;
    if (other) throw usage(`--headless does not go with ${other}.`);
    if (o.share === 'view') throw usage('A headless session is steered from the app, so it is shared in full (--share or no --share).');
    o.share = 'full';
  }
  return o;
}

// The folder a run is about: the first word for OpenCode that names an existing folder, else here.
function folderOf(words, cwd = process.cwd()) {
  for (const w of words) {
    if (w.startsWith('-')) continue;
    const p = path.resolve(cwd, w);
    try { if (fs.statSync(p).isDirectory()) return p; } catch { /* not a folder */ }
  }
  return path.resolve(cwd);
}

// ---------- JSONC ----------

// Removes comments and trailing commas outside strings (OpenCode reads opencode.json as JSONC).
function stripJsonc(text) {
  let s = String(text).replace(/^\uFEFF/, '');
  let out = '';
  for (let i = 0; i < s.length;) {
    const c = s[i];
    if (c === '"') {
      let j = i + 1;
      while (j < s.length && s[j] !== '"') j += s[j] === '\\' ? 2 : 1;
      out += s.slice(i, j + 1); i = j + 1; continue;
    }
    if (c === '/' && s[i + 1] === '/') { while (i < s.length && s[i] !== '\n') i++; continue; }
    if (c === '/' && s[i + 1] === '*') { const e = s.indexOf('*/', i + 2); i = e < 0 ? s.length : e + 2; out += ' '; continue; }
    out += c; i++;
  }
  s = out; out = '';
  for (let i = 0; i < s.length;) {
    const c = s[i];
    if (c === '"') {
      let j = i + 1;
      while (j < s.length && s[j] !== '"') j += s[j] === '\\' ? 2 : 1;
      out += s.slice(i, j + 1); i = j + 1; continue;
    }
    if (c === ',') {
      let j = i + 1;
      while (j < s.length && /\s/.test(s[j])) j++;
      if (s[j] === '}' || s[j] === ']') { i++; continue; }
    }
    out += c; i++;
  }
  return out;
}

// {cfg, jsonc} or throws a SyntaxError.
function parseConfig(raw) {
  if (!String(raw).trim()) return { cfg: {}, jsonc: false };
  try { return { cfg: JSON.parse(raw), jsonc: false }; } catch { /* maybe JSONC */ }
  const cfg = JSON.parse(stripJsonc(raw));
  return { cfg, jsonc: true };
}

// ---------- the OpenCode config ----------

function opencodeConfigDir(env = process.env) {
  if (env.OPENCODE_CONFIG_DIR) return env.OPENCODE_CONFIG_DIR;
  return path.join(env.XDG_CONFIG_HOME || path.join(homeOf(env), '.config'), 'opencode');
}

// opencode.json, else an existing opencode.jsonc, in the user's OpenCode config folder.
function opencodeConfigFile(env = process.env) {
  const d = opencodeConfigDir(env);
  const json = path.join(d, 'opencode.json');
  const jsonc = path.join(d, 'opencode.jsonc');
  return !pt.isFile(json) && pt.isFile(jsonc) ? jsonc : json;
}

const isTeknikPlugin = (p, spec) => {
  const s = String(typeof p === 'string' ? p : (p && p.package) || '');
  return s === spec || (/opencode-plugin/.test(s) && /teknik/i.test(s));
};

// `{file:...}` reference for OpenCode: the ~ form when the config folder is the usual one (what code.sh wrote).
function fileRef(file, env = process.env) {
  const usual = path.join(homeOf(env), '.config', 'teknik');
  if (path.dirname(path.resolve(file)) === usual) return `{file:~/.config/teknik/${path.basename(file)}}`;
  return `{file:${file}}`;
}


// Pure merge. plugin: 'add' (write the entry), 'keep' (update it only when there is one), 'remove'.
// providerId: 'teknik' (a Core) or 'teknik-own' (own AI, packages/cli/local/opencode.js). The other one's entry stays,
// so switching profiles back and forth keeps each provider; `model` follows the current profile.
// pluginDefaults: options used when neither the user nor pluginOptions set them.
const OUR_PROVIDERS = ['teknik', 'teknik-own'];
function mergeConfig(input, { provider, providerId = 'teknik', defaultModel, plugin = 'keep', pluginSpec = PLUGIN_SPEC, pluginOptions = {}, pluginDefaults = {}, dropOptions = [] }) {
  const cfg = JSON.parse(JSON.stringify(input && typeof input === 'object' && !Array.isArray(input) ? input : {}));
  cfg.$schema = cfg.$schema || 'https://opencode.ai/config.json';
  cfg.providers = cfg.providers && typeof cfg.providers === 'object' ? cfg.providers : {};
  cfg.providers[providerId] = provider;
  const ids = Object.keys(provider.models || {});
  // A model the user picked keeps working; one of our models the current provider does not have goes back to the
  // default (old ids like teknik/teknik-code, or the other profile kind's provider).
  const m = String(cfg.model || '');
  const ours = OUR_PROVIDERS.find((id) => m.startsWith(`${id}/`));
  if (defaultModel && (!cfg.model || (ours && !(ours === providerId && ids.includes(m.slice(ours.length + 1)))))) cfg.model = defaultModel;
  const list = Array.isArray(cfg.plugins) ? cfg.plugins : [];
  const olds = list.filter((p) => isTeknikPlugin(p, pluginSpec));
  const rest = list.filter((p) => !isTeknikPlugin(p, pluginSpec));
  if (plugin === 'add' || (plugin === 'keep' && olds.length)) {
    // Options the user set on any Teknik entry are kept (a bare entry from `opencode plugin add` has none).
    const prev = Object.assign({}, ...olds.map((o) => (o && typeof o === 'object' && o.options && typeof o.options === 'object' ? o.options : {})));
    for (const k of dropOptions) delete prev[k];
    const options = { mirror: true, tools: true, context: true, commands: true, websearch: 'auto', ...pluginDefaults, ...prev, ...pluginOptions };
    rest.push({ package: pluginSpec, options });
  }
  if (rest.length) cfg.plugins = rest; else delete cfg.plugins;
  return cfg;
}

// The local store module the plugin uses in own-AI mode (packages/local-store, found by packages/cli/local), or null.
// TEKNIK_LOCAL_STORE points at another one (tests, mirrors).
function findLocalStore(env = process.env, fromLocal = null) {
  if (env.TEKNIK_LOCAL_STORE) return pt.isFile(path.resolve(env.TEKNIK_LOCAL_STORE)) ? path.resolve(env.TEKNIK_LOCAL_STORE) : null;
  return fromLocal && pt.isFile(fromLocal) ? fromLocal : null;
}

function pluginSpec(env = process.env) { return env.TEKNIK_PLUGIN || PLUGIN_SPEC; }
const localPluginDir = (spec) => { try { return fs.statSync(spec).isDirectory(); } catch { return false; } };

function extraPluginOptions(env = process.env) {
  if (!env.TEKNIK_PLUGIN_OPTIONS) return {};
  let o;
  try { o = JSON.parse(env.TEKNIK_PLUGIN_OPTIONS); } catch { throw usage('TEKNIK_PLUGIN_OPTIONS is not JSON.'); }
  if (!o || typeof o !== 'object' || Array.isArray(o)) throw usage('TEKNIK_PLUGIN_OPTIONS must be a JSON object.');
  return o;
}

// What to merge for a profile: provider, default model, plugin options.
function profileConfig(profile, env = process.env) {
  const p = files(env);
  if (profile.kind === 'core') {
    return {
      provider: coreProvider(profile.core, fileRef(p.codeKey, env)),
      defaultModel: 'teknik/coder',
      pluginOptions: { core: cleanUrl(profile.core), keyEnv: 'TEKNIK_API_KEY', ...extraPluginOptions(env) },
      dropOptions: ['mode', 'store', 'dir'],
      store: null,
    };
  }
  const prov = profile.provider || {};
  if (!prov.base_url) throw new CliError(`Profile "${profile.name}" has no provider address. Run \`teknik setup --own-ai\`.`, { type: 'bad_profile', exit: EXIT.setup });
  // The entries own-AI mode needs come from packages/cli/local/opencode.js (WP-T4); this file only merges them.
  const L = require('../local/opencode').opencodeLocal(profile, { env, pluginSpec: pluginSpec(env) });
  const { mode: _m, store: fromLocal, dir, ...defaults } = L.plugin.options || {};
  const store = findLocalStore(env, fromLocal);
  return {
    providerId: L.providerId,
    provider: L.provider,
    defaultModel: L.model,
    pluginOptions: store ? { mode: 'local', store, dir, ...extraPluginOptions(env) } : null,
    pluginDefaults: defaults,
    dropOptions: ['core', 'keyEnv'],
    store,
  };
}

function copyBackup(file) {
  const bak = `${file}.bak-teknik`;
  fs.copyFileSync(file, bak);
  return bak;
}

// Reads, merges and (when it changed) writes the OpenCode config. setup: an unreadable file is saved aside and
// replaced (as code.sh did); a normal run leaves an unreadable file alone and says so.
function syncConfig(profile, { env = process.env, plugin, setup = false, note = () => {} } = {}) {
  const file = opencodeConfigFile(env);
  const pc = profileConfig(profile, env);
  let raw = null;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  let cfg = {}; let jsonc = false; let unreadable = null;
  if (raw !== null) {
    try { ({ cfg, jsonc } = parseConfig(raw)); } catch {
      if (!setup) { note(`Could not read ${file}; left it as it is. Fix it or run \`teknik code --setup\`.`); return { file, changed: false, skipped: true }; }
      unreadable = `${file}.bak-teknik-unreadable`;
      if (pt.isFile(unreadable)) unreadable = `${file}.bak-teknik-${Date.now()}`;
      fs.copyFileSync(file, unreadable);
      note(`could not read ${file}; saved it as ${unreadable} and started fresh`);
      cfg = {};
    }
  }
  let mode = plugin;
  if (!pc.pluginOptions) mode = 'remove'; // own AI without a local store in this install: no plugin
  const next = mergeConfig(cfg, { provider: pc.provider, providerId: pc.providerId || 'teknik', pluginDefaults: pc.pluginDefaults || {}, defaultModel: pc.defaultModel, plugin: mode, pluginSpec: pluginSpec(env), pluginOptions: pc.pluginOptions || {}, dropOptions: pc.dropOptions });
  const out = JSON.stringify(next, null, 2) + '\n';
  if (raw !== null && !unreadable && JSON.stringify(cfg) === JSON.stringify(next)) return { file, changed: false, model: next.model, plugin: !!next.plugins, store: pc.store };
  let backup = null;
  if (raw !== null && !unreadable) backup = copyBackup(file);
  let fileMode = 0o644;
  try { fileMode = fs.statSync(file).mode & 0o777; } catch { /* new file */ }
  writeAtomic(file, out, fileMode);
  if (jsonc) note(`${file} had comments; they are in ${backup}.`);
  return { file, changed: true, backup: backup || unreadable, model: next.model, plugin: (next.plugins || []).some((p) => isTeknikPlugin(p, pluginSpec(env))), store: pc.store };
}

// ---------- OpenCode itself ----------

function opencodeCandidates(env = process.env) {
  const home = homeOf(env);
  return [
    path.join(home, '.opencode', 'bin', WIN ? 'opencode.exe' : 'opencode'),
    // the copy the desktop app's Code view installs (desktop/src-tauri/src/code/agent.rs)
    path.join(dirs(env).data, 'opencode', 'bin', WIN ? 'opencode.exe' : 'opencode'),
    path.join(dirs(env).data, 'opencode', 'node_modules', '.bin', WIN ? 'opencode.cmd' : 'opencode'),
  ];
}

// {file, explicit} or null. TEKNIK_OPENCODE_BIN wins; then the official installer's place; then the PATH.
function findOpencode(env = process.env) {
  if (env.TEKNIK_OPENCODE_BIN) return pt.executable(env.TEKNIK_OPENCODE_BIN) ? { file: env.TEKNIK_OPENCODE_BIN, explicit: true } : null;
  for (const f of opencodeCandidates(env)) if (pt.executable(f)) return { file: f, explicit: false };
  const onPath = pt.which('opencode', env);
  return onPath ? { file: onPath, explicit: false } : null;
}

function opencodeVersion(file, env = process.env) {
  const r = spawnSync(file, ['--version'], { env, encoding: 'utf8', timeout: 20000, shell: WIN && /\.(cmd|bat)$/i.test(file) });
  const m = String(r.stdout || '').match(/\d+\.\d+\.\d+[\w.-]*/);
  return m ? m[0] : null;
}

function wantedVersion(config, env = process.env) {
  let pref = null;
  try { pref = config.load().cli.prefs.opencode.version; } catch { /* no config */ }
  return String(env.TEKNIK_OPENCODE_VERSION || pref || OPENCODE_VERSION).replace(/^v/, '');
}

// Runs OpenCode's own installer for one version. Output goes to stderr so --json stays clean.
async function installOpencode(version, { env = process.env } = {}) {
  let file; let args;
  if (env.TEKNIK_OPENCODE_INSTALLER) { file = 'bash'; args = [env.TEKNIK_OPENCODE_INSTALLER, '--no-modify-path', '--version', version]; }
  else if (WIN) { file = 'npm'; args = ['install', '--no-audit', '--no-fund', '--prefix', path.join(dirs(env).data, 'opencode'), `@opencode/cli@${version}`]; }
  else { file = 'bash'; args = ['-c', `curl -fsSL ${OPENCODE_INSTALL} | bash -s -- --no-modify-path --version "$1"`, 'opencode-install', version]; }
  const code = await new Promise((resolve) => {
    const child = spawn(file, args, { env, stdio: ['ignore', 2, 2], shell: WIN });
    child.on('error', () => resolve(-1));
    child.on('exit', (c) => resolve(c === null ? -1 : c));
  });
  if (code !== 0) throw new CliError(`Could not install OpenCode ${version} (the installer stopped with ${code}). Check the connection and run \`teknik code --setup\` again.`, { type: 'opencode_install_failed' });
  const found = findOpencode({ ...env, TEKNIK_OPENCODE_BIN: '' });
  if (!found) throw new CliError(`OpenCode ${version} was installed but cannot be found (looked in ${opencodeCandidates(env).join(', ')} and the PATH).`, { type: 'opencode_install_failed' });
  return found;
}

// Setup: install when missing, update when the version differs (never with TEKNIK_OPENCODE_BIN).
async function ensureOpencode(ctx, { update }) {
  const env = ctx.env;
  const version = wantedVersion(ctx.config, env);
  let found = findOpencode(env);
  if (found && (found.explicit || !update)) return { ...found, version: opencodeVersion(found.file, env), installed: false };
  if (env.TEKNIK_OPENCODE_BIN && !found) throw new CliError(`TEKNIK_OPENCODE_BIN is set to ${env.TEKNIK_OPENCODE_BIN}, but that is not a program.`, { type: 'opencode_missing', exit: EXIT.setup });
  const have = found ? opencodeVersion(found.file, env) : null;
  if (found && have && version !== 'latest' && have === version) return { ...found, version: have, installed: false };
  if (!update) {
    const ok = ctx.prompt.interactive && await ctx.prompt.confirm(`OpenCode is not installed. Install OpenCode ${version} now?`, { def: true });
    if (!ok) throw new CliError('OpenCode is not installed. Run `teknik code --setup` to install it.', { type: 'opencode_missing', exit: EXIT.setup });
  }
  ctx.note(`Installing OpenCode ${version}`);
  found = await installOpencode(version, { env });
  return { ...found, version: opencodeVersion(found.file, env), installed: true };
}

// `opencode plugin add <spec>`; a local folder needs no install (OpenCode loads it from the path).
async function addPlugin(oc, spec, env) {
  if (localPluginDir(spec)) return true;
  const code = await new Promise((resolve) => {
    const child = spawn(oc, ['plugin', 'add', spec], { env, stdio: ['ignore', 2, 2], shell: WIN && /\.(cmd|bat)$/i.test(oc) });
    child.on('error', () => resolve(-1));
    child.on('exit', (c) => resolve(c === null ? -1 : c));
  });
  return code === 0;
}

// ---------- profiles ----------

// The env profiles are read with: TEKNIK_CORE + TEKNIK_API_KEY together are a one-off Core; one of them alone is
// ignored here (teknik-code always read code.env over the environment).
function profileEnv(env) {
  if (env.TEKNIK_CORE && env.TEKNIK_API_KEY) return env;
  const e = { ...env }; delete e.TEKNIK_CORE; delete e.TEKNIK_API_KEY;
  return e;
}

function activeProfile(ctx, o) {
  const env = profileEnv(ctx.env);
  const config = env === ctx.env ? ctx.config : new Config(env);
  const p = config.active(o.profile || undefined);
  if (p && p.kind === 'core' && !p.api_key) throw notSetUp(`Profile "${p.name}" is not signed in. Run \`teknik login${p.name ? ` --profile ${p.name}` : ''}\`.`);
  return p;
}

async function readStdin(stream) {
  let s = '';
  for await (const c of stream) s += c;
  return s.trim();
}

// GET with a key; the HTTP status, or '000' when the Core could not be reached (what curl printed).
async function statusOf(url, key, { timeoutMs = 20000 } = {}) {
  try {
    const r = await fetch(url, { headers: { authorization: `Bearer ${key}`, 'user-agent': UA }, signal: AbortSignal.timeout(timeoutMs) });
    try { await r.arrayBuffer(); } catch { /* body not needed */ }
    return String(r.status);
  } catch { return '000'; }
}

// Setup's profile: --core (with --key, --key-stdin, TEKNIK_API_KEY, a saved key, the device link or a pasted key),
// else the current profile, else `teknik setup`.
async function setupProfile(ctx, o) {
  const env = ctx.env;
  const config = ctx.config;
  config.load();
  if (o.core) {
    const core = o.core;
    let key = o.key || (o.keyStdin ? await readStdin(ctx.stdin) : '') || env.TEKNIK_API_KEY || '';
    const profiles = config.cli.profiles;
    const same = Object.keys(profiles).find((n) => profiles[n].kind === 'core' && cleanUrl(profiles[n].core) === core);
    if (o.profile && profiles[o.profile] && profiles[o.profile].kind !== 'core') throw usage(`Profile "${o.profile}" uses your own AI. Pick another --profile name for a Core.`);
    const name = o.profile || same || (Object.keys(profiles).length ? null : 'default') || (() => {
      const base = require('./login').nameFromUrl(core);
      let n = base; let i = 2; while (profiles[n]) n = `${base.slice(0, 29)}-${i++}`; return n;
    })();
    if (!key && profiles[name] && config.creds.profiles[name]) key = config.creds.profiles[name].api_key || '';
    if (!key) {
      const how = await ctx.prompt.choose(`How should this computer sign in to ${core}?`, [
        { label: 'Approve it in Teknik', value: 'link', hint: 'shows a code to approve in the app' },
        { label: 'Paste an API key', value: 'key', hint: 'tk_..., from Settings > Keys' },
      ], { need: '--key tk_... or --key-stdin' });
      if (how === 'link') {
        const login = require('./login')[0];
        const lctx = { ...ctx, env: profileEnv({ ...env, TEKNIK_API_KEY: '', TEKNIK_CORE: '' }), flags: { core, profile: name } };
        await login.run(lctx);
        return { name, ...config.cli.profiles[name], ...(config.creds.profiles[name] || {}) };
      }
      key = await ctx.prompt.secret('Teknik API key (tk_..., make one in the Teknik app under Settings > Keys):');
    }
    if (!/^tk_\S+$/.test(key)) throw usage('A Teknik API key (tk_...) is needed: pass --key tk_... or set TEKNIK_API_KEY.');
    ctx.note(`Checking the key against ${core}`);
    const code = await statusOf(`${core}/api/me`, key);
    if (code === '401') throw new CliError('The core rejected this key (401).', { type: 'refused', exit: EXIT.refused, status: 401 });
    if (code === '200') ctx.note('key works');
    else ctx.note(`Could not check the key (HTTP ${code}); saving it anyway.`);
    const prev = profiles[name] || {};
    config.setProfile(name, { kind: 'core', core, user: prev.user || null, key_id: prev.key_id === undefined ? null : prev.key_id, scopes: prev.scopes === undefined ? null : prev.scopes }, { api_key: key });
    return { name, ...config.cli.profiles[name], api_key: key };
  }
  const p = activeProfile(ctx, o);
  if (p) {
    if (!p.oneOff) config.writeCompat(); // code.env / code.key match the current Core profile
    return p;
  }
  if (!ctx.prompt.interactive) throw notSetUp('Teknik is not set up here yet. Run `teknik code --setup --core <address>` (or `teknik setup`).');
  const setup = require('./setup')[0];
  await setup.run({ ...ctx, env: profileEnv(ctx.env), flags: {} });
  return activeProfile(ctx, {});
}

// ---------- the teknik-code command ----------

function binDir(env = process.env) {
  if (env.TEKNIK_BIN_DIR) return env.TEKNIK_BIN_DIR;
  return WIN ? path.join(dirs(env).data, 'bin') : path.join(homeOf(env), '.local', 'bin');
}

const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

// How teknik-code reaches `teknik`: the installed wrapper next to it, else this copy run with this Node.
function teknikCommand(env = process.env) {
  const w = path.join(binDir(env), WIN ? 'teknik.cmd' : 'teknik');
  if (pt.isFile(w)) return [w];
  return [process.execPath, path.join(CLI_ROOT, 'bin', 'teknik.js')];
}

function wrapperScript(cmd, { windows = WIN } = {}) {
  if (windows) {
    return ['@echo off', 'rem teknik-code: the older name of `teknik code` (OpenCode wired to Teknik), parsed as before.',
      `${cmd.map((c) => `"${c}"`).join(' ')} code --compat %*`, ''].join('\r\n');
  }
  return [
    '#!/bin/sh',
    '# teknik-code: the older name of `teknik code` (OpenCode wired to Teknik). It behaves as before:',
    '#   teknik-code                              start in the current folder',
    '#   teknik-code --continue <conversation id> pick up a conversation from the Teknik app (id from its address bar)',
    '# Every other option is passed to OpenCode as is. `teknik code --help` shows the newer options.',
    `exec ${cmd.map(shq).join(' ')} code --compat "$@"`,
    '',
  ].join('\n');
}

function writeWrapper(env = process.env) {
  const file = path.join(binDir(env), WIN ? 'teknik-code.cmd' : 'teknik-code');
  writeAtomic(file, wrapperScript(teknikCommand(env)), 0o755);
  return file;
}

// ---------- the desktop app ----------

function isElf(f) {
  try { const fd = fs.openSync(f, 'r'); const b = Buffer.alloc(4); fs.readSync(fd, b, 0, 4, 0); fs.closeSync(fd); return b.toString('latin1') === '\x7fELF'; } catch { return false; }
}

// The Teknik desktop app's program, or null. Its single-instance handler takes `--code <dir>`.
function findDesktop(env = process.env, { platform = process.platform, home = homeOf(env) } = {}) {
  if (env.TEKNIK_DESKTOP_BIN) return pt.executable(env.TEKNIK_DESKTOP_BIN) || (platform === 'win32' && pt.isFile(env.TEKNIK_DESKTOP_BIN)) ? env.TEKNIK_DESKTOP_BIN : null;
  if (platform === 'darwin') {
    for (const app of ['/Applications/Teknik.app', path.join(home, 'Applications', 'Teknik.app')]) {
      for (const n of ['Teknik', 'teknik']) { const f = path.join(app, 'Contents', 'MacOS', n); if (pt.isFile(f)) return f; }
    }
    return null;
  }
  if (platform === 'win32') {
    const roots = [env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Teknik'), env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Programs', 'Teknik'), env.ProgramFiles && path.join(env.ProgramFiles, 'Teknik')].filter(Boolean);
    for (const r of roots) for (const n of ['Teknik.exe', 'teknik.exe']) if (pt.isFile(path.join(r, n))) return path.join(r, n);
    return null;
  }
  // Linux: the .deb's program (a real binary, not this command's wrapper), then an AppImage.
  for (const f of ['/usr/bin/teknik', '/usr/local/bin/teknik', '/opt/Teknik/teknik']) if (isElf(f)) return f;
  for (const d of [path.join(home, 'Applications'), path.join(home, '.local', 'bin'), path.join(home, 'Downloads')]) {
    let names = [];
    try { names = fs.readdirSync(d); } catch { continue; }
    const img = names.filter((n) => /^Teknik.*\.AppImage$/i.test(n)).sort().pop();
    if (img && pt.executable(path.join(d, img))) return path.join(d, img);
  }
  return null;
}

function openDesktop(file, folder, { env = process.env, spawnFn = spawn } = {}) {
  const child = spawnFn(file, ['--code', folder], { env, stdio: 'ignore', detached: true });
  if (child.on) child.on('error', () => {});
  if (child.unref) child.unref();
  return true;
}

// ---------- running ----------

// OPENCODE_CONFIG_CONTENT for --mode: the mode's OpenCode rules (packages/permissions opencodeRules, the same ones
// the Code view uses) go after the config's own (the last matching rule wins).
function modeConfig(existing, rules) {
  let cfg = {};
  if (existing) { try { cfg = parseConfig(existing).cfg || {}; } catch { throw usage('OPENCODE_CONFIG_CONTENT is set but is not JSON; --mode cannot add to it.'); } }
  const before = Array.isArray(cfg.permissions) ? cfg.permissions : [];
  return JSON.stringify({ ...cfg, permissions: [...before, ...rules] });
}

// OPENCODE_CONFIG_CONTENT for --review: edits ask first (the last matching rule wins, so this goes last).
function reviewConfig(existing) {
  let cfg = {};
  if (existing) { try { cfg = parseConfig(existing).cfg || {}; } catch { throw usage('OPENCODE_CONFIG_CONTENT is set but is not JSON; --review cannot add to it.'); } }
  const rules = Array.isArray(cfg.permissions) ? cfg.permissions : [];
  return JSON.stringify({ ...cfg, permissions: [...rules, { action: 'edit', resource: '*', effect: 'ask' }] });
}

// What a launch runs: {args, env}. Pure apart from the profile passed in.
function launchPlan(o, profile, env = process.env) {
  const child = { ...env };
  if (profile && profile.kind === 'core') { child.TEKNIK_API_KEY = profile.api_key; child.TEKNIK_CORE = cleanUrl(profile.core); }
  let args = o.opencode.slice();
  if (o.continueId) child.TEKNIK_CONTINUE = o.continueId;
  if (o.mode && o.modeRules) child.OPENCODE_CONFIG_CONTENT = modeConfig(env.OPENCODE_CONFIG_CONTENT, o.modeRules);
  if (o.review) child.OPENCODE_CONFIG_CONTENT = reviewConfig(child.OPENCODE_CONFIG_CONTENT);
  // Plan: OpenCode's own read-only plan agent (Tab in OpenCode switches back to build when the plan is ready).
  if (o.mode === 'plan' && !args.some((a) => a === '--agent' || a.startsWith('--agent='))) args = ['--agent', 'plan', ...args];
  // WP-R5a: --share reaches this run's plugin only, through TEKNIK_PLUGIN_OPTIONS (never written to opencode.json).
  if (o.share) child.TEKNIK_PLUGIN_OPTIONS = JSON.stringify({ ...extraPluginOptions(env), share: { mode: o.share } });
  // A private server, so this run's plugin sees TEKNIK_CONTINUE / the review rule / the share option (a shared
  // background server would not).
  if ((o.continueId || o.review || o.share || o.mode) && !args.includes('--standalone')) args = ['--standalone', ...args];
  return { args, env: child };
}

async function launch(ctx, o) {
  const profile = activeProfile(ctx, o);
  if (!profile && o.continueId) throw notSetUp('Continuing a conversation needs Teknik set up here. Run `teknik setup` (or `teknik code --setup`).');
  if (!profile) ctx.note('Teknik is not set up here, so OpenCode runs without it. Run `teknik code --setup` to add Teknik.');
  if (profile && profile.kind === 'local' && !(profile.provider && profile.provider.model)) ctx.note(`Profile "${profile.name}" has no model chosen yet. Run \`teknik setup --own-ai --model <id>\` or pick one in OpenCode with /models.`);
  const oc = await ensureOpencode(ctx, { update: false });
  if (profile && !profile.oneOff) {
    let prefPlugin = false;
    try { prefPlugin = !!ctx.config.load().cli.prefs.opencode.plugin; } catch { /* no config */ }
    const plugin = prefPlugin || localPluginDir(pluginSpec(ctx.env)) ? 'add' : 'keep';
    try { syncConfig(profile, { env: ctx.env, plugin, note: ctx.note }); } catch (e) {
      if (e instanceof CliError) throw e;
      ctx.note(`Could not update the OpenCode config (${e.message}); starting with it as it is.`);
    }
  }
  if (o.continueId && profile.kind === 'core') {
    const code = await statusOf(`${cleanUrl(profile.core)}/api/conversations/${o.continueId}`, profile.api_key);
    if (code !== '200') throw new CliError(`Teknik has no conversation ${o.continueId} for this key (HTTP ${code}).`, { type: 'no_conversation', exit: EXIT.failed });
  }
  if (o.share) {
    // WP-R5a: live sessions go through the user's own Core; own AI has none (exit 4).
    if (!profile || profile.kind !== 'core') throw new CliError('Sharing a session needs a Teknik Core profile (`teknik login`); your own AI has no Core to share with.', { type: 'needs_core', exit: EXIT.needsCore });
    const core = cleanUrl(profile.core);
    ctx.note(o.share === 'view' ? `Shared with ${core} (your account). The app can watch. /unshare stops.` : `Shared with ${core} (your account). The app can send messages and approve. /unshare stops.`);
  }
  if (o.mode) {
    const P = await require('../permissions').loadPermissions();
    o.modeRules = P.opencodeRules(o.mode, { answer: false });
    if (o.mode === 'bypass') ctx.note(`Bypass: ${P.BYPASS_WARNING}`);
  }
  const plan = launchPlan(o, profile, ctx.env);
  ctx.exitCode = await pt.run(oc.file, plan.args, { env: plan.env, label: 'OpenCode' });
  return undefined;
}

// ---------- headless: a session started from the app (docs/contracts.md section 36, WP-R6) ----------
//
// Spike result (OpenCode 2.6.4): `opencode serve --stdio --hostname 127.0.0.1 --port 0` runs with no terminal and
// prints {"url"} on its first line; it ends when its stdin closes, so it never outlives this process. Plugins load
// when a folder is first used: one request (GET /api/command, the server's own cwd as the folder) loads the Teknik
// plugin, which shares itself with the Core (share:{mode:'full'}) and runs what the app sends with session.prompt
// (the first app message creates the OpenCode session). OPENCODE_PASSWORD is ours and random, and the server only
// listens on 127.0.0.1.
const CLI_VERSION = (() => { try { return require('../package.json').version; } catch { return 'dev'; } })();
const sleep = (ms) => new Promise((r) => { const t = setTimeout(r, ms); if (t.unref) t.unref(); });

// OPENCODE_CONFIG_CONTENT for a headless run: the `teknik` provider on this Core with the key from the environment, and
// the Teknik plugin sharing the session. "-teknik" first drops a Teknik plugin the user's own opencode.json loads
// (two plugins with the same id would keep the first one, which does not share).
function headlessConfig({ core, pluginSpec: spec, pluginOptions = {}, existing }) {
  let cfg = {};
  if (existing) { try { cfg = parseConfig(existing).cfg || {}; } catch { throw usage('OPENCODE_CONFIG_CONTENT is set but is not JSON.'); } }
  const plugins = (Array.isArray(cfg.plugins) ? cfg.plugins : []).filter((p) => !(p && (p === spec || p.package === spec)));
  return {
    ...cfg,
    providers: {
      ...(cfg.providers || {}),
      teknik: { ...coreProvider(core, '{env:TEKNIK_API_KEY}') },
    },
    model: cfg.model || 'teknik/coder',
    plugins: [...plugins, '-teknik', { package: spec, options: { ...pluginOptions, core, keyEnv: 'TEKNIK_API_KEY', share: { mode: 'full' } } }],
  };
}

async function coreFetch(core, key, method, p, body, { timeoutMs = 15000 } = {}) {
  const r = await fetch(`${core}${p}`, {
    method, signal: AbortSignal.timeout(timeoutMs),
    headers: { authorization: `Bearer ${key}`, 'user-agent': UA, accept: 'application/json', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let j = null; try { j = await r.json(); } catch { /* empty */ }
  return { status: r.status, json: j };
}

async function headless(ctx, o) {
  const env = ctx.env;
  if (o.probe) {
    const oc = findOpencode(env);
    ctx.say(JSON.stringify({ teknik: CLI_VERSION, opencode: oc ? opencodeVersion(oc.file, env) : null }));
    return undefined;
  }
  const profile = activeProfile(ctx, o);
  if (!profile || profile.kind !== 'core') throw new CliError('A headless session needs a Teknik Core (TEKNIK_CORE and TEKNIK_API_KEY, or `teknik login`).', { type: 'needs_core', exit: EXIT.needsCore });
  const words = o.opencode.filter((w) => w !== '--standalone');
  if (words.length > 1 || (words[0] && words[0].startsWith('-'))) throw usage('--headless takes one folder and no OpenCode options.');
  let folder = path.resolve(ctx.cwd || process.cwd(), words[0] || '.');
  try { folder = fs.realpathSync(folder); if (!fs.statSync(folder).isDirectory()) throw new Error('not a folder'); } catch { throw new CliError(`There is no folder ${folder} on this computer.`, { type: 'no_folder' }); }
  const oc = findOpencode(env);
  if (!oc) throw new CliError('OpenCode is not installed on this computer. Run `teknik code --setup` here first.', { type: 'no_opencode' });
  const core = cleanUrl(profile.core); const key = profile.api_key;
  const poll = Number(env.TEKNIK_HEADLESS_POLL_MS) || 10000;
  const password = crypto.randomBytes(24).toString('base64url');
  const cfg = headlessConfig({ core, pluginSpec: pluginSpec(env), pluginOptions: extraPluginOptions(env), existing: env.OPENCODE_CONFIG_CONTENT });
  const child = { ...env, TEKNIK_CORE: core, TEKNIK_API_KEY: key, OPENCODE_PASSWORD: password, OPENCODE_CONFIG_CONTENT: JSON.stringify(cfg) };
  for (const k of ['TEKNIK_PROFILE', 'TEKNIK_SESSION_PROMPT', 'OPENCODE_SERVER_PASSWORD']) delete child[k];
  const prompt = typeof env.TEKNIK_SESSION_PROMPT === 'string' ? env.TEKNIK_SESSION_PROMPT.trim() : '';

  const started = Date.now();
  const srv = spawn(oc.file, ['serve', '--stdio', '--hostname', '127.0.0.1', '--port', '0'], { cwd: folder, env: child, stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true, shell: WIN && /\.(cmd|bat)$/i.test(oc.file) });
  srv.stdin.on('error', () => {});
  let exited = null;
  const exitP = new Promise((resolve) => srv.on('exit', (code, signal) => { exited = code === null ? pt.signalCode(signal) : code; resolve(exited); }));
  srv.on('error', () => {});
  let stopping = false;
  const shutdown = () => {
    if (stopping) return; stopping = true;
    try { srv.stdin.end(); } catch { /* closed */ } // --stdio: the server ends when its stdin closes
    const t = setTimeout(() => { try { srv.kill('SIGTERM'); } catch { /* gone */ } }, 3000); if (t.unref) t.unref();
    const k = setTimeout(() => { try { srv.kill('SIGKILL'); } catch { /* gone */ } }, 8000); if (k.unref) k.unref();
  };
  const onSignal = () => shutdown();
  process.once('SIGTERM', onSignal); process.once('SIGINT', onSignal);
  const fail = (msg, type = 'headless_failed') => { shutdown(); return new CliError(msg, { type }); };
  try {
    // 1. The server's address.
    const url = await new Promise((resolve, reject) => {
      let buf = '';
      const t = setTimeout(() => reject(fail('OpenCode did not start in time.')), Number(env.TEKNIK_HEADLESS_START_MS) || 60000);
      srv.stdout.on('data', (d) => {
        buf += d.toString('utf8');
        const nl = buf.indexOf('\n'); if (nl < 0) return;
        clearTimeout(t);
        let u = null; try { u = JSON.parse(buf.slice(0, nl)).url; } catch { /* not JSON */ }
        if (typeof u === 'string' && /^http:\/\/127\.0\.0\.1:\d+\/?$/.test(u)) resolve(u.replace(/\/$/, '')); else reject(fail('OpenCode did not say where it listens.'));
      });
      exitP.then((c) => { clearTimeout(t); reject(fail(`OpenCode ended (${c}) before it started.`)); });
    });
    srv.stdout.resume();
    // 2. Using the folder loads the plugin, which shares the session; find it in GET /api/live (this key's newest
    //    open OpenCode session in this folder).
    const basic = `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`;
    let liveId = null;
    const deadline = Date.now() + (Number(env.TEKNIK_HEADLESS_SHARE_MS) || 45000);
    while (!liveId && Date.now() < deadline && exited === null && !stopping) {
      try { await fetch(`${url}/api/command`, { headers: { authorization: basic, 'x-opencode-directory': encodeURIComponent(folder) }, signal: AbortSignal.timeout(10000) }); } catch { /* still loading */ }
      const r = await coreFetch(core, key, 'GET', '/api/live').catch(() => null);
      if (r && (r.status === 401 || r.status === 403)) throw fail(`The Core refused this key (HTTP ${r.status}).`, 'refused');
      const mine = r && r.status === 200 && r.json && Array.isArray(r.json.data)
        ? r.json.data.filter((x) => x.state !== 'ended' && x.kind === 'code' && x.folder === folder && Date.parse(x.started_at) >= started - 5000) : [];
      if (mine.length) liveId = mine[0].id; else await sleep(1000);
    }
    if (!liveId) throw fail(exited !== null ? `OpenCode ended (${exited}) before the session was shared.` : 'The session was not shared with the Core in time (is the Teknik plugin installed? Run `teknik code --setup`).');
    ctx.stdout.write(`${JSON.stringify({ live_id: liveId })}\n`);
    ctx.note(`Shared with ${core} (your account) as live session ${liveId}. The app can send messages and approve. Ctrl+C stops.`);
    // 3. The first message, as if typed in the app.
    if (prompt) {
      const r = await coreFetch(core, key, 'POST', `/api/live/${encodeURIComponent(liveId)}/input`, { type: 'message', text: prompt }).catch((e) => ({ status: 0, json: { error: { message: e.message } } }));
      if (r.status !== 202) ctx.note(`Could not send the first message (${(r.json && r.json.error && r.json.error.message) || `HTTP ${r.status}`}).`);
    }
    // 4. Run until the live session ends, OpenCode exits, or a signal.
    while (exited === null && !stopping) {
      await Promise.race([exitP, sleep(poll)]);
      if (exited !== null || stopping) break;
      const r = await coreFetch(core, key, 'GET', `/api/live/${encodeURIComponent(liveId)}`).catch(() => null);
      if (r && (r.status === 404 || r.status === 401 || r.status === 403 || (r.status === 200 && r.json && r.json.state === 'ended'))) {
        ctx.note('The live session ended, so this session stops.');
        shutdown();
      }
    }
    shutdown();
    await exitP;
    ctx.exitCode = stopping ? 0 : exited;
    return undefined;
  } finally {
    process.removeListener('SIGTERM', onSignal); process.removeListener('SIGINT', onSignal);
  }
}

async function setup(ctx, o) {
  const env = ctx.env;
  const profile = await setupProfile(ctx, o);
  const oc = await ensureOpencode(ctx, { update: true });
  const spec = pluginSpec(env);
  ctx.note('Installing the Teknik plugin for OpenCode');
  let pluginOk = await addPlugin(oc.file, spec, env);
  if (!pluginOk) ctx.note('Could not install the Teknik plugin; OpenCode still works, without shared history and Teknik tools. Run `teknik code --setup` again later.');
  try { ctx.config.setPref(['opencode', 'plugin'], pluginOk); } catch { /* a one-off profile has no cli.json to write */ }
  const result = { profile: profile.name || null, kind: profile.kind, opencode: { file: oc.file, version: oc.version, installed: oc.installed }, plugin: pluginOk };
  if (profile.oneOff) {
    result.config = { skipped: true };
    ctx.note('TEKNIK_CORE and TEKNIK_API_KEY are set for this run only, so the OpenCode config was left as it is.');
  } else {
    const r = syncConfig(profile, { env, plugin: pluginOk ? 'add' : 'remove', setup: true, note: ctx.note });
    pluginOk = pluginOk && r.plugin;
    result.plugin = pluginOk;
    result.config = { file: r.file, changed: r.changed, backup: r.backup || null, model: r.model || null };
    if (profile.kind === 'local' && !r.store) ctx.note('This install has no local store yet, so terminal chats are not saved and the plugin is off in own-AI mode.');
  }
  result.wrapper = writeWrapper(env);
  return result;
}

function setupText(r, ctx) {
  const dir = path.dirname(r.wrapper);
  const onPath = String(ctx.env.PATH || '').split(path.delimiter).includes(dir);
  const lines = [
    `${ctx.paint.green('Done')}: OpenCode ${r.opencode.version || ''} with ${r.kind === 'core' ? 'your Teknik Core' : 'your own AI'}${r.plugin ? ' and the Teknik plugin' : ''}.`.replace('  ', ' '),
  ];
  if (r.config && r.config.file) lines.push(`OpenCode config: ${r.config.file}${r.config.changed ? (r.config.backup ? ` (the previous one is in ${r.config.backup})` : '') : ' (no changes needed)'}`);
  lines.push(
    'Start it in any project folder:   teknik code   (or teknik-code)',
    'Continue an app conversation:     teknik code --continue <conversation id>',
  );
  if (r.kind === 'core') {
    lines.push('Models: teknik/coder (default), teknik/main, teknik/quick  (switch with /models)');
    lines.push('The models run on a computer running Teknik Core (or a provider set up in your Core), so that must be online.');
  } else if (r.config && r.config.model) lines.push(`Model: ${r.config.model}  (switch with /models)`);
  if (!onPath) lines.push(`${dir} is not on your PATH. Add it, for example in ~/.bashrc:  export PATH="${dir}:$PATH"`);
  return lines.join('\n');
}

const FEATURES = [
  'code.open-folder', 'code.file-tree', 'code.search', 'code.palette', 'code.lsp', 'code.terminal', 'code.ai-panel',
  'code.ai-review', 'code.ai-backend', 'cli.opencode', 'cli.provider', 'cli.mirror', 'cli.context', 'cli.tools',
  'cli.continue', 'cli.plugin-optional', 'cli.overrides', 'cli.nightly', 'cli.slash-commands', 'cli.web-search',
  'live.share',
  'cli.ssh', 'code.remote',
];

module.exports = {
  name: 'code',
  summary: 'Code with AI in this folder: OpenCode wired to Teknik (teknik-code is the older name)',
  usage: 'teknik code [dir] [--continue <conversation id>] [--review] [--mode ask|edits|auto|plan|bypass] [--share[=view]] [--desktop] [--setup] [--ssh <target>[:/path] [--install]] [-- opencode options]',
  passthrough: true,
  help: `
Runs OpenCode with your Teknik Core (the coder, main and quick models, history, memories, Teknik tools and slash
commands) or with your own AI. Words teknik does not know go to OpenCode unchanged, so \`teknik code run "fix the
tests"\` works; put them after \`--\` to be sure. --setup installs or updates OpenCode ${OPENCODE_VERSION}.
--setup also takes --json. --profile <name> uses another profile for one run.

--ssh user@host[:/path] runs OpenCode on that computer over your own ssh, while the AI key stays on this one: the
remote only gets a short-lived token for a tunnel back here. teknik is installed there only after you say yes
(--install says yes without asking; --node-from-nodejs-org also allows fetching Node.js there).

Plain \`opencode\` keeps working with the same config. Overrides: TEKNIK_OPENCODE_VERSION, TEKNIK_PLUGIN,
TEKNIK_PLUGIN_OPTIONS, TEKNIK_OPENCODE_BIN.`,
  flags: {
    continue: { type: 'string', value: 'conversation id', desc: 'continue a Teknik conversation in the terminal' },
    review: { type: 'boolean', desc: 'OpenCode asks before every edit (this run)' },
    mode: { type: 'string', value: 'ask|edits|auto|plan|bypass', desc: 'permission mode for this run (Plan starts OpenCode\'s plan agent)' },
    share: { type: 'string', value: 'view', desc: 'share this run with your Core: the app can watch, send messages and approve (=view: watch only)' },
    desktop: { type: 'boolean', desc: 'open the folder in the Teknik desktop app' },
    setup: { type: 'boolean', desc: 'install or update OpenCode, the plugin and the config' },
    core: { type: 'string', value: 'address', desc: 'with --setup: the Teknik Core' },
    key: { type: 'string', value: 'tk_...', desc: 'with --setup: an API key for that Core' },
    'key-stdin': { type: 'boolean', desc: 'with --setup: read the API key from stdin' },
    ssh: { type: 'string', value: 'user@host[:/path]', desc: 'run OpenCode on another computer; the AI key stays here' },
    install: { type: 'boolean', desc: 'with --ssh: install teknik there without asking' },
    'node-from-nodejs-org': { type: 'boolean', desc: 'with --ssh: allow fetching Node.js from nodejs.org there' },
    headless: { type: 'boolean', desc: 'no terminal: OpenCode shared live with your Core (what a computer runs for a session started from the app)' },
    probe: { type: 'boolean', desc: 'with --headless: print the teknik and OpenCode versions as JSON' },
  },
  features: FEATURES,
  complete(ctx, words) { return words.length ? (words[words.length - 1] === '--mode' ? ['ask', 'edits', 'auto', 'plan', 'bypass'] : []) : ['--continue', '--review', '--mode', '--share', '--desktop', '--setup', '--ssh', '--headless', '--profile']; },
  async run(ctx) {
    const compat = ctx.args[0] === '--compat';
    const o = parseArgs(compat ? ctx.args.slice(1) : ctx.args, { compat });
    const out = (r, text) => { ctx.say(o.json ? JSON.stringify(r) : text); return undefined; };
    if (o.setup) {
      try {
        const r = await setup(ctx, o);
        return out(r, setupText(r, ctx));
      } catch (e) {
        if (o.json && e instanceof CliError) { ctx.say(JSON.stringify({ error: { message: e.message, type: e.type, code: e.exit } })); ctx.exitCode = e.exit; return undefined; }
        throw e;
      }
    }
    if (o.desktop) {
      const folder = folderOf(o.opencode);
      const app = findDesktop(ctx.env);
      if (!app) {
        const e = new CliError('The Teknik desktop app was not found on this computer. Install it from your Teknik Core\'s download page, or set TEKNIK_DESKTOP_BIN to its program.', { type: 'desktop_missing' });
        if (o.json) { ctx.say(JSON.stringify({ error: { message: e.message, type: e.type, code: e.exit } })); ctx.exitCode = e.exit; return undefined; }
        throw e;
      }
      openDesktop(app, folder, { env: ctx.env });
      return out({ desktop: app, folder }, `Opening ${folder} in Teknik.`);
    }
    if (o.headless) return headless(ctx, o);
    if (o.tunnel) return require('../ssh/run').tunnelLaunch(ctx, o, { ensureOpencode, reviewConfig, pluginSpec, extraPluginOptions });
    if (o.ssh) return require('../ssh/run').sshLaunch(ctx, o, { activeProfile, CORE_MODELS });
    return launch(ctx, o);
  },
  // for tests and other commands
  parseArgs, stripJsonc, parseConfig, mergeConfig, syncConfig, coreProvider, profileConfig, findLocalStore,
  findOpencode, opencodeVersion, wantedVersion, installOpencode, opencodeConfigFile, wrapperScript, writeWrapper, binDir,
  findDesktop, openDesktop, launchPlan, reviewConfig, modeConfig, folderOf, OPENCODE_VERSION, PLUGIN_SPEC, CORE_MODELS, headlessConfig,
};
