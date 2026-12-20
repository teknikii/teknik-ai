'use strict';
// The `teknik` command (packages/cli) without a Core: argument parsing, --help/--json/exit codes, the feature list
// against packages/features/registry.json, config files (old code.env import, modes, atomic writes, compatibility
// files), own-AI setup, profiles, colour rules, device-link polling, shell completion and `teknik update`.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { PassThrough, Readable } = require('stream');
const { execFile } = require('child_process');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'packages', 'cli');
const BIN = path.join(CLI, 'bin', 'teknik.js');
const router = require('../packages/cli/router');
const { Config, parseEnvFile } = require('../packages/cli/config');
const render = require('../packages/cli/render');
const { CoreError } = require('../packages/cli/core');
const { readSse } = require('../packages/cli/core');
const login = require('../packages/cli/commands/login');
const completion = require('../packages/cli/commands/completion');
const update = require('../packages/cli/commands/update');
const status = require('../packages/cli/commands/status');
const registry = require('../packages/features/registry.json');
const pkg = require('../packages/cli/package.json');

function tmpDirs() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-cli-unit-'));
  return { config: path.join(d, 'config'), home: path.join(d, 'home'), root: d };
}
function cleanEnv(d, extra = {}) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^TEKNIK_/.test(k) && k !== 'NO_COLOR') env[k] = v;
  return { ...env, TEKNIK_CONFIG_DIR: d.config, TEKNIK_HOME: d.home, NO_COLOR: '1', ...extra };
}
function sink() { const s = { text: '', write(c) { s.text += c; return true; }, isTTY: false }; return s; }
async function run(argv, d, { env = {}, stdin, interactive = false } = {}) {
  const stdout = sink(); const stderr = sink();
  const code = await router.main(argv, { env: cleanEnv(d, env), stdout, stderr, interactive, stdin: stdin || Readable.from([]) });
  let json = null; try { json = JSON.parse(stdout.text); } catch { /* not json */ }
  return { code, out: stdout.text, err: stderr.text, json };
}
function runBin(bin, argv, d, { env = {}, input } = {}) {
  return new Promise((resolve) => {
    const child = execFile(process.execPath, [bin, ...argv], { env: cleanEnv(d, env), timeout: 30000 }, (e, stdout, stderr) => {
      let json = null; try { json = JSON.parse(stdout); } catch { /* not json */ }
      resolve({ code: e ? (typeof e.code === 'number' ? e.code : 1) : 0, out: stdout, err: stderr, json });
    });
    child.stdin.end(input === undefined ? '' : input);
  });
}
const readJ = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const mode = (f) => fs.statSync(f).mode & 0o777;

// ---------- arguments and conventions ----------

test('parseArgs: long, short, =, --no-, values, -- and errors', () => {
  const spec = { ...router.GLOBAL_FLAGS, core: { type: 'string' }, open: { type: 'boolean' }, yes: { type: 'boolean', short: 'y' } };
  assert.deepEqual(router.parseArgs(['a', '--core', 'http://x', '--open', 'b', '-hy', '--', '--json', 'c'], spec),
    { flags: { core: 'http://x', open: true, help: true, yes: true }, args: ['a', 'b'], rest: ['--json', 'c'] });
  assert.deepEqual(router.parseArgs(['--core=http://y', '--no-open', '--open=false'], spec).flags, { core: 'http://y', open: false });
  for (const bad of [['--nope'], ['--core'], ['-z'], ['--open=maybe'], ['--no-core']]) {
    assert.throws(() => router.parseArgs(bad, spec), (e) => e.exit === 2 && e.type === 'usage_error', bad.join(' '));
  }
  assert.deepEqual(router.splitCommand(['--profile', 'work', '--json', 'status', '--x']), { name: 'status', index: 3 });
  assert.deepEqual(router.splitCommand(['--json']), { name: null, index: -1 });
});

test('help, version, unknown commands and the --json error shape', async () => {
  const d = tmpDirs();
  const h = await run([], d);
  assert.equal(h.code, 0);
  for (const c of ['setup', 'login', 'logout', 'use', 'status', 'whoami', 'completion', 'update']) assert.match(h.out, new RegExp(`\\n  ${c}\\s`), c);
  assert.doesNotMatch(h.out, /__complete/, 'hidden commands stay hidden');
  assert.equal((await run(['--version'], d)).out.trim(), `teknik ${pkg.version}`);
  assert.deepEqual((await run(['-V', '--json'], d)).json, { version: pkg.version });
  const ch = await run(['status', '--help'], d);
  assert.equal(ch.code, 0); assert.match(ch.out, /^teknik status/); assert.match(ch.out, /--json/);
  assert.equal((await run(['help', 'login'], d)).out.split('\n')[0], (await run(['login', '-h'], d)).out.split('\n')[0]);
  const unk = await run(['frobnicate', '--json'], d);
  assert.equal(unk.code, 2);
  assert.deepEqual(Object.keys(unk.json.error).sort(), ['code', 'message', 'type']);
  assert.equal(unk.json.error.code, 2);
  assert.equal(unk.out.trim().split('\n').length, 1, '--json prints exactly one JSON value');
  const unkHuman = await run(['frobnicate'], d);
  assert.equal(unkHuman.out, ''); assert.match(unkHuman.err, /^teknik: There is no command "frobnicate"/);
  const notSet = await run(['whoami', '--json'], d);
  assert.equal(notSet.code, 3); assert.equal(notSet.json.error.type, 'not_set_up');
});

test('every command has a summary, usage and only known feature ids; --features --json matches the registry', async () => {
  const cmds = router.loadCommands();
  const ids = new Set(registry.features.map((f) => f.id));
  const out = (await run(['--features', '--json'], tmpDirs())).json;
  assert.equal(out.version, pkg.version);
  const listed = new Map(out.commands.map((c) => [c.name, c.features]));
  for (const c of cmds.values()) {
    if (c.hidden) { assert.ok(!listed.has(`teknik ${c.name}`)); continue; }
    assert.ok(c.summary && c.usage, `${c.name}: summary and usage`);
    assert.ok(Array.isArray(c.features), `${c.name}: features list (may be empty)`);
    for (const f of c.features) assert.ok(ids.has(f), `${c.name}: unknown feature id ${f}`);
    assert.deepEqual(listed.get(`teknik ${c.name}`), c.features);
    for (const flag of Object.keys(c.flags)) assert.ok(!router.GLOBAL_FLAGS[flag], `${c.name}: --${flag} shadows a global option`);
  }
  // Every registry entry whose terminal command is one of these commands is claimed by that command ("gains" entries
  // are not built yet, test/parity-surfaces.test.js NOT_BUILT; the package that builds one flips it to "has").
  for (const f of registry.features) {
    if (f.terminal && f.terminal.status === 'gains') continue;
    const cmd = f.terminal && f.terminal.command && f.terminal.command.split(' ')[1];
    if (cmd && cmds.has(cmd) && !cmds.get(cmd).hidden) assert.ok(cmds.get(cmd).features.includes(f.id), `teknik ${cmd} should list ${f.id}`);
  }
});

test('login knows the same scopes as the Core', () => {
  const { SCOPES } = require('../core/auth');
  assert.deepEqual(login.parseScopes('full'), null);
  assert.deepEqual(login.parseScopes(Object.keys(SCOPES).join(',')), Object.keys(SCOPES));
  assert.throws(() => login.parseScopes('memories'), (e) => e.exit === 2);
  assert.equal(login.nameFromUrl('https://Core.Example.net:8443/x'), 'core-example-net');
});

// ---------- config files ----------

test('config: imports code.env once (code.key wins), never deletes it, and rewrites it for Core profiles', () => {
  const d = tmpDirs();
  fs.mkdirSync(d.config, { recursive: true });
  fs.writeFileSync(path.join(d.config, 'code.env'), 'export TEKNIK_API_KEY="tk_old"\nTEKNIK_CORE=https://core.example.net/\n', { mode: 0o600 });
  fs.writeFileSync(path.join(d.config, 'code.key'), 'tk_new\n', { mode: 0o600 });
  const c = new Config(cleanEnv(d)).load();
  assert.equal(c.imported, true);
  assert.equal(c.cli.current, 'default');
  assert.deepEqual({ kind: c.cli.profiles.default.kind, core: c.cli.profiles.default.core }, { kind: 'core', core: 'https://core.example.net' });
  const a = c.require();
  assert.equal(a.api_key, 'tk_new');
  assert.equal(readJ(path.join(d.config, 'credentials.json')).profiles.default.api_key, 'tk_new');
  assert.equal(mode(path.join(d.config, 'credentials.json')), 0o600);
  assert.equal(mode(path.join(d.config, 'cli.json')), 0o644);
  assert.match(fs.readFileSync(path.join(d.config, 'code.env'), 'utf8'), /tk_old/, 'import leaves code.env alone');
  // a second load does not import again
  const again = new Config(cleanEnv(d)).load();
  assert.equal(again.imported, false);
  // switching to (or saving) a Core profile rewrites both compatibility files
  again.setProfile('work', { kind: 'core', core: 'https://other.example.net', user: 'me', key_id: 3, scopes: null }, { api_key: 'tk_work' });
  assert.equal(fs.readFileSync(path.join(d.config, 'code.env'), 'utf8'), 'TEKNIK_API_KEY=tk_work\nTEKNIK_CORE=https://other.example.net\n');
  assert.equal(fs.readFileSync(path.join(d.config, 'code.key'), 'utf8'), 'tk_work\n');
  // an own-AI profile leaves them and writes provider.key
  again.setProfile('mine', { kind: 'local', provider: { preset: 'openai', base_url: 'https://api.example.com/v1', model: 'm' } }, { provider_key: 'sk-x' });
  assert.match(fs.readFileSync(path.join(d.config, 'code.env'), 'utf8'), /tk_work/);
  assert.equal(fs.readFileSync(path.join(d.config, 'provider.key'), 'utf8'), 'sk-x\n');
  assert.equal(mode(path.join(d.config, 'provider.key')), 0o600);
  assert.doesNotMatch(fs.readFileSync(path.join(d.config, 'cli.json'), 'utf8'), /tk_|sk-/, 'no secrets in cli.json');
  assert.deepEqual(fs.readdirSync(d.config).filter((n) => n.endsWith('.tmp')), [], 'atomic writes leave no temp files');
  assert.deepEqual(parseEnvFile("A=1\n# c\nB='two'\n bad line"), { A: '1', B: 'two' });
});

test('config: a code.env without a Core address or key imports nothing', () => {
  const d = tmpDirs();
  fs.mkdirSync(d.config, { recursive: true });
  fs.writeFileSync(path.join(d.config, 'code.env'), 'TEKNIK_API_KEY=tk_x\n');
  const c = new Config(cleanEnv(d)).load();
  assert.equal(c.imported, false);
  assert.equal(c.active(), null);
  assert.throws(() => c.require(), (e) => e.exit === 3);
});

test('config: credentials readable by others are set back to 600 with a warning; bad JSON is a clear error', async () => {
  const d = tmpDirs();
  const c = new Config(cleanEnv(d)).load();
  c.setProfile('home', { kind: 'core', core: 'https://core.example.net' }, { api_key: 'tk_a' });
  fs.chmodSync(path.join(d.config, 'credentials.json'), 0o644);
  const r = await run(['use', '--json'], d);
  assert.equal(r.code, 0);
  assert.match(r.err, /now private \(mode 600\)/);
  assert.equal(mode(path.join(d.config, 'credentials.json')), 0o600);
  fs.writeFileSync(path.join(d.config, 'cli.json'), '{nope');
  const bad = await run(['status', '--json'], d);
  assert.equal(bad.code, 1);
  assert.match(bad.json.error.message, /cli\.json is not valid JSON/);
});

test('config: TEKNIK_PROFILE, --profile and the one-off TEKNIK_CORE + TEKNIK_API_KEY', () => {
  const d = tmpDirs();
  const c = new Config(cleanEnv(d)).load();
  c.setProfile('home', { kind: 'core', core: 'https://a.example.net' }, { api_key: 'tk_a' });
  c.setProfile('work', { kind: 'core', core: 'https://b.example.net' }, { api_key: 'tk_b' }, { current: false });
  assert.equal(c.active().name, 'home');
  assert.equal(c.active('work').api_key, 'tk_b');
  assert.equal(new Config(cleanEnv(d, { TEKNIK_PROFILE: 'work' })).active().core, 'https://b.example.net');
  assert.throws(() => c.active('nope'), (e) => e.exit === 3 && /no profile "nope"/.test(e.message));
  const one = new Config(cleanEnv(d, { TEKNIK_CORE: 'https://c.example.net/', TEKNIK_API_KEY: 'tk_c' })).active('work');
  assert.deepEqual({ core: one.core, key: one.api_key, oneOff: one.oneOff }, { core: 'https://c.example.net', key: 'tk_c', oneOff: true });
  assert.throws(() => new Config(cleanEnv(d, { TEKNIK_API_KEY: 'tk_c' })).active(), (e) => e.exit === 2);
  assert.throws(() => c.setProfile('Bad Name', { kind: 'core', core: 'x' }), (e) => e.exit === 2);
});

// ---------- setup, use, status (own AI, no network) ----------

test('setup --own-ai with flags: profile, no key in cli.json, provider.key, and status says what needs a Core', async () => {
  const d = tmpDirs();
  const r = await run(['setup', '--own-ai', '--preset', 'ollama', '--model', 'qwen3:8b', '--yes', '--json'], d);
  assert.equal(r.code, 0, r.out + r.err);
  assert.deepEqual(r.json, { profile: 'ollama', kind: 'local', provider: { preset: 'ollama', base_url: 'http://localhost:11434/v1', model: 'qwen3:8b' }, key_set: false });
  const k = await run(['setup', '--preset', 'openai', '--profile', 'mine', '--key-stdin', '--json'], d, { stdin: Readable.from(['sk-test-123\n']) });
  assert.equal(k.code, 0, k.out);
  assert.equal(k.json.provider.base_url, 'https://api.openai.com/v1', 'no terminal: the preset address is used');
  assert.equal(readJ(path.join(d.config, 'credentials.json')).profiles.mine.provider_key, 'sk-test-123');
  assert.equal(fs.readFileSync(path.join(d.config, 'provider.key'), 'utf8'), 'sk-test-123\n');
  assert.doesNotMatch(fs.readFileSync(path.join(d.config, 'cli.json'), 'utf8'), /sk-test/);
  const st = await run(['status', '--json'], d);
  assert.equal(st.code, 0);
  assert.equal(st.json.kind, 'local'); assert.equal(st.json.profile, 'mine'); assert.equal(st.json.key_set, true);
  assert.ok(st.json.needs_core.includes('Crew'));
  assert.match((await run(['status'], d)).out, /Needs a Teknik Core: web search/);
  const missingKey = await run(['setup', '--preset', 'anthropic', '--json'], d);
  assert.equal(missingKey.code, 2); assert.match(missingKey.json.error.message, /--key-stdin/);
  const noChoice = await run(['setup', '--json'], d);
  assert.equal(noChoice.code, 2, 'no terminal and no flags: nothing is picked for you');
  assert.match(noChoice.json.error.message, /--core <address> or --own-ai/);
  assert.equal((await run(['setup', '--own-ai', '--preset', 'nope', '--json'], d)).code, 2);
  assert.equal((await run(['setup', '--core', 'https://x.example.net', '--own-ai', '--json'], d)).code, 2);
  assert.equal((await run(['setup', '--own-ai', '--preset', 'custom', '--base-url', 'ftp://x', '--json'], d)).code, 2);
});

test('setup asks in a terminal: numbered choices, nothing preselected', async () => {
  const d = tmpDirs();
  const input = new PassThrough();
  const p = run(['setup', '--json'], d, { stdin: input, interactive: true });
  // "How should this computer use Teknik?" -> 2 (own AI); "Which AI provider?" -> custom; address; key; model.
  for (const line of ['', '2', 'custom', 'http://127.0.0.1:9/v1', '', 'my-model']) input.write(`${line}\n`);
  const r = await p;
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, /How should this computer use Teknik\?\n  1\. A Teknik Core/);
  assert.match(r.err, /Choose 1-2: Type the number of your choice\./, 'an empty answer picks nothing');
  assert.deepEqual(r.json.provider, { preset: 'custom', base_url: 'http://127.0.0.1:9/v1', model: 'my-model' });
});

test('use lists and switches profiles; switching to a Core profile rewrites code.env', async () => {
  const d = tmpDirs();
  const c = new Config(cleanEnv(d)).load();
  c.setProfile('home', { kind: 'core', core: 'https://a.example.net' }, { api_key: 'tk_a' });
  c.setProfile('mine', { kind: 'local', provider: { preset: 'ollama', base_url: 'http://localhost:11434/v1', model: null } }, {});
  const l = await run(['use', '--json'], d);
  assert.equal(l.json.current, 'mine');
  assert.deepEqual(l.json.data.map((p) => [p.name, p.kind, p.current]), [['home', 'core', false], ['mine', 'local', true]]);
  const s = await run(['use', 'home', '--json'], d);
  assert.equal(s.json.current, 'home');
  assert.match(fs.readFileSync(path.join(d.config, 'code.env'), 'utf8'), /TEKNIK_CORE=https:\/\/a\.example\.net/);
  assert.match((await run(['use'], d)).out, /\*\s+home\s+Teknik Core\s+https:\/\/a\.example\.net/);
  assert.equal((await run(['use', 'nope', '--json'], d)).code, 2);
  const rm = await run(['use', 'mine', '--remove', '--json'], d);
  assert.deepEqual(rm.json.data.map((p) => p.name), ['home']);
});

test('status shows Teknik Core on this computer and its local AI endpoint', async () => {
  const d = tmpDirs();
  fs.mkdirSync(d.config, { recursive: true });
  fs.writeFileSync(path.join(d.config, 'engine.json'), JSON.stringify({ name: 'desk', core: 'https://core.example.net', backend: 'http://127.0.0.1:8081/' }));
  assert.deepEqual(status.thisComputer(cleanEnv(d)), { core_installed: true, name: 'desk', joined: 'https://core.example.net', endpoint: 'http://127.0.0.1:8081/v1' });
  const none = await run(['status'], d);
  assert.equal(none.code, 3);
  assert.match(none.err, /local AI endpoint http:\/\/127\.0\.0\.1:8081\/v1/);
  await run(['setup', '--own-ai', '--preset', 'ollama', '--yes'], d);
  assert.equal((await run(['status', '--json'], d)).json.this_computer.endpoint, 'http://127.0.0.1:8081/v1');
});

// ---------- rendering ----------

test('colour: NO_COLOR, TERM=dumb, pipes, prefs and --no-color', () => {
  const tty = { isTTY: true };
  assert.equal(render.colorOn({ env: {}, stream: tty }), true);
  assert.equal(render.colorOn({ env: { NO_COLOR: '' }, stream: tty }), false);
  assert.equal(render.colorOn({ env: { TERM: 'dumb' }, stream: tty }), false);
  assert.equal(render.colorOn({ env: {}, stream: { isTTY: false } }), false);
  assert.equal(render.colorOn({ env: {}, stream: tty, pref: 'never' }), false);
  assert.equal(render.colorOn({ env: {}, stream: tty, flag: false }), false);
  assert.equal(render.colorOn({ env: {}, stream: { isTTY: false }, pref: 'always' }), true);
  const p = render.painter(true);
  assert.equal(render.width(p.bold('abc')), 3);
  assert.equal(render.table([['a', 'bb'], ['ccc', 'd']], ['X', 'Y']), 'X    Y\na    bb\nccc  d');
  assert.equal(render.kv([['Core', 'x'], ['Skip', null], ['Longer', 'y']]), 'Core    x\nLonger  y');
  const card = render.toolCard({ name: 'web_search', arguments: { q: 'x' } }, { ok: false, content: 'boom' });
  assert.match(card, /^\[tool\] web_search  \{"q":"x"\}\n  failed\n  boom$/);
  assert.equal(render.message({ role: 'assistant', content: ' hi ', tool_calls: [{ id: '1', name: 't' }] }), 'Teknik\nhi\n[tool] t');
});

test('the SSE reader handles split chunks, comments, events, CRLF and JSON data', async () => {
  const chunks = ['data: {"a":', '1}\n\n: keepalive\n', 'event: done\ndata: plain\r\n\r\n', 'data: tail'];
  const got = [];
  for await (const ev of readSse(Readable.from(chunks.map((c) => Buffer.from(c))))) got.push(ev);
  assert.deepEqual(got, [{ event: 'message', data: { a: 1 } }, { event: 'done', data: 'plain' }], 'an unfinished event at the end is dropped');
});

// ---------- device link polling ----------

function fakeCore(answers) {
  const calls = [];
  return { calls, async post(p, body) { calls.push([p, body]); const a = answers.shift(); if (a instanceof Error) throw a; return a; } };
}
const coreErr = (status, type, extra = {}) => Object.assign(new CoreError(type, { status, type }), extra);

test('pollToken: pending, slow_down (+5 s), network blips, then the key', async () => {
  const waits = [];
  const c = fakeCore([coreErr(400, 'authorization_pending'), coreErr(429, 'slow_down'), new CoreError('x', { type: 'unreachable' }), { api_key: 'tk_ok' }]);
  const r = await login.pollToken(c, { device_code: 'tkd_x', interval: 5, expires_in: 600 }, { sleepFn: async (ms) => { waits.push(ms); } });
  assert.deepEqual(r, { api_key: 'tk_ok' });
  assert.deepEqual(waits, [5000, 5000, 10000, 10000]);
  assert.deepEqual(c.calls[0], ['/api/device/token', { device_code: 'tkd_x' }]);
});

test('pollToken: denied, expired, used and rate limited are final, with the right exit codes', async () => {
  const cases = [['access_denied', 403, 5], ['expired_token', 410, 1], ['invalid_grant', 400, 1], ['rate_limited', 429, 1]];
  for (const [type, st, exit] of cases) {
    await assert.rejects(login.pollToken(fakeCore([coreErr(st, type)]), { device_code: 'd', interval: 0 }, { sleepFn: async () => {} }),
      (e) => e.type === type && e.exit === exit, type);
  }
  // the deadline also stops it
  let t = 0;
  await assert.rejects(login.pollToken(fakeCore([coreErr(400, 'authorization_pending')]), { device_code: 'd', interval: 5, expires_in: 1 }, { sleepFn: async () => {}, now: () => (t += 2000) }),
    (e) => e.type === 'expired_token');
  // Ctrl+C while waiting
  const ctrl = new AbortController(); ctrl.abort();
  await assert.rejects(login.pollToken(fakeCore([]), { device_code: 'd', interval: 5 }, { signal: ctrl.signal }), (e) => e.exit === 130);
});

// ---------- completion ----------

test('completion: scripts for four shells, candidates from the live command list', async () => {
  const d = tmpDirs();
  for (const sh of ['bash', 'zsh', 'fish', 'pwsh']) {
    const r = await run(['completion', sh], d);
    assert.equal(r.code, 0);
    assert.match(r.out, /teknik __complete --/, sh);
  }
  assert.equal((await run(['completion', 'tcsh'], d)).code, 2);
  assert.equal((await run(['completion'], d)).code, 2);
  const c = new Config(cleanEnv(d)).load();
  c.setProfile('home', { kind: 'core', core: 'https://a.example.net' }, { api_key: 'tk_a' });
  const ask = async (...w) => (await run(['__complete', '--', ...w], d)).out.trim().split('\n').filter(Boolean);
  // Every visible command starting with "s" (later packages add commands, so the list is read, not written out).
  const sNames = [...router.loadCommands().values()].filter((x) => !x.hidden && x.name.startsWith('s')).map((x) => x.name).sort();
  assert.ok(sNames.includes('setup') && sNames.includes('status'));
  assert.deepEqual(await ask('s'), sNames);
  assert.deepEqual(await ask('login', '--c'), ['--color', '--core']);
  assert.deepEqual(await ask('use', ''), ['home']);
  assert.deepEqual(await ask('--profile', 'h'), ['home']);
  assert.deepEqual(await ask('completion', 'z'), ['zsh']);
  assert.ok((await ask('')).includes('update'));
  assert.deepEqual(completion.candidates({ commands: router.loadCommands(), config: c }, ['--profile', 'home', 'st']), ['status']);
});

test('the bash completion script works in a real bash', { skip: !fs.existsSync('/bin/bash') && 'no bash' }, async () => {
  const d = tmpDirs();
  const binDir = path.join(d.root, 'bin');
  fs.mkdirSync(binDir);
  fs.writeFileSync(path.join(binDir, 'teknik'), `#!/bin/sh\nexec "${process.execPath}" "${BIN}" "$@"\n`, { mode: 0o755 });
  const script = (await run(['completion', 'bash'], d)).out;
  const r = await new Promise((resolve) => execFile('/bin/bash', ['-c', `${script}\nCOMP_WORDS=(teknik log); COMP_CWORD=1; _teknik_complete; echo "\${COMPREPLY[*]}"`],
    { env: { ...cleanEnv(d), PATH: `${binDir}:${process.env.PATH}` } }, (e, out, err) => resolve({ e, out, err })));
  assert.equal(r.out.trim(), 'login logout', r.err);
});

// ---------- update ----------

test('compareVersions', () => {
  assert.equal(update.compareVersions('0.10.0', '0.9.9'), 1);
  assert.equal(update.compareVersions('v1.2.0', '1.2'), 0);
  assert.equal(update.compareVersions('1.2.0-beta', '1.2.0'), -1);
  assert.equal(update.compareVersions('0.7.0', '0.7.1'), -1);
});

// A copy of packages/cli (+ the providers it loads) in a temp "install" folder, and a feed server.
function installCopy(d) {
  const inst = path.join(d.home, 'cli');
  fs.cpSync(CLI, inst, { recursive: true });
  return inst;
}
function feedServer(files, version, { corrupt } = {}) {
  const manifest = { version, changelog: 'Test release', files: Object.entries(files).map(([dest, text]) => ({ name: dest.replace(/\//g, '-'), dest, size: text.length, sha256: crypto.createHash('sha256').update(text).digest('hex') })) };
  const byName = Object.fromEntries(manifest.files.map((f) => [f.name, files[f.dest]]));
  const srv = http.createServer((req, res) => {
    if (req.url === '/install/cli-manifest.json') { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify(manifest)); }
    const m = req.url.match(/^\/install\/files\/(.+)$/);
    if (m && byName[decodeURIComponent(m[1])] !== undefined) return res.end(corrupt === decodeURIComponent(m[1]) ? 'tampered' : byName[decodeURIComponent(m[1])]);
    res.statusCode = 404; res.end('{}');
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ srv, url: `http://127.0.0.1:${srv.address().port}/install/cli-manifest.json` })));
}

test('update: no feed is an honest error; --check; a newer version is verified and swapped in; a bad checksum changes nothing', async () => {
  const d = tmpDirs();
  const inst = installCopy(d);
  const bin = path.join(inst, 'bin', 'teknik.js');
  const none = await runBin(bin, ['update', '--json'], d);
  assert.equal(none.code, 1);
  assert.equal(none.json.error.type, 'no_feed');

  const newPkg = JSON.stringify({ ...pkg, version: '99.0.0' }, null, 2) + '\n';
  const newRender = `${fs.readFileSync(path.join(CLI, 'render.js'), 'utf8')}\n// updated\n`;
  const bad = await feedServer({ 'package.json': newPkg, 'render.js': newRender }, '99.0.0', { corrupt: 'render.js' });
  try {
    const r = await runBin(bin, ['update', '--json'], d, { env: { TEKNIK_UPDATE_URL: bad.url } });
    assert.equal(r.code, 1);
    assert.equal(r.json.error.type, 'checksum_mismatch');
    assert.equal(readJ(path.join(inst, 'package.json')).version, pkg.version, 'nothing changed');
  } finally { bad.srv.close(); }

  const feed = await feedServer({ 'package.json': newPkg, 'render.js': newRender }, '99.0.0');
  try {
    fs.writeFileSync(path.join(inst, 'source.json'), JSON.stringify({ url: feed.url }));
    const chk = await runBin(bin, ['update', '--check', '--json'], d);
    assert.equal(chk.code, 0, chk.err + chk.out);
    assert.deepEqual({ current: chk.json.current, latest: chk.json.latest, available: chk.json.available, feed: chk.json.feed }, { current: pkg.version, latest: '99.0.0', available: true, feed: feed.url });
    assert.equal(readJ(path.join(inst, 'package.json')).version, pkg.version, '--check changes nothing');
    const up = await runBin(bin, ['update', '--json'], d);
    assert.equal(up.code, 0, up.err + up.out);
    assert.equal(up.json.updated, true);
    assert.deepEqual(up.json.files.sort(), ['package.json', 'render.js']);
    assert.equal(readJ(path.join(inst, 'package.json')).version, '99.0.0');
    assert.match(fs.readFileSync(path.join(inst, 'render.js'), 'utf8'), /\/\/ updated\n$/);
    assert.equal((await runBin(bin, ['--version'], d)).out.trim(), 'teknik 99.0.0', 'the updated copy runs');
    const same = await runBin(bin, ['update', '--json'], d);
    assert.equal(same.json.updated, false);
    assert.equal(same.json.available, false);
  } finally { feed.srv.close(); }
});

test('update: manifests that would write outside the folder or lack checksums are refused; --auto sets the switch', async () => {
  const serve = (m) => new Promise((r) => { const s = http.createServer((q, res) => res.end(JSON.stringify(m))); s.listen(0, '127.0.0.1', () => r({ s, url: `http://127.0.0.1:${s.address().port}/m.json` })); });
  const sum = 'a'.repeat(64);
  for (const m of [{ version: '9', files: [{ name: 'x', dest: '../evil.js', sha256: sum }] }, { version: '9', files: [{ name: 'x', dest: '/etc/x', sha256: sum }] }, { version: '9', files: [{ name: 'x', dest: 'x.js' }] }, { files: [] }]) {
    const { s, url } = await serve(m);
    try { await assert.rejects(update.readManifest(url), (e) => e.type === 'bad_feed', JSON.stringify(m)); } finally { s.close(); }
  }
  const { s, url } = await serve({ cli: { version: '1.0.0', files: [{ name: 'a', dest: 'sub/../a.js', sha256: sum }] } });
  try { assert.equal((await update.readManifest(url)).files[0].dest, 'a.js', 'a combined feed with a cli entry works'); } finally { s.close(); }
  const d = tmpDirs();
  const off = await run(['update', '--no-auto', '--json'], d);
  assert.deepEqual(off.json, { auto: false, current: pkg.version });
  assert.equal(readJ(path.join(d.config, 'cli.json')).prefs.updates.auto, false);
  assert.equal((await run(['update', '--url', 'notaurl', '--json'], d)).code, 2);
});

test('the bin entry exists and runs', async () => {
  assert.equal(pkg.bin.teknik, 'bin/teknik.js');
  assert.ok(fs.statSync(BIN).mode & 0o111, 'executable');
  assert.match(fs.readFileSync(BIN, 'utf8'), /^#!\/usr\/bin\/env node/);
  const d = tmpDirs();
  const r = await runBin(BIN, ['--features', '--json'], d);
  assert.equal(r.code, 0);
  assert.ok(r.json.commands.some((c) => c.name === 'teknik login'));
});
