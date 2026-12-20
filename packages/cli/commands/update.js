'use strict';
// teknik update [--check]: updates the command's own files from a release feed the user chose.
// Feed address, first found: --url, TEKNIK_UPDATE_URL, prefs.updates.url in cli.json, the feed the installer recorded
// in $TEKNIK_HOME/cli/source.json {url}. With none, it says so; there is no built-in address.
// The feed is a JSON manifest (the same shape a Core serves for Teknik Core on a computer, /install/engine-manifest.json):
//   {version, changelog?, files:[{name, dest, sha256, size?, url?}]}   or   {cli:{...that...}}
// dest is the path inside the command's folder. A file comes from its url, else from files/<name> next to the
// manifest (so <core>/install/cli-manifest.json -> <core>/install/files/<name>). Every file must match its sha256.
// Files are staged and checked first, then swapped in; on any error the old files are put back.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { dirs, readJson } = require('../config');
const { CliError, usage } = require('../errors');
const { UA } = require('../core');
const pkg = require('../package.json');

const CLI_ROOT = path.join(__dirname, '..');

// Numeric compare of dotted versions (1.10.0 > 1.9.2); a pre-release suffix sorts before the release.
function compareVersions(a, b) {
  const parse = (v) => { const [main, pre] = String(v || '0').replace(/^v/, '').split('-'); return { n: main.split('.').map((x) => parseInt(x, 10) || 0), pre: pre || null }; };
  const x = parse(a); const y = parse(b);
  for (let i = 0; i < Math.max(x.n.length, y.n.length); i++) {
    const d = (x.n[i] || 0) - (y.n[i] || 0);
    if (d) return Math.sign(d);
  }
  if (x.pre && !y.pre) return -1;
  if (!x.pre && y.pre) return 1;
  return x.pre === y.pre ? 0 : (x.pre < y.pre ? -1 : 1);
}

function feedUrl(ctx) {
  const prefs = ctx.config.load().cli.prefs;
  const tries = [
    [ctx.flags.url, '--url'],
    [ctx.env.TEKNIK_UPDATE_URL, 'TEKNIK_UPDATE_URL'],
    [prefs.updates && prefs.updates.url, 'updates.url in cli.json'],
  ];
  for (const file of [path.join(dirs(ctx.env).data, 'cli', 'source.json'), path.join(CLI_ROOT, 'source.json')]) {
    let s = null; try { s = readJson(file); } catch { s = null; }
    if (s && s.url) { tries.push([s.url, file]); break; }
  }
  const hit = tries.find(([u]) => u && String(u).trim());
  if (!hit) return null;
  const u = String(hit[0]).trim();
  try { const p = new URL(u); if (!/^https?:$/.test(p.protocol)) throw new Error('scheme'); } catch { throw usage(`The update feed address from ${hit[1]} is not a web address: ${u}`); }
  return { url: u, from: hit[1] };
}

async function fetchOk(url, what) {
  let r;
  try { r = await fetch(url, { headers: { 'user-agent': UA } }); } catch (e) {
    throw new CliError(`Could not reach ${url} for ${what} (${(e.cause && e.cause.code) || e.message}).`, { type: 'unreachable' });
  }
  if (!r.ok) throw new CliError(`${url} answered ${r.status} for ${what}.`, { type: 'update_failed', status: r.status });
  return r;
}

async function readManifest(url) {
  const r = await fetchOk(url, 'the update feed');
  let m; try { m = JSON.parse(await r.text()); } catch { throw new CliError(`${url} is not an update feed (not JSON).`, { type: 'bad_feed' }); }
  if (m && m.cli && typeof m.cli === 'object') m = m.cli;
  if (!m || typeof m.version !== 'string' || !Array.isArray(m.files) || !m.files.length) throw new CliError(`${url} is not a teknik update feed (needs version and files).`, { type: 'bad_feed' });
  for (const f of m.files) {
    if (!f || typeof f.name !== 'string' || typeof f.dest !== 'string' || !/^[0-9a-f]{64}$/i.test(String(f.sha256 || ''))) throw new CliError(`${url}: every file needs name, dest and sha256.`, { type: 'bad_feed' });
    const norm = path.posix.normalize(f.dest.replace(/\\/g, '/'));
    if (norm.startsWith('../') || norm === '..' || path.posix.isAbsolute(norm) || /^[a-z]:/i.test(norm) || norm === '.') throw new CliError(`${url}: file ${f.name} would be written outside the teknik folder (${f.dest}).`, { type: 'bad_feed' });
    f.dest = norm;
  }
  return m;
}

// Downloads and checks every file into a staging folder, then swaps them in. Returns the list of files written.
async function apply(manifest, feed, root) {
  const stage = fs.mkdtempSync(path.join(root, '.update-'));
  const backup = path.join(root, '.update-backup');
  const done = [];
  try {
    for (const f of manifest.files) {
      const src = new URL(f.url || `files/${encodeURIComponent(f.name)}`, feed).href;
      const buf = Buffer.from(await (await fetchOk(src, f.name)).arrayBuffer());
      const sum = crypto.createHash('sha256').update(buf).digest('hex');
      if (sum !== f.sha256.toLowerCase()) throw new CliError(`${f.name} did not match its checksum; nothing was changed.`, { type: 'checksum_mismatch' });
      const out = path.join(stage, f.dest);
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, buf);
    }
    fs.rmSync(backup, { recursive: true, force: true });
    for (const f of manifest.files) {
      const target = path.join(root, f.dest);
      const old = path.join(backup, f.dest);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      let had = false;
      if (fs.existsSync(target)) { fs.mkdirSync(path.dirname(old), { recursive: true }); fs.renameSync(target, old); had = true; }
      done.push({ target, old, had });
      fs.renameSync(path.join(stage, f.dest), target);
      if (f.dest.startsWith('bin/') && process.platform !== 'win32') fs.chmodSync(target, 0o755);
    }
  } catch (e) {
    for (const d of done.reverse()) {
      try { fs.rmSync(d.target, { force: true }); if (d.had) fs.renameSync(d.old, d.target); } catch { /* best effort */ }
    }
    throw e;
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
  return done.map((d) => path.relative(root, d.target));
}

const update = {
  name: 'update',
  summary: 'Update the teknik command from your release feed',
  usage: 'teknik update [--check] [--url <feed>] [--auto | --no-auto]',
  help: `
The feed is the one teknik was installed from, unless you set another with --url, TEKNIK_UPDATE_URL or
"prefs.updates.url" in ~/.config/teknik/cli.json. --auto / --no-auto turns automatic update checks on or off.
The OpenCode version used by \`teknik code\` is pinned separately (prefs.opencode.version, TEKNIK_OPENCODE_VERSION).`,
  flags: {
    check: { type: 'boolean', desc: 'only check whether a newer version is available' },
    url: { type: 'string', value: 'feed', desc: 'use this update feed for one run' },
    auto: { type: 'boolean', desc: 'turn automatic update checks on (--no-auto: off)' },
    force: { type: 'boolean', desc: 'install the feed\'s version even if it is not newer' },
  },
  features: ['desktop.updates', 'code.updates'],
  async run(ctx) {
    const { flags, config } = ctx;
    if (flags.auto !== undefined) {
      config.setPref(['updates', 'auto'], !!flags.auto);
      if (!flags.check && !flags.url) return { auto: !!flags.auto, current: pkg.version };
    }
    const feed = feedUrl(ctx);
    if (!feed) {
      throw new CliError('No update feed is set: this copy of teknik was not installed from a feed. Pass --url <feed>, set TEKNIK_UPDATE_URL, or set prefs.updates.url in ~/.config/teknik/cli.json.', { type: 'no_feed' });
    }
    const m = await readManifest(feed.url);
    const newer = compareVersions(m.version, pkg.version) > 0;
    const base = { current: pkg.version, latest: m.version, available: newer, feed: feed.url, changelog: m.changelog || null };
    if (flags.check) return base;
    if (!newer && !flags.force) return { ...base, updated: false };
    if (fs.existsSync(path.join(CLI_ROOT, '..', '..', '.git'))) {
      throw new CliError(`This teknik runs from a source checkout (${path.resolve(CLI_ROOT, '..', '..')}). Update it with git instead.`, { type: 'source_checkout' });
    }
    const files = await apply(m, feed.url, CLI_ROOT);
    return { ...base, updated: true, files };
  },
  human(r) {
    if (r.latest === undefined) return `Automatic update checks are ${r.auto ? 'on' : 'off'}.`;
    if (r.updated) return `Updated teknik ${r.current} to ${r.latest}.${r.changelog ? `\n${r.changelog}` : ''}`;
    if (r.available) return `teknik ${r.latest} is available (you have ${r.current}). Run \`teknik update\` to install it.${r.changelog ? `\n${r.changelog}` : ''}`;
    return `teknik ${r.current} is up to date.`;
  },
};

module.exports = update;
module.exports.compareVersions = compareVersions;
module.exports.readManifest = readManifest;
