'use strict';
// Config files of the `teknik` command (docs/contracts.md section 30).
//   cli.json          profiles and preferences, never secrets (644)
//   credentials.json  secrets per profile (600)
//   code.env/code.key compatibility files read by the OpenCode plugin and opencode.json (600), rewritten whenever the
//                     current profile is a Core profile
//   provider.key      the current own-AI profile's provider key (600)
// Nothing here has a built-in Core or provider address.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { CliError, usage, notSetUp, EXIT } = require('./errors');

const PROFILE_NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const KINDS = ['core', 'local'];

function dirs(env = process.env) {
  const home = os.homedir();
  const win = process.platform === 'win32';
  return {
    config: env.TEKNIK_CONFIG_DIR || path.join(home, '.config', 'teknik'),
    data: env.TEKNIK_HOME || (win ? path.join(env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'Teknik') : path.join(home, '.local', 'share', 'teknik')),
  };
}

function files(env) {
  const d = dirs(env).config;
  return {
    dir: d,
    cli: path.join(d, 'cli.json'),
    credentials: path.join(d, 'credentials.json'),
    codeEnv: path.join(d, 'code.env'),
    codeKey: path.join(d, 'code.key'),
    providerKey: path.join(d, 'provider.key'),
  };
}

// Atomic write: temp file in the same folder, then rename. mode applies to the new file.
function writeAtomic(file, text, mode = 0o644) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now().toString(36)}.tmp`;
  try {
    fs.writeFileSync(tmp, text, { mode });
    if (process.platform !== 'win32') fs.chmodSync(tmp, mode);
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* already gone */ }
    throw e;
  }
}

function readJson(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  try { return JSON.parse(text); } catch {
    throw new CliError(`${file} is not valid JSON. Fix it or move it away, then run teknik again.`, { type: 'bad_config' });
  }
}

const emptyCli = () => ({ version: 1, current: null, profiles: {}, prefs: { color: 'auto', updates: { auto: true, url: null }, opencode: { version: null } } });
const emptyCreds = () => ({ version: 1, profiles: {} });

function normalizeCli(c) {
  const base = emptyCli();
  if (!c || typeof c !== 'object') return base;
  const prefs = { ...base.prefs, ...(c.prefs || {}) };
  prefs.updates = { ...base.prefs.updates, ...((c.prefs && c.prefs.updates) || {}) };
  prefs.opencode = { ...base.prefs.opencode, ...((c.prefs && c.prefs.opencode) || {}) };
  return { ...c, version: 1, current: c.current || null, profiles: c.profiles && typeof c.profiles === 'object' ? c.profiles : {}, prefs };
}

// code.env lines: TEKNIK_API_KEY=... and TEKNIK_CORE=... (what computer/code.sh writes). Tolerates quotes, export.
function parseEnvFile(text) {
  const out = {};
  for (const raw of String(text || '').split(/\r?\n/)) {
    const m = raw.trim().match(/^(?:export\s+)?([A-Z_][A-Z0-9_]*)\s*=\s*(.*)$/);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out[m[1]] = v;
  }
  return out;
}

const cleanUrl = (u) => String(u || '').trim().replace(/\/+$/, '');

function checkUrl(u, what = 'Core address') {
  const s = cleanUrl(u);
  let url;
  try { url = new URL(s); } catch { throw usage(`${what} "${u}" is not a web address. Use the full address, for example https://core.example.net`); }
  if (!/^https?:$/.test(url.protocol)) throw usage(`${what} must start with http:// or https://`);
  return s;
}

function checkName(name) {
  if (!PROFILE_NAME.test(String(name || ''))) throw usage(`Profile names use a-z, 0-9, _ and -, start with a letter or digit, and are at most 32 characters: "${name}"`);
  return name;
}

class Config {
  constructor(env = process.env) {
    this.env = env;
    this.paths = files(env);
    this.warnings = [];
    this.imported = false;
    this.loaded = false;
  }

  load() {
    if (this.loaded) return this;
    const p = this.paths;
    const cli = readJson(p.cli);
    this.cli = normalizeCli(cli);
    this.creds = readJson(p.credentials) || emptyCreds();
    if (!this.creds.profiles || typeof this.creds.profiles !== 'object') this.creds.profiles = {};
    this.fixCredentialMode();
    this.loaded = true;
    if (!cli) this.importOld();
    return this;
  }

  // On POSIX, a credentials file readable by group or others is set back to 600, with a warning.
  fixCredentialMode() {
    if (process.platform === 'win32') return;
    let st; try { st = fs.statSync(this.paths.credentials); } catch { return; }
    if (st.mode & 0o077) {
      try { fs.chmodSync(this.paths.credentials, 0o600); } catch { /* not ours */ }
      this.warnings.push(`${this.paths.credentials} could be read by other users; it is now private (mode 600).`);
    }
  }

  // First run with no cli.json but an old code.env from computer/code.sh: import it as profile "default".
  importOld() {
    const p = this.paths;
    let envText; try { envText = fs.readFileSync(p.codeEnv, 'utf8'); } catch { return; }
    const env = parseEnvFile(envText);
    let key = env.TEKNIK_API_KEY || '';
    try { const k = fs.readFileSync(p.codeKey, 'utf8').trim(); if (k && k !== key) key = k; } catch { /* no code.key */ }
    const core = cleanUrl(env.TEKNIK_CORE);
    if (!core || !key) return;
    this.cli.profiles.default = { kind: 'core', core, user: null, key_id: null, scopes: null, added_at: new Date().toISOString(), imported_from: 'code.env' };
    this.cli.current = 'default';
    this.creds.profiles.default = { api_key: key };
    this.imported = true;
    this.save({ compat: false }); // code.env and code.key are already right; never rewrite or delete them here
    this.warnings.push('Imported your earlier Teknik Code setup (code.env) as profile "default".');
  }

  save({ compat = true } = {}) {
    writeAtomic(this.paths.cli, JSON.stringify(this.cli, null, 2) + '\n', 0o644);
    writeAtomic(this.paths.credentials, JSON.stringify(this.creds, null, 2) + '\n', 0o600);
    if (compat) this.writeCompat();
  }

  // Keep old readers working: a Core profile rewrites code.env + code.key; an own-AI profile writes provider.key.
  writeCompat() {
    const name = this.cli.current;
    const prof = name && this.cli.profiles[name];
    if (!prof) return;
    const sec = this.creds.profiles[name] || {};
    if (prof.kind === 'core' && sec.api_key) {
      writeAtomic(this.paths.codeEnv, `TEKNIK_API_KEY=${sec.api_key}\nTEKNIK_CORE=${prof.core}\n`, 0o600);
      writeAtomic(this.paths.codeKey, `${sec.api_key}\n`, 0o600);
    } else if (prof.kind === 'local' && sec.provider_key) {
      writeAtomic(this.paths.providerKey, `${sec.provider_key}\n`, 0o600);
    }
  }

  profileNames() { return Object.keys(this.load().cli.profiles).sort(); }

  // The profile this run uses. Order: TEKNIK_CORE + TEKNIK_API_KEY (a one-off Core), --profile, TEKNIK_PROFILE, current.
  // Returns null when nothing is set up. Throws for a named profile that does not exist.
  active(flagProfile) {
    this.load();
    const env = this.env;
    if (env.TEKNIK_CORE || env.TEKNIK_API_KEY) {
      if (!(env.TEKNIK_CORE && env.TEKNIK_API_KEY)) throw usage('TEKNIK_CORE and TEKNIK_API_KEY work together: set both, or neither.');
      return { name: null, kind: 'core', core: checkUrl(env.TEKNIK_CORE, 'TEKNIK_CORE'), api_key: env.TEKNIK_API_KEY, scopes: null, oneOff: true };
    }
    const name = flagProfile || env.TEKNIK_PROFILE || this.cli.current;
    if (!name) return null;
    const prof = this.cli.profiles[name];
    if (!prof) {
      if (name === this.cli.current) return null;
      throw new CliError(`There is no profile "${name}". Profiles: ${this.profileNames().join(', ') || 'none yet'}.`, { type: 'no_profile', exit: EXIT.setup });
    }
    return { name, ...prof, ...(this.creds.profiles[name] || {}) };
  }

  // Like active(), but a missing setup or key is exit 3.
  require(flagProfile) {
    const p = this.active(flagProfile);
    if (!p) throw notSetUp();
    if (p.kind === 'core' && !p.api_key) throw notSetUp(`Profile "${p.name}" is not signed in. Run \`teknik login${p.name ? ` --profile ${p.name}` : ''}\`.`);
    return p;
  }

  setProfile(name, profile, secrets, { current = true } = {}) {
    this.load();
    checkName(name);
    if (!KINDS.includes(profile.kind)) throw usage(`profile kind must be core or local, not ${profile.kind}`);
    const prev = this.cli.profiles[name] || {};
    this.cli.profiles[name] = { ...profile, added_at: prev.added_at || new Date().toISOString() };
    if (secrets) this.creds.profiles[name] = { ...secrets };
    if (current || !this.cli.current) this.cli.current = name;
    this.save();
    return this.cli.profiles[name];
  }

  use(name) {
    this.load();
    if (!this.cli.profiles[name]) throw new CliError(`There is no profile "${name}". Profiles: ${this.profileNames().join(', ') || 'none yet'}.`, { type: 'no_profile', exit: EXIT.usage });
    this.cli.current = name;
    this.save();
  }

  // Forget a profile's secret (logout). keepProfile leaves the address so `teknik login` can sign in again.
  clearSecret(name) {
    this.load();
    delete this.creds.profiles[name];
    this.save({ compat: false });
  }

  removeProfile(name) {
    this.load();
    delete this.cli.profiles[name];
    delete this.creds.profiles[name];
    if (this.cli.current === name) this.cli.current = this.profileNames()[0] || null;
    this.save();
  }

  setPref(pathKeys, value) {
    this.load();
    let o = this.cli.prefs;
    for (const k of pathKeys.slice(0, -1)) { if (!o[k] || typeof o[k] !== 'object') o[k] = {}; o = o[k]; }
    o[pathKeys[pathKeys.length - 1]] = value;
    this.save({ compat: false });
  }
}

module.exports = { Config, dirs, files, writeAtomic, readJson, parseEnvFile, cleanUrl, checkUrl, checkName, PROFILE_NAME };
