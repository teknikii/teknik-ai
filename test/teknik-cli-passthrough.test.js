'use strict';
// `teknik core ...` and `teknik server ...` (packages/cli/commands/{core,server}.js): they find teknik-core / the Core
// admin tool (bin/teknik.js) on the PATH, in the data folder, in a checkout or behind docker compose, pass the
// arguments, stdin/stdout/stderr and the exit code through unchanged, and say how to install them when missing.
// Every program run here is a fake on a temporary PATH; nothing touches a real Core or Docker.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'packages', 'cli');
const BIN = path.join(CLI, 'bin', 'teknik.js');
const NODE_DIR = path.dirname(process.execPath);

const tmp = (p = 'teknik-pt-') => fs.mkdtempSync(path.join(os.tmpdir(), p));

// A fake program: prints {who, args, cwd, passthrough, home, stdin} as JSON on stdout, a line on stderr, then exits
// with FAKE_EXIT (or kills itself with FAKE_SIGNAL).
const FAKE = (who) => `#!/usr/bin/env node
let input = '';
const done = () => {
  process.stdout.write(JSON.stringify({ who: ${JSON.stringify(who)}, args: process.argv.slice(2), cwd: process.cwd(),
    passthrough: process.env.TEKNIK_PASSTHROUGH || null, home: process.env.TEKNIK_HOME || null, stdin: input }) + '\\n');
  process.stderr.write('fake ${who} stderr\\n');
  if (process.env.FAKE_SIGNAL) process.kill(process.pid, process.env.FAKE_SIGNAL);
  else process.exit(Number(process.env.FAKE_EXIT || 0));
};
if (process.env.FAKE_STDIN) { process.stdin.on('data', (c) => { input += c; }); process.stdin.on('end', done); } else done();
`;
function fake(dir, name, who = name) {
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, name);
  fs.writeFileSync(f, FAKE(who), { mode: 0o755 });
  return f;
}

// An env without the developer's TEKNIK_* settings, the given PATH dirs first, then Node.
function envFor(d, pathDirs = [], extra = {}) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^TEKNIK_/.test(k) && !/^FAKE_/.test(k) && k !== 'PATH') env[k] = v;
  return { ...env, PATH: [...pathDirs, NODE_DIR].join(path.delimiter), TEKNIK_CONFIG_DIR: path.join(d, 'config'), TEKNIK_HOME: path.join(d, 'home'), NO_COLOR: '1', ...extra };
}

function runCli(argv, { env, cwd, input, bin = BIN } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [bin, ...argv], { env, cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    child.on('close', (code) => {
      let json = null; try { json = JSON.parse(stdout.trim().split('\n').pop()); } catch { /* not json */ }
      resolve({ code, stdout, stderr, json });
    });
    if (input !== undefined) child.stdin.end(input); else child.stdin.end();
  });
}

// A copy of packages/cli outside any checkout (like an installed one), so "not found" can be tested.
let lonely = null;
function lonelyBin() {
  if (lonely) return lonely;
  const d = tmp('teknik-pt-install-');
  fs.cpSync(CLI, path.join(d, 'cli'), { recursive: true });
  lonely = path.join(d, 'cli', 'bin', 'teknik.js');
  return lonely;
}

// ---------- teknik core ----------

test('core: teknik-core on the PATH gets the arguments, stdio and exit code unchanged', async () => {
  const d = tmp(); const bin = path.join(d, 'bin'); fake(bin, 'teknik-core');
  const env = envFor(d, [bin], { FAKE_EXIT: '7', FAKE_STDIN: '1' });
  const argv = ['models', '--json', '--help', 'two words', '--', '-x', '--profile', 'p', ''];
  const r = await runCli(['core', ...argv], { env, cwd: d, input: 'piped in\n' });
  assert.equal(r.code, 7);
  assert.equal(r.json.who, 'teknik-core');
  assert.deepEqual(r.json.args, argv);
  assert.equal(r.json.stdin, 'piped in\n');
  assert.equal(r.json.passthrough, 'core');
  assert.match(r.stderr, /fake teknik-core stderr/);
  assert.doesNotMatch(r.stderr, /^teknik:/m, 'a non-zero exit from the program is not reported as our error');
  assert.equal(r.stdout.trim().split('\n').length, 1, '--json for the program adds nothing of ours on stdout');

  const ok = await runCli(['core', 'status'], { env: envFor(d, [bin]), cwd: d });
  assert.equal(ok.code, 0); assert.deepEqual(ok.json.args, ['status']);
  const none = await runCli(['core'], { env: envFor(d, [bin]), cwd: d });
  assert.equal(none.code, 0); assert.deepEqual(none.json.args, [], 'plain `teknik core` runs teknik-core with nothing');
});

test('core: a program killed by a signal gives 128 + signal', async () => {
  const d = tmp(); const bin = path.join(d, 'bin'); fake(bin, 'teknik-core');
  const r = await runCli(['core', 'status'], { env: envFor(d, [bin], { FAKE_SIGNAL: 'SIGTERM' }), cwd: d });
  assert.equal(r.code, 128 + os.constants.signals.SIGTERM);
});

test('core: the old names teknik-engine and teknik-node work, teknik-core wins', async () => {
  const d = tmp(); const a = path.join(d, 'a'); const b = path.join(d, 'b');
  fake(a, 'teknik-engine'); fake(b, 'teknik-node');
  let r = await runCli(['core', 'status'], { env: envFor(d, [b, a]), cwd: d });
  assert.equal(r.json.who, 'teknik-engine');
  fake(b, 'teknik-core');
  r = await runCli(['core', 'status'], { env: envFor(d, [a, b]), cwd: d });
  assert.equal(r.json.who, 'teknik-core');
});

test('core: an install in the data folder runs with its own Node; then a checkout; TEKNIK_CORE_BIN overrides', async () => {
  const d = tmp(); const home = path.join(d, 'home');
  // No teknik-core on the PATH, an installed copy in $TEKNIK_HOME/teknik-engine.
  fake(path.join(home, 'teknik-engine'), 'teknik-engine.js', 'installed');
  let r = await runCli(['core', 'doctor', '--fix'], { env: envFor(d), cwd: d });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json.who, 'installed');
  assert.deepEqual(r.json.args, ['doctor', '--fix']);
  assert.equal(r.json.home, home);
  // A checkout above the current folder (the copy of teknik is outside any checkout).
  fs.rmSync(path.join(home, 'teknik-engine'), { recursive: true });
  const repo = path.join(d, 'repo'); fake(path.join(repo, 'node'), 'teknik-engine.js', 'checkout'); fake(path.join(repo, 'node', 'engine'), 'cli.js');
  fs.mkdirSync(path.join(repo, 'sub', 'deeper'), { recursive: true });
  r = await runCli(['core', 'version'], { env: envFor(d), cwd: path.join(repo, 'sub', 'deeper'), bin: lonelyBin() });
  assert.equal(r.json.who, 'checkout');
  // TEKNIK_CORE_BIN: a program, or a .js file.
  const own = fake(path.join(d, 'own'), 'my-core');
  const bin = path.join(d, 'bin'); fake(bin, 'teknik-core');
  r = await runCli(['core', 'ops'], { env: envFor(d, [bin], { TEKNIK_CORE_BIN: own }), cwd: d });
  assert.equal(r.json.who, 'my-core');
  r = await runCli(['core', 'ops'], { env: envFor(d, [bin], { TEKNIK_CORE_BIN: path.join(repo, 'node', 'teknik-engine.js') }), cwd: d });
  assert.equal(r.json.who, 'checkout');
});

test('core: from the repo, the checkout teknik runs from is found (the real teknik-core answers `version`)', async () => {
  const d = tmp();
  const r = await runCli(['core', 'version'], { env: envFor(d), cwd: d });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout.trim(), require('../node/package.json').version);
});

test('core: a teknik-core that calls back into `teknik core` is not looked up again (no loop)', async () => {
  const d = tmp(); const bin = path.join(d, 'bin'); fake(bin, 'teknik-core');
  fake(path.join(d, 'home', 'teknik-engine'), 'teknik-engine.js', 'installed');
  const r = await runCli(['core', 'status'], { env: envFor(d, [bin], { TEKNIK_PASSTHROUGH: 'core' }), cwd: d });
  assert.equal(r.json.who, 'installed');
});

test('core: missing says how to install it, with the Core in use filled in; --json gives the error object', async () => {
  const d = tmp();
  let r = await runCli(['core', 'status'], { env: envFor(d), cwd: d, bin: lonelyBin() });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /Teknik Core is not installed on this computer/);
  assert.match(r.stderr, /<your Teknik Core address>\/install\/core\.sh/);
  assert.match(r.stderr, /Settings > Install/);
  r = await runCli(['core', 'status', '--json'], { env: envFor(d, [], { TEKNIK_CORE: 'https://core.example.net/', TEKNIK_API_KEY: 'tk_x' }), cwd: d, bin: lonelyBin() });
  assert.equal(r.code, 1);
  assert.equal(r.json.error.type, 'core_not_installed');
  assert.match(r.json.error.message, /curl -fsSL https:\/\/core\.example\.net\/install\/core\.sh \| bash/);
  r = await runCli(['core', 'status'], { env: envFor(d, [], { TEKNIK_CORE_BIN: path.join(d, 'nothing') }), cwd: d });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /TEKNIK_CORE_BIN is set to/);
});

test('core: --help lists every teknik-core command; help after a command goes to teknik-core', async () => {
  const d = tmp(); const bin = path.join(d, 'bin'); fake(bin, 'teknik-core');
  const r = await runCli(['core', '--help'], { env: envFor(d, [bin]), cwd: d });
  assert.equal(r.code, 0);
  assert.doesNotMatch(r.stdout, /"who"/, 'our help, not the program');
  const real = [...require('../node/engine/cli').commands.keys(), 'run', 'version', 'help'];
  for (const n of real) assert.match(r.stdout, new RegExp(`teknik core ${n}\\b`), `help lists ${n}`);
  const listed = require('../packages/cli/commands/core').SUBCOMMANDS.map(([n]) => n).filter((n) => !n.startsWith('('));
  assert.deepEqual(listed.filter((n) => !real.includes(n)), [], 'help lists nothing teknik-core lacks');
  const viaHelp = await runCli(['help', 'core'], { env: envFor(d, [bin]), cwd: d });
  assert.equal(viaHelp.stdout, r.stdout);
  const sub = await runCli(['core', 'models', '--help'], { env: envFor(d, [bin]), cwd: d });
  assert.deepEqual(sub.json.args, ['models', '--help']);
  const own = await runCli(['core', 'help'], { env: envFor(d, [bin]), cwd: d });
  assert.deepEqual(own.json.args, ['help']);
});

// ---------- teknik server ----------

// A fake Core folder: bin/teknik.js (the fake admin tool) and core/db.js.
function coreFolder(dir) {
  fake(path.join(dir, 'bin'), 'teknik.js', 'admin');
  fs.mkdirSync(path.join(dir, 'core'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'core', 'db.js'), '');
  return dir;
}
// A fake docker: `compose ... ps ...` prints FAKE_PS (the running core container id, or nothing); anything else
// reports itself like the other fakes.
function fakeDocker(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, 'docker');
  fs.writeFileSync(f, `#!/usr/bin/env node
const a = process.argv.slice(2);
if (a.includes('ps')) { if (process.env.FAKE_PS_DENIED) { console.error('permission denied while trying to connect to the Docker daemon socket'); process.exit(1); } process.stdout.write(process.env.FAKE_PS || ''); process.exit(0); }
${FAKE('docker').split('\n').slice(1).join('\n')}`, { mode: 0o755 });
  return f;
}

test('server: a Core checkout here or above runs node bin/teknik.js there with everything passed through', async () => {
  const d = tmp(); const repo = coreFolder(path.join(d, 'repo'));
  fs.mkdirSync(path.join(repo, 'core', 'api'), { recursive: true });
  const argv = ['key', 'create', 'laptop', '--scopes', 'chat,conversations', '--json', '--help'];
  const r = await runCli(['server', ...argv], { env: envFor(d, [], { FAKE_EXIT: '3', FAKE_STDIN: '1' }), cwd: path.join(repo, 'core', 'api'), input: 'a password\n', bin: lonelyBin() });
  assert.equal(r.code, 3);
  assert.equal(r.json.who, 'admin');
  assert.deepEqual(r.json.args, argv);
  assert.equal(r.json.cwd, fs.realpathSync(repo));
  assert.equal(r.json.stdin, 'a password\n');
  assert.equal(r.json.passthrough, 'server');
});

test('server: TEKNIK_SERVER_DIR picks the folder; a wrong one says so', async () => {
  const d = tmp(); const repo = coreFolder(path.join(d, 'elsewhere'));
  let r = await runCli(['server', 'scopes'], { env: envFor(d, [], { TEKNIK_SERVER_DIR: repo }), cwd: d, bin: lonelyBin() });
  assert.equal(r.code, 0, r.stderr); assert.equal(r.json.cwd, fs.realpathSync(repo));
  r = await runCli(['server', 'scopes', '--json'], { env: envFor(d, [], { TEKNIK_SERVER_DIR: d }), cwd: d });
  assert.equal(r.code, 1);
  assert.equal(r.json.error.type, 'server_not_found');
  assert.match(r.json.error.message, /TEKNIK_SERVER_DIR is .*no Teknik Core there/);
});

test('server: with a compose file and a running core service it uses docker compose exec', async () => {
  const d = tmp(); const repo = coreFolder(path.join(d, 'opt'));
  fs.writeFileSync(path.join(repo, 'docker-compose.yml'), 'services: {}\n');
  const bin = path.join(d, 'bin'); fakeDocker(bin);
  let r = await runCli(['server', 'engine-token', 'create', 'my pc'], { env: envFor(d, [bin], { FAKE_PS: 'abc123\n', FAKE_EXIT: '4' }), cwd: repo, bin: lonelyBin() });
  assert.equal(r.code, 4);
  assert.equal(r.json.who, 'docker');
  assert.deepEqual(r.json.args, ['compose', '-f', path.join(fs.realpathSync(repo), 'docker-compose.yml'), 'exec', '-T', 'core', 'node', 'bin/teknik.js', 'engine-token', 'create', 'my pc']);
  // Not running: Node in the folder.
  r = await runCli(['server', 'key', 'list'], { env: envFor(d, [bin], { FAKE_PS: '' }), cwd: repo, bin: lonelyBin() });
  assert.equal(r.json.who, 'admin');
  assert.equal(r.stderr.includes('Docker'), false);
  // Docker refuses this user: say so, then Node.
  r = await runCli(['server', 'key', 'list'], { env: envFor(d, [bin], { FAKE_PS_DENIED: '1' }), cwd: repo, bin: lonelyBin() });
  assert.equal(r.json.who, 'admin');
  assert.match(r.stderr, /could not ask Docker.*permission denied/s);
  assert.match(r.stderr, /sudo/);
  // TEKNIK_SERVER_MODE forces either.
  r = await runCli(['server', 'migrate'], { env: envFor(d, [bin], { FAKE_PS: '', TEKNIK_SERVER_MODE: 'docker' }), cwd: repo, bin: lonelyBin() });
  assert.equal(r.json.who, 'docker');
  r = await runCli(['server', 'migrate'], { env: envFor(d, [bin], { FAKE_PS: 'abc', TEKNIK_SERVER_MODE: 'node' }), cwd: repo, bin: lonelyBin() });
  assert.equal(r.json.who, 'admin');
  r = await runCli(['server', 'migrate'], { env: envFor(d, [bin], { TEKNIK_SERVER_MODE: 'podman' }), cwd: repo, bin: lonelyBin() });
  assert.equal(r.code, 2);
});

test('server: missing says where it runs and how to set one up', async (t) => {
  if (fs.existsSync('/opt/teknik')) { t.skip('/opt/teknik exists on this computer'); return; }
  const d = tmp();
  const r = await runCli(['server', 'key', 'list'], { env: envFor(d), cwd: d, bin: lonelyBin() });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /No Teknik Core server was found here/);
  assert.match(r.stderr, /TEKNIK_SERVER_DIR/);
  assert.match(r.stderr, /self-host\.sh/);
  assert.match(r.stderr, /teknik core/);
});

test('server: --help lists every admin command bin/teknik.js has', async () => {
  const d = tmp();
  const r = await runCli(['server', '--help'], { env: envFor(d), cwd: d });
  assert.equal(r.code, 0);
  const header = fs.readFileSync(path.join(ROOT, 'bin', 'teknik.js'), 'utf8').split('\n')
    .filter((l) => /^\/\/\s+node bin\/teknik\.js /.test(l))
    .map((l) => l.replace(/^\/\/\s+node bin\/teknik\.js /, '').split(/\s{2,}|\s\(/)[0].split(' ').filter((w) => /^[a-z0-9-]+$/.test(w)).join(' '));
  assert.ok(header.length >= 10);
  for (const c of header) assert.match(r.stdout, new RegExp(`teknik server ${c.replace(/-/g, '\\-')}\\b`), `help lists ${c}`);
  assert.doesNotMatch(r.stdout, /Every command also takes/);
});

// ---------- shared ----------

test('completion offers the subcommands', async () => {
  const d = tmp();
  let r = await runCli(['__complete', '--', 'core', 'mo'], { env: envFor(d), cwd: d });
  assert.equal(r.stdout.trim(), 'models');
  r = await runCli(['__complete', '--', 'server', 'key', ''], { env: envFor(d), cwd: d });
  assert.deepEqual(r.stdout.trim().split('\n'), ['create', 'list', 'revoke']);
});

test('both are listed with their feature ids', async () => {
  const d = tmp();
  const r = await runCli(['--features', '--json'], { env: envFor(d), cwd: d });
  const m = new Map(r.json.commands.map((c) => [c.name, c.features]));
  assert.ok(m.get('teknik core').includes('computer.models'));
  assert.deepEqual(m.get('teknik server'), ['admin.server']);
});
