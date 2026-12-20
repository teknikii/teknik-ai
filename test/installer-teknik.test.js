'use strict';
// The one installer (install/teknik.sh, install/teknik.ps1): it asks what to set up and never picks for you, every
// choice is a flag, the old /install/* addresses are its steps, the `teknik` command comes from the Core's
// /install/cli-manifest.json (or a checkout), and nothing points at our hosted servers. PGlite Core in memory.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
process.env.TEKNIK_DB = 'pglite'; process.env.TEKNIK_PGLITE_DIR = 'memory://'; process.env.NODE_ENV = 'test';
process.env.TEKNIK_ENV_FILE = path.join(os.tmpdir(), `teknik-no-env-${process.pid}`);
process.env.TEKNIK_PUBLIC_URL = '';
process.env.TEKNIK_FILES_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-files-installer-'));
process.env.TEKNIK_SECRET_KEY = crypto.randomBytes(32).toString('base64');

const ROOT = path.join(__dirname, '..');
const SH = path.join(ROOT, 'install', 'teknik.sh');
const PS1 = path.join(ROOT, 'install', 'teknik.ps1');
const db = require('../core/db');
const system = require('../core/api/system');
const { createServer } = require('../core/server');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-installer-'));
let core; let base;
test.before(async () => {
  await db.migrate();
  core = createServer();
  await new Promise((r) => core.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${core.address().port}`;
});
test.after(async () => {
  core.closeAllConnections?.(); core.close();
  await db.pool.end();
  fs.rmSync(process.env.TEKNIK_FILES_DIR, { recursive: true, force: true });
  fs.rmSync(TMP, { recursive: true, force: true });
});

// Runs a teknik.sh with no terminal and a fresh HOME. Async (spawnSync would block the in-process Core).
function run(script, args, { home, env = {} } = {}) {
  const h = home || fs.mkdtempSync(path.join(TMP, 'home-'));
  const { spawn } = require('child_process');
  return new Promise((resolve) => {
    const p = spawn('bash', [script, ...args], {
      env: { PATH: process.env.PATH, HOME: h, TEKNIK_NO_TTY: '1', TEKNIK_NODE: process.execPath, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = ''; let err = '';
    p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { err += d; });
    p.on('close', (code) => resolve({ code, out, err, home: h }));
  });
}
const plan = (r) => r.out.split('\n').filter((l) => l.startsWith('plan: '));
async function served(p = '/install/teknik.sh') {
  const r = await fetch(base + p); assert.equal(r.status, 200, p);
  const text = await r.text();
  const file = path.join(fs.mkdtempSync(path.join(TMP, 'dl-')), path.basename(p)); // outside any checkout
  fs.writeFileSync(file, text);
  return { text, file };
}

test('flags: nothing is picked for you, and every gap is a usage error (exit 2) naming the flag', async () => {
  let r = await run(SH, []);
  assert.equal(r.code, 2); assert.match(r.err, /Say what to set up: --cli .*--code .*--core-here .*--server/);
  r = await run(SH, ['--bogus']); assert.equal(r.code, 2); assert.match(r.err, /unknown option: --bogus/);
  r = await run(SH, ['--cli', '--core']); assert.equal(r.code, 2); assert.match(r.err, /--core needs a value/);
  r = await run(SH, ['--core-here', '--core', 'http://c.example:1', '--token', 'tn_1', '--dry-run']);
  assert.equal(r.code, 2, 'Teknik Core on this computer never installs default models silently');
  assert.match(r.err, /Choose the models.*--skip-models/);
  r = await run(SH, ['--core-here', '--core', 'http://c.example:1', '--token', 'tn_1', '--yes', '--dry-run']);
  assert.equal(r.code, 2, '--yes does not mean "install the defaults"');
  r = await run(SH, ['--core-here', '--core', 'http://c.example:1', '--skip-models', '--dry-run']);
  assert.equal(r.code, 2); assert.match(r.err, /join token: --token/);
  r = await run(SH, ['--code', '--core', 'http://c.example:1', '--dry-run']);
  assert.equal(r.code, 2); assert.match(r.err, /--key tk_/);
  r = await run(SH, ['--code', '--core', 'ftp://c.example', '--key', 'tk_1', '--dry-run']);
  assert.equal(r.code, 2); assert.match(r.err, /web address/);
});

test('flags: each choice runs its step with its own flags, secrets never printed', async () => {
  const r = await run(SH, ['--server', '--cli', '--code', '--core-here', '--core', 'http://c.example:9', '--token', 'tn_secret',
    '--main', 'qwen3-8b', '--voice', '--name', 'Desk', '--no-tools', '--key', 'tk_secret', '--domain', 'ai.example.com',
    '--password', 'pw_secret', '--no-domain', '--dir', '/opt/x', '--feed', 'http://f.example/m.json', '--dry-run']);
  assert.equal(r.code, 0, r.err);
  assert.doesNotMatch(r.out, /tn_secret|tk_secret|pw_secret/);
  const p = plan(r);
  const line = (s) => p.find((l) => l.startsWith(`plan: step ${s} `)) || '';
  assert.match(line('server'), /install\/self-host\.sh --domain ai\.example\.com --password \*\*\* --no-domain --dir \/opt\/x$/);
  assert.match(line('code'), /computer\/code\.sh --key \*\*\*$/);
  assert.match(line('core-here'), /computer\/install\.sh --token \*\*\* --main qwen3-8b --voice --name Desk --no-tools --yes$/);
  assert.ok(p.includes(`plan: cli from feed http://f.example/m.json to ${r.home}/.local/share/teknik/cli, wrapper ${r.home}/.local/bin/teknik`), p.join('\n'));
  // Order: the server first (it can be the Core for the rest), then the command, the coding agent, this computer.
  assert.deepEqual(p.map((l) => l.split(' ')[1] === 'step' ? l.split(' ')[2] : 'cli'), ['server', 'cli', 'code', 'core-here']);
  // Only the steps asked for.
  const one = await run(SH, ['--cli', '--dry-run']);
  assert.equal(one.code, 0, one.err); assert.deepEqual(plan(one).map((l) => l.split(' ')[1]), ['cli']);
  assert.match(plan(one)[0], /cli from checkout /, 'from a checkout the command comes from the checkout');
});

test('a server set up here is the Core for the other choices', async () => {
  let r = await run(SH, ['--server', '--cli', '--domain', 'ai.example.com', '--password', 'x', '--yes', '--dry-run', '--feed', 'http://f.example/m.json']);
  assert.match(r.out, /Teknik Core: https:\/\/ai\.example\.com/);
  r = await run(SH, ['--server', '--code', '--key', 'tk_1', '--no-domain', '--port', '3999', '--dry-run']);
  assert.match(r.out, /Teknik Core: http:\/\/127\.0\.0\.1:3999/);
});

test('aliases: the old addresses are the steps, in teknik.sh and in Core alike', async () => {
  const sh = fs.readFileSync(SH, 'utf8');
  const table = (fn) => Object.fromEntries([...sh.match(new RegExp(`${fn}\\(\\) \\{ case "\\$1" in (.*?) esac; \\}`))[1].matchAll(/([\w-]+)\) echo ([\w./-]+);;/g)].map((m) => [m[1], m[2]]));
  const addr = table('step_address'); const local = table('step_local');
  const aliasesFor = (step) => Object.keys(system.INSTALL_ALIASES).filter((a) => system.INSTALL_ALIASES[a] === step);
  for (const [step, def] of Object.entries(system.INSTALL_STEPS)) {
    assert.ok(aliasesFor(step).includes(addr[step]), `teknik.sh runs ${step} from /install/${addr[step]}, a Core alias of it`);
    assert.equal(local[step], def.file.join('/'), `teknik.sh and Core agree on the ${step} script`);
  }
  assert.deepEqual(Object.entries(system.INSTALL_ALIASES).sort(), [['code.sh', 'code'], ['core.sh', 'core-here'], ['engine.sh', 'core-here'], ['node.sh', 'core-here'], ['self-host.sh', 'server']]);
  // Each alias serves its step's script unchanged, with this Core's address filled in where the script has one.
  for (const [alias, step] of Object.entries(system.INSTALL_ALIASES)) {
    const { text } = await served(`/install/${alias}`);
    const want = fs.readFileSync(path.join(ROOT, ...system.INSTALL_STEPS[step].file), 'utf8').replace(/__TEKNIK_CORE_URL__/g, base);
    assert.equal(text, want, alias);
  }
  // The Core's teknik.sh runs every step from that Core's own addresses.
  const { text, file } = await served();
  assert.ok(text.includes(`CORE_URL="${base}"`)); assert.doesNotMatch(text, /__TEKNIK_CORE_URL__/);
  const r = await run(file, ['--cli', '--code', '--core-here', '--key', 'tk_1', '--token', 'tn_1', '--skip-models', '--dry-run']);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(plan(r), [
    `plan: cli from feed ${base}/install/cli-manifest.json to ${r.home}/.local/share/teknik/cli, wrapper ${r.home}/.local/bin/teknik`,
    `plan: step code ${base}/install/code.sh --key ***`,
    `plan: step core-here ${base}/install/core.sh --token *** --skip-models --yes`,
  ]);
  const ps = await served('/install/teknik.ps1');
  assert.ok(ps.text.includes(`$Served = '${base}'`));
});

test('computer/install.sh is a step: --core names the Core when it was not served by one', async () => {
  const src = fs.readFileSync(path.join(ROOT, 'computer', 'install.sh'), 'utf8');
  assert.match(src, /--core\) CORE_URL=/);
  const r = await run(path.join(ROOT, 'computer', 'install.sh'), ['--token', 'tn_1', '--skip-models']);
  assert.equal(r.code, 1); assert.match(r.out, /Which Teknik Core should this computer join\? Pass --core/);
  assert.ok(!fs.existsSync(path.join(r.home, '.local')), 'it stopped before touching anything');
});

test('no hosted defaults: no built-in Core, and only download hosts for Node and the source code', async () => {
  for (const f of [SH, PS1]) {
    const src = fs.readFileSync(f, 'utf8');
    assert.doesNotMatch(src, /\b(?:ai|chat|cloud)\.teknik\.sh\b/, f);
    assert.ok(!src.includes('—'), `${f} has an em dash`);
    const hosts = new Set([...src.matchAll(/https?:\/\/([A-Za-z0-9.-]+)/g)].map((m) => m[1]));
    for (const h of hosts) assert.ok(['nodejs.org', 'github.com', 'raw.githubusercontent.com', 'ai.example.net', 'ai.example.com', 'your-core', '127.0.0.1'].includes(h) || /^\$/.test(h), `${path.basename(f)} names ${h}`);
    assert.match(src, /__TEKNIK_CORE_URL__/);
  }
  // The copy with no Core address (the website's) asks for one instead of choosing.
  const copy = path.join(fs.mkdtempSync(path.join(TMP, 'raw-')), 'teknik.sh'); fs.copyFileSync(SH, copy);
  let r = await run(copy, ['--cli']);
  assert.equal(r.code, 2); assert.match(r.err, /Which Teknik Core\? Pass --core/);
  r = await run(copy, ['--code', '--key', 'tk_1']); assert.equal(r.code, 2);
  r = await run(copy, ['--cli', '--from-source', '--dry-run']);
  assert.equal(r.code, 0, r.err); assert.match(plan(r)[0], /cli from source https:\/\/github\.com\/teknikii\/teknik-ai\.git#main/);
  // A server with no Core around takes self-host.sh from the source code it installs.
  r = await run(copy, ['--server', '--no-domain', '--dry-run']);
  assert.match(plan(r)[0], /^plan: step server https:\/\/raw\.githubusercontent\.com\/teknikii\/teknik-ai\/main\/install\/self-host\.sh --no-domain$/);
  // The site serves the same file with no address in it.
  const site = fs.readFileSync(path.join(ROOT, 'site', 'server.js'), 'utf8');
  assert.match(site, /case '\/install\/teknik\.sh': case '\/install\/teknik\.ps1'/);
});

test('cli manifest: the shape packages/cli/README.md documents, every file served and checked', async () => {
  const m = await (await fetch(`${base}/install/cli-manifest.json`)).json();
  assert.equal(m.version, require('../packages/cli/package.json').version);
  const dests = m.files.map((f) => f.dest).sort();
  for (const d of ['bin/teknik.js', 'router.js', 'package.json', 'commands/update.js', 'vendor/providers/index.js', 'vendor/providers/package.json']) assert.ok(dests.includes(d), d);
  assert.ok(m.files.some((f) => f.name === 'cli-router.js' && f.dest === 'router.js'), 'README example name');
  assert.equal(new Set(m.files.map((f) => f.name)).size, m.files.length, 'names are unique');
  for (const f of m.files) {
    assert.match(f.sha256, /^[0-9a-f]{64}$/); assert.ok(!f.dest.includes('..'));
    const buf = Buffer.from(await (await fetch(`${base}/install/files/${encodeURIComponent(f.name)}`)).arrayBuffer());
    assert.equal(crypto.createHash('sha256').update(buf).digest('hex'), f.sha256, f.name);
  }
  assert.ok(!m.files.some((f) => /\.test\.js$|node_modules/.test(f.dest)));
  // The engine manifest is unchanged: the command's files are not Teknik Core files.
  assert.ok(!system.engineManifest().files.some((f) => f.name.startsWith('cli-')));
  const { readManifest } = require('../packages/cli/commands/update');
  const parsed = await readManifest(`${base}/install/cli-manifest.json`);
  assert.equal(parsed.files.length, m.files.length);
});

test('installs the teknik command from the Core it came from; teknik update knows that feed', async () => {
  const { file } = await served();
  const r = await run(file, ['--cli', '--no-login']);
  assert.equal(r.code, 0, r.out + r.err);
  const cli = path.join(r.home, '.local', 'share', 'teknik', 'cli');
  const m = system.cliManifest();
  for (const f of m.files) assert.ok(fs.existsSync(path.join(cli, f.dest)), f.dest);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(cli, 'source.json'), 'utf8')).url, `${base}/install/cli-manifest.json`);
  const bin = path.join(r.home, '.local', 'bin', 'teknik');
  assert.equal(fs.statSync(bin).mode & 0o111, 0o111);
  const env = { ...process.env, HOME: r.home, TEKNIK_CONFIG_DIR: path.join(r.home, 'cfg') };
  const exec = (args) => new Promise((resolve) => {
    const p = require('child_process').spawn(bin, args, { env }); let out = ''; let err = '';
    p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { err += d; });
    p.on('close', (code) => resolve({ code, out, err }));
  });
  let x = await exec(['--version']); assert.equal(x.code, 0, x.err); assert.match(x.out, /^teknik \d/);
  x = await exec(['update', '--check', '--json']); assert.equal(x.code, 0, x.err);
  const u = JSON.parse(x.out); assert.equal(u.feed, `${base}/install/cli-manifest.json`); assert.equal(u.available, false);
  // The installed copy finds the provider list in vendor/.
  const loaded = spawnSync(process.execPath, ['-e', `require(${JSON.stringify(path.join(cli, 'providers.js'))}).loadProviders().then((p) => console.log(Array.isArray(p.PRESETS) || typeof p === 'object'))`], { encoding: 'utf8' });
  assert.equal(loaded.stdout.trim(), 'true', loaded.stderr);
  // Everything it loads at run time came with it (WP-T3): the feature list, own-AI mode against a provider with no
  // Core (local-core + local-store), sync (cloud-client) and the full-screen home (tui).
  x = await exec(['--features', '--json']); assert.equal(x.code, 0, x.err);
  assert.ok(JSON.parse(x.out).commands.some((c) => c.name === 'teknik ask' && c.features.includes('chat.stream')));
  const mockPort = await new Promise((ok) => { const srv = require('net').createServer().listen(0, '127.0.0.1', () => { const pt = srv.address().port; srv.close(() => ok(pt)); }); });
  const mock = require('child_process').spawn(process.execPath, [path.join(ROOT, 'app', 'dev', 'mock-providers.js'), String(mockPort)], { stdio: 'ignore' });
  try {
    for (let i = 0; i < 50; i++) { try { await fetch(`http://127.0.0.1:${mockPort}/_requests`); break; } catch { await new Promise((ok) => setTimeout(ok, 100)); } }
    x = await exec(['setup', '--own-ai', '--preset', 'ollama', '--base-url', `http://127.0.0.1:${mockPort}/v1`, '--model', 'mock-llama', '--profile', 'mine', '--json']);
    assert.equal(x.code, 0, x.out + x.err);
    x = await exec(['ask', 'hello from an installed copy']);
    assert.equal(x.code, 0, x.out + x.err);
    assert.match(x.out, /You said: hello from an installed copy/);
    x = await exec(['chats', '--json']); assert.equal(x.code, 0, x.err);
    assert.equal(JSON.parse(x.out).data[0].title, 'hello from an installed copy');
  } finally { mock.kill(); }
  x = await exec([]); assert.equal(x.code, 0, x.err); assert.match(x.out, /Usage: teknik <command>/, 'no terminal: help');
  const mods = spawnSync(process.execPath, ['-e', `
    const home = require(${JSON.stringify(path.join(cli, 'home.js'))});
    const tui = home.loadTui();
    if (typeof tui.appFrame !== 'function' || typeof tui.Term.prototype.suspend !== 'function') throw new Error('tui');
    const cmds = require(${JSON.stringify(path.join(cli, 'router.js'))}).loadCommands();
    if (!home.reachable(cmds).length) throw new Error('home');
    require(${JSON.stringify(path.join(cli, 'local', 'sync.js'))}).loadCloudClient().then((c) => console.log(typeof c.sync === 'function' ? 'ok' : 'no sync'));`], { encoding: 'utf8', cwd: r.home });
  assert.equal(mods.stdout.trim(), 'ok', mods.stderr);
  // Running it again replaces the files and keeps working.
  const again = await run(file, ['--cli', '--no-login'], { home: r.home });
  assert.equal(again.code, 0, again.err);
  // A bad checksum installs nothing and keeps the old copy.
  const bad = path.join(fs.mkdtempSync(path.join(TMP, 'feed-')), 'm.json');
  fs.writeFileSync(bad, JSON.stringify({ ...m, files: m.files.map((f) => ({ ...f, sha256: '0'.repeat(64), url: `${base}/install/files/${f.name}` })) }));
  const http = require('http');
  const fsrv = http.createServer((req, res) => { res.end(fs.readFileSync(bad)); });
  await new Promise((ok) => fsrv.listen(0, '127.0.0.1', ok));
  const broken = await run(file, ['--cli', '--feed', `http://127.0.0.1:${fsrv.address().port}/m.json`], { home: r.home });
  fsrv.close();
  assert.equal(broken.code, 1); assert.match(broken.err, /checksum mismatch/);
  assert.ok(fs.existsSync(path.join(cli, 'bin', 'teknik.js')), 'the installed command is untouched');
});

test('the cli manifest ships every package the command loads from vendor/ (traced from packages/cli)', () => {
  const shipped = new Set(system.CLI_VENDOR.map(([rel]) => rel.split('/')[0]));
  const used = new Set();
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) { if (!['node_modules', 'vendor'].includes(e.name)) walk(path.join(dir, e.name)); continue; }
      if (!e.name.endsWith('.js')) continue;
      const src = fs.readFileSync(path.join(dir, e.name), 'utf8');
      for (const m of src.matchAll(/'vendor', '([\w-]+)'|vendor\/([\w-]+)\/|'\.\.', '([\w-]+)', '(?:index\.js|[\w-]+\.json)'/g)) used.add(m[1] || m[2] || m[3]);
    }
  };
  walk(path.join(ROOT, 'packages', 'cli'));
  // local/index.js finds packages through a helper: find('local-core') and find('local-store').
  for (const m of fs.readFileSync(path.join(ROOT, 'packages', 'cli', 'local', 'index.js'), 'utf8').matchAll(/find\('([\w-]+)'\)/g)) used.add(m[1]);
  for (const name of ['providers', 'local-core', 'local-store', 'cloud-client', 'tui']) assert.ok(used.has(name), `expected packages/cli to load ${name}`);
  for (const name of used) assert.ok(shipped.has(name), `packages/cli loads ${name} from vendor/, but CLI_VENDOR does not ship it`);
  // An ES module package ships its package.json ("type": "module") too.
  for (const name of used) {
    const pj = path.join(ROOT, 'packages', name, 'package.json');
    if (fs.existsSync(pj) && JSON.parse(fs.readFileSync(pj, 'utf8')).type === 'module') assert.ok(system.CLI_VENDOR.some(([rel]) => rel === `${name}/package.json`), `${name}/package.json`);
  }
  // teknik.sh and teknik.ps1 copy the same list from a checkout.
  for (const f of [SH, PS1]) { const src = fs.readFileSync(f, 'utf8'); for (const [rel] of system.CLI_VENDOR) assert.ok(src.includes(rel), `${path.basename(f)} copies ${rel}`); }
});

test('a checkout install gives the same files as the Core feed', async () => {
  const r = await run(SH, ['--cli']);
  assert.equal(r.code, 0, r.err);
  const cli = path.join(r.home, '.local', 'share', 'teknik', 'cli');
  const list = (d, rel = '') => fs.readdirSync(path.join(d, rel), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? list(d, path.posix.join(rel, e.name)) : [path.posix.join(rel, e.name)]));
  assert.deepEqual(list(cli).filter((f) => f !== 'source.json').sort(), system.cliManifest().files.map((f) => f.dest).sort());
  assert.equal(JSON.parse(fs.readFileSync(path.join(cli, 'source.json'), 'utf8')).url, null, 'no feed, so teknik update says so instead of guessing');
});

test('teknik.ps1: same choices as switches, Linux-only steps refused, no exit that closes the window', () => {
  const src = fs.readFileSync(PS1, 'utf8');
  for (const p of ['[switch]$Cli', '[switch]$Code', '[string]$Core', '[string]$Feed', '[string]$FromCheckout', '[switch]$Yes', '[switch]$DryRun']) assert.ok(src.includes(p), p);
  assert.doesNotMatch(src.split('\n').filter((l) => !l.trim().startsWith('#')).join('\n'), /\bexit\b/);
  assert.match(src, /Get-FileHash -Algorithm SHA256/);
  assert.match(src, /cli-manifest\.json/);
  assert.match(src, /Say what to set up: -Cli/);
});
