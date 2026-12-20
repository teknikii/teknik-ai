'use strict';
// `teknik code` (packages/cli/commands/code.js) and the `teknik-code` wrapper: argument parsing, the OpenCode config
// merge (JSONC, backup, keeping the user's settings, Core and own-AI providers, plugin options), --setup end to end
// (key check, profile + code.env/code.key, OpenCode install/update, plugin add, the wrapper), --continue, --review,
// --desktop, and parity of the new teknik-code wrapper with the old one computer/code.sh wrote.
// Every program here is a fake (OpenCode, its installer, the desktop app) and the Core is a tiny local HTTP server.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const BIN = path.join(ROOT, 'packages', 'cli', 'bin', 'teknik.js');
const PLUGIN_DIR = path.join(ROOT, 'packages', 'opencode-plugin');
const code = require('../packages/cli/commands/code');
const { Config } = require('../packages/cli/config');
const NODE_DIR = path.dirname(process.execPath);

const GOOD = 'tk_good_key';
const CONV = '0f8fad5b-d9cb-469f-a165-70867728950e';
const OTHER = '7c9e6679-7425-40de-944b-e07fc1f90ae7';

// ---------- fakes ----------

// Fake OpenCode: --version prints FAKE_OC_VERSION; `plugin add x` is recorded and exits FAKE_PLUGIN_EXIT; anything
// else is recorded as {args, cwd, env} (one JSON line in FAKE_OUT) and exits FAKE_EXIT.
const FAKE_OC = `#!/usr/bin/env node
const fs = require('fs');
const a = process.argv.slice(2);
if (a[0] === '--version') { console.log(process.env.FAKE_OC_VERSION || '2.6.4'); process.exit(0); }
const keep = ['TEKNIK_API_KEY', 'TEKNIK_CORE', 'TEKNIK_CONTINUE', 'OPENCODE_CONFIG_CONTENT'];
const env = {}; for (const k of keep) if (process.env[k] !== undefined) env[k] = process.env[k];
fs.appendFileSync(process.env.FAKE_OUT, JSON.stringify({ args: a, cwd: process.cwd(), env }) + '\\n');
if (a[0] === 'plugin') process.exit(Number(process.env.FAKE_PLUGIN_EXIT || 0));
process.exit(Number(process.env.FAKE_EXIT || 0));
`;

function tmp() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-code-'));
  const home = path.join(d, 'home');
  fs.mkdirSync(home, { recursive: true });
  const oc = path.join(d, 'fake', 'opencode');
  fs.mkdirSync(path.dirname(oc), { recursive: true });
  fs.writeFileSync(oc, FAKE_OC, { mode: 0o755 });
  return { root: d, home, oc, out: path.join(d, 'oc.jsonl'), bin: path.join(home, '.local', 'bin'), ocCfg: path.join(home, '.config', 'opencode', 'opencode.json'), tk: path.join(home, '.config', 'teknik') };
}

// An env like a user's: HOME is the temp folder (so ~/.config/teknik and ~/.config/opencode are there), no TEKNIK_*.
function envFor(d, extra = {}) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^(TEKNIK_|FAKE_|OPENCODE_|XDG_)/.test(k) && k !== 'PATH' && k !== 'HOME') env[k] = v;
  return { ...env, HOME: d.home, PATH: [NODE_DIR, '/usr/bin', '/bin'].join(path.delimiter), NO_COLOR: '1', TEKNIK_HOME: path.join(d.home, '.local', 'share', 'teknik'), TEKNIK_CONFIG_DIR: d.tk, TEKNIK_OPENCODE_BIN: d.oc, TEKNIK_PLUGIN: PLUGIN_DIR, TEKNIK_LOCAL_STORE: path.join(d.root, 'no-store.js'), FAKE_OUT: d.out, ...extra };
}

function runFile(file, argv, { env, input, cwd } = {}) {
  return new Promise((resolve) => {
    const child = spawn(file, argv, { env, cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    child.on('close', (status) => {
      let json = null; try { json = JSON.parse(stdout.trim().split('\n').pop()); } catch { /* not json */ }
      resolve({ code: status, stdout, stderr, json });
    });
    child.stdin.end(input === undefined ? '' : input);
  });
}
const cli = (argv, opts) => runFile(process.execPath, [BIN, ...argv], opts);
const calls = (d) => { try { return fs.readFileSync(d.out, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const reset = (d) => { try { fs.unlinkSync(d.out); } catch { /* none */ } };
const mode = (f) => fs.statSync(f).mode & 0o777;

// A tiny Core: /api/me answers 200 for GOOD, 401 otherwise; /api/conversations/CONV is 200 for GOOD, else 404.
let core; let coreUrl;
test.before(async () => {
  core = http.createServer((req, res) => {
    const ok = req.headers.authorization === `Bearer ${GOOD}`;
    if (req.url === '/api/me') { res.writeHead(ok ? 200 : 401, { 'content-type': 'application/json' }); res.end(JSON.stringify(ok ? { user: { name: 'owner' } } : { error: { message: 'no' } })); return; }
    if (req.url === `/api/conversations/${CONV}` && ok) { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"id":"x"}'); return; }
    res.writeHead(404); res.end('{}');
  });
  await new Promise((r) => core.listen(0, '127.0.0.1', r));
  coreUrl = `http://127.0.0.1:${core.address().port}`;
});
// Nothing here may touch the real user's OpenCode or Teknik config.
const REAL = [path.join(os.homedir(), '.config', 'opencode', 'opencode.json'), path.join(os.homedir(), '.config', 'teknik', 'cli.json')];
const realBefore = REAL.map((f) => { try { return fs.statSync(f).mtimeMs; } catch { return null; } });
test.after(() => {
  core.close();
  assert.deepEqual(REAL.map((f) => { try { return fs.statSync(f).mtimeMs; } catch { return null; } }), realBefore, 'the real config files were not touched');
});

// ---------- arguments ----------

test('arguments: ours are taken out, everything else goes to OpenCode in order', () => {
  const p = (a) => code.parseArgs(a);
  assert.deepEqual(p(['run', 'fix it', '--model', 'teknik/main']).opencode, ['run', 'fix it', '--model', 'teknik/main']);
  const c = p(['--continue', CONV, 'run', 'x']);
  assert.equal(c.continueId, CONV); assert.deepEqual(c.opencode, ['run', 'x']);
  assert.equal(p([`--continue=${CONV}`]).continueId, CONV);
  // OpenCode's own --continue (no conversation id) is left alone
  assert.deepEqual(p(['--continue']).opencode, ['--continue']);
  assert.deepEqual(p(['--continue', 'ses_abc']).opencode, ['--continue', 'ses_abc']);
  assert.equal(p(['--review', 'src']).review, true);
  assert.deepEqual(p(['--review', 'src']).opencode, ['src']);
  // --json and --yes are ours only with --setup / --desktop
  assert.deepEqual(p(['run', '--json']).opencode, ['run', '--json']);
  assert.equal(p(['--setup', '--json']).json, true);
  // after -- everything is OpenCode's, even our names
  assert.deepEqual(p(['--', '--review', '--setup']).opencode, ['--review', '--setup']);
  assert.equal(p(['--', '--review']).review, false);
  assert.equal(p(['--profile', 'home']).profile, 'home');
  assert.throws(() => p(['--profile', 'Bad Name']), (e) => e.exit === 2);
  assert.throws(() => p(['--core', 'https://x.example']), (e) => e.exit === 2 && /--setup/.test(e.message));
  assert.throws(() => p(['--setup', '--desktop']), (e) => e.exit === 2);
  assert.throws(() => p(['--setup', '--core', 'ftp://x']), (e) => e.exit === 2);
  assert.throws(() => p(['--review=yes']), (e) => e.exit === 2);
  // teknik-code (compat): only a leading --continue <uuid> is ours, exactly like the old wrapper
  const k = (a) => code.parseArgs(a, { compat: true });
  assert.deepEqual(k(['--continue', CONV, '--model', 'x']), { ...k([]), continueId: CONV, opencode: ['--model', 'x'] });
  assert.deepEqual(k(['--review', '--help']).opencode, ['--review', '--help']);
  assert.deepEqual(k(['run', '--continue', CONV]).opencode, ['run', '--continue', CONV]);
  assert.equal(k(['run', '--continue', CONV]).continueId, null);
});

test('folderOf: the first existing folder among the words, else here', () => {
  const d = tmp();
  assert.equal(code.folderOf(['run', d.home], d.root), d.home);
  assert.equal(code.folderOf(['home'], d.root), d.home);
  assert.equal(code.folderOf(['--model', 'x'], d.root), d.root);
});

// ---------- JSONC ----------

test('JSONC: comments and trailing commas go, strings (URLs, "//", "/*", escaped quotes) stay', () => {
  const raw = `\uFEFF{
    // a line comment
    "$schema": "https://opencode.ai/config.json", /* a block
       comment */
    "note": "keep // this and /* this */ and \\"quoted, \\" too,",
    "list": [1, 2, 3,],
    "obj": { "a": "x", },
  }`;
  const { cfg, jsonc } = code.parseConfig(raw);
  assert.equal(jsonc, true);
  assert.deepEqual(cfg, { $schema: 'https://opencode.ai/config.json', note: 'keep // this and /* this */ and "quoted, " too,', list: [1, 2, 3], obj: { a: 'x' } });
  assert.deepEqual(code.parseConfig('{"a":1}'), { cfg: { a: 1 }, jsonc: false });
  assert.deepEqual(code.parseConfig('  \n'), { cfg: {}, jsonc: false });
  assert.throws(() => code.parseConfig('{"a": }'));
});

// ---------- merge ----------

// The provider computer/code.sh wrote before this package (kept here word for word).
const OLD_PROVIDER = (url) => ({
  name: 'Teknik', env: ['TEKNIK_API_KEY'], package: '@opencode/ai/providers/openai-compatible',
  settings: { baseURL: `${url}/v1`, apiKey: '{file:~/.config/teknik/code.key}', headerTimeout: 600000 },
  models: {
    coder: { name: 'Coder (coding model)', capabilities: { tools: true, input: ['text'], output: ['text'] }, limit: { context: 65536, output: 16384 } },
    main: { name: 'Main (everyday model, sees images)', capabilities: { tools: true, input: ['text', 'image'], output: ['text'] }, limit: { context: 32768, output: 8192 } },
    quick: { name: 'Quick (fast replies)', capabilities: { tools: true, input: ['text'], output: ['text'] }, limit: { context: 32768, output: 8192 } },
  },
});

test('merge: the Core provider is what code.sh wrote; the rest of the config, the chosen model and plugin options stay', () => {
  assert.deepEqual(code.coreProvider('https://core.example.net/', '{file:~/.config/teknik/code.key}'), OLD_PROVIDER('https://core.example.net'));
  const user = {
    $schema: 'https://opencode.ai/config.json', theme: 'tokyonight', model: 'teknik/main',
    providers: { other: { name: 'Other' }, teknik: { name: 'stale' } },
    mcp: { files: { command: ['x'] } },
    plugins: ['some-other-plugin', PLUGIN_DIR, { package: 'git+https://github.com/teknikii/teknik-ai.git#path:packages/opencode-plugin', options: { mirror: false, websearch: 'default', core: 'https://old.example' } }],
  };
  const out = code.mergeConfig(user, { provider: OLD_PROVIDER('https://core.example.net'), defaultModel: 'teknik/coder', plugin: 'add', pluginSpec: code.PLUGIN_SPEC, pluginOptions: { core: 'https://core.example.net', keyEnv: 'TEKNIK_API_KEY' } });
  assert.equal(out.theme, 'tokyonight'); assert.deepEqual(out.mcp, user.mcp); assert.deepEqual(out.providers.other, { name: 'Other' });
  assert.equal(out.providers.teknik.settings.baseURL, 'https://core.example.net/v1');
  assert.equal(out.model, 'teknik/main', 'a Teknik model the user picked stays');
  assert.equal(out.plugins.length, 2, 'one Teknik entry, duplicates folded');
  assert.equal(out.plugins[0], 'some-other-plugin');
  assert.deepEqual(out.plugins[1], { package: code.PLUGIN_SPEC, options: { mirror: false, tools: true, context: true, commands: true, websearch: 'default', core: 'https://core.example.net', keyEnv: 'TEKNIK_API_KEY' } });
  assert.deepEqual(user.plugins.length, 3, 'input untouched');
  // the defaults when the user had nothing, as code.sh did
  const fresh = code.mergeConfig({}, { provider: OLD_PROVIDER('https://c.example'), defaultModel: 'teknik/coder', plugin: 'add', pluginOptions: { core: 'https://c.example', keyEnv: 'TEKNIK_API_KEY' } });
  assert.equal(fresh.$schema, 'https://opencode.ai/config.json'); assert.equal(fresh.model, 'teknik/coder');
  for (const k of ['core', 'keyEnv', 'mirror', 'tools', 'context']) assert.ok(k in fresh.plugins[0].options, k);
  // old ids and models the provider lacks go back to the default; other providers' models stay
  assert.equal(code.mergeConfig({ model: 'teknik/teknik-code' }, { provider: OLD_PROVIDER('x'), defaultModel: 'teknik/coder' }).model, 'teknik/coder');
  assert.equal(code.mergeConfig({ model: 'anthropic/claude' }, { provider: OLD_PROVIDER('x'), defaultModel: 'teknik/coder' }).model, 'anthropic/claude');
  // remove: the plugin failed to install; keep: never adds an entry that was not there
  assert.equal(code.mergeConfig({ plugins: [PLUGIN_DIR] }, { provider: OLD_PROVIDER('x'), plugin: 'remove' }).plugins, undefined);
  assert.equal(code.mergeConfig({}, { provider: OLD_PROVIDER('x'), plugin: 'keep' }).plugins, undefined);
  // dropOptions: switching to own AI drops the Core address from the entry
  const local = code.mergeConfig(out, { provider: OLD_PROVIDER('x'), plugin: 'keep', pluginSpec: code.PLUGIN_SPEC, pluginOptions: { mode: 'local', store: '/s.js' }, dropOptions: ['core', 'keyEnv'] });
  assert.equal(local.plugins[1].options.mode, 'local'); assert.equal(local.plugins[1].options.core, undefined); assert.equal(local.plugins[1].options.mirror, false);
});

// ---------- syncConfig (files) ----------

test('syncConfig: JSONC file merged, the old file backed up, mode kept, nothing written when nothing changes', () => {
  const d = tmp();
  const env = envFor(d);
  fs.mkdirSync(path.dirname(d.ocCfg), { recursive: true });
  const original = '{\n  // mine\n  "theme": "x",\n  "plugins": ["other"],\n}\n';
  fs.writeFileSync(d.ocCfg, original, { mode: 0o600 });
  const profile = { name: 'home', kind: 'core', core: 'https://core.example.net', api_key: 'tk_x' };
  const notes = [];
  const r = code.syncConfig(profile, { env, plugin: 'add', note: (s) => notes.push(s) });
  assert.equal(r.changed, true); assert.equal(r.file, d.ocCfg);
  assert.equal(fs.readFileSync(`${d.ocCfg}.bak-teknik`, 'utf8'), original, 'backup is the file as it was');
  assert.match(notes.join('\n'), /had comments/);
  assert.equal(mode(d.ocCfg), 0o600, 'mode kept');
  const cfg = JSON.parse(fs.readFileSync(d.ocCfg, 'utf8'));
  assert.equal(cfg.theme, 'x'); assert.equal(cfg.model, 'teknik/coder');
  assert.equal(cfg.providers.teknik.settings.apiKey, '{file:~/.config/teknik/code.key}', 'the ~ form plain opencode reads');
  assert.deepEqual(cfg.plugins[0], 'other');
  assert.equal(cfg.plugins[1].package, PLUGIN_DIR);
  assert.equal(cfg.plugins[1].options.core, 'https://core.example.net');
  // again: unchanged, no write, backup untouched
  fs.writeFileSync(`${d.ocCfg}.bak-teknik`, 'marker');
  const again = code.syncConfig(profile, { env, plugin: 'keep' });
  assert.equal(again.changed, false);
  assert.equal(fs.readFileSync(`${d.ocCfg}.bak-teknik`, 'utf8'), 'marker');
  // a config folder elsewhere: the key file is referenced by its full path
  const other = code.syncConfig(profile, { env: { ...env, TEKNIK_CONFIG_DIR: path.join(d.root, 'cfg') }, plugin: 'keep' });
  assert.equal(other.changed, true);
  assert.equal(JSON.parse(fs.readFileSync(d.ocCfg, 'utf8')).providers.teknik.settings.apiKey, `{file:${path.join(d.root, 'cfg', 'code.key')}}`);
  // TEKNIK_PLUGIN_OPTIONS goes into the options
  code.syncConfig(profile, { env: { ...env, TEKNIK_PLUGIN_OPTIONS: '{"core":"http://127.0.0.1:1","websearch":false}' }, plugin: 'keep' });
  const o = JSON.parse(fs.readFileSync(d.ocCfg, 'utf8')).plugins[1].options;
  assert.equal(o.core, 'http://127.0.0.1:1'); assert.equal(o.websearch, false);
  assert.throws(() => code.syncConfig(profile, { env: { ...env, TEKNIK_PLUGIN_OPTIONS: '[1]' } }), (e) => e.exit === 2);
});

test('syncConfig: an unreadable config is left alone on a run, saved aside and replaced by setup', () => {
  const d = tmp();
  const env = envFor(d);
  fs.mkdirSync(path.dirname(d.ocCfg), { recursive: true });
  fs.writeFileSync(d.ocCfg, '{ not json');
  const profile = { name: 'home', kind: 'core', core: 'https://c.example', api_key: 'tk_x' };
  const notes = [];
  assert.equal(code.syncConfig(profile, { env, plugin: 'keep', note: (s) => notes.push(s) }).skipped, true);
  assert.equal(fs.readFileSync(d.ocCfg, 'utf8'), '{ not json');
  assert.match(notes[0], /left it as it is/);
  const r = code.syncConfig(profile, { env, plugin: 'add', setup: true, note: () => {} });
  assert.equal(fs.readFileSync(`${d.ocCfg}.bak-teknik-unreadable`, 'utf8'), '{ not json');
  assert.equal(r.backup, `${d.ocCfg}.bak-teknik-unreadable`);
  assert.equal(JSON.parse(fs.readFileSync(d.ocCfg, 'utf8')).providers.teknik.name, 'Teknik');
  // opencode.jsonc is used when it is the only one
  const e = tmp();
  const jc = path.join(path.dirname(e.ocCfg), 'opencode.jsonc');
  fs.mkdirSync(path.dirname(jc), { recursive: true });
  fs.writeFileSync(jc, '{ /* c */ "theme": "y", }');
  assert.equal(code.syncConfig(profile, { env: envFor(e), plugin: 'keep' }).file, jc);
  assert.ok(!fs.existsSync(e.ocCfg));
});

test('own AI: the entries from packages/cli/local/opencode.js; plugin in local mode over the store, or left out without one', () => {
  const d = tmp();
  const store = path.join(d.root, 'store.js');
  fs.writeFileSync(store, 'module.exports.createStore = () => ({});\n');
  const profile = { name: 'mine', kind: 'local', provider: { preset: 'openai', kind: 'openai', base_url: 'https://api.example.com/v1', model: 'gpt-x' }, provider_key: 'sk-x' };
  fs.mkdirSync(path.dirname(d.ocCfg), { recursive: true });
  fs.writeFileSync(d.ocCfg, JSON.stringify({ model: 'teknik/coder', providers: { teknik: { name: 'Teknik' } }, plugins: [{ package: PLUGIN_DIR, options: { mirror: false, core: 'https://c.example' } }] }));
  const r = code.syncConfig(profile, { env: envFor(d, { TEKNIK_LOCAL_STORE: store }), plugin: 'add' });
  const cfg = JSON.parse(fs.readFileSync(d.ocCfg, 'utf8'));
  assert.equal(cfg.model, 'teknik-own/gpt-x', 'the Core model gives way to the own-AI one');
  assert.ok(cfg.providers.teknik, 'the Core provider stays for switching back');
  const own = cfg.providers['teknik-own'];
  assert.equal(own.package, '@opencode/ai/providers/openai-compatible');
  assert.equal(own.settings.baseURL, 'https://api.example.com/v1');
  assert.equal(own.settings.apiKey, `{file:${path.join(d.tk, 'provider.key')}}`, 'key by file, never inline');
  assert.ok(!JSON.stringify(cfg).includes('sk-x'));
  const o = cfg.plugins[0].options;
  assert.equal(o.mode, 'local'); assert.equal(o.store, store); assert.ok(o.dir);
  assert.equal(o.mirror, false, 'the user\'s own option stays'); assert.equal(o.core, undefined, 'no Core address in local mode');
  assert.equal(r.store, store);
  // Anthropic: OpenCode 2.6.4's own package name
  const a = code.profileConfig({ ...profile, provider: { preset: 'anthropic', kind: 'anthropic', base_url: 'https://a.example/v1', model: 'm' } }, envFor(d, { TEKNIK_LOCAL_STORE: store }));
  assert.equal(a.provider.package, '@opencode/ai/providers/anthropic');
  // no store: no plugin entry (the plugin would only say it is off)
  code.syncConfig(profile, { env: envFor(d), plugin: 'add' });
  assert.equal(JSON.parse(fs.readFileSync(d.ocCfg, 'utf8')).plugins, undefined);
  assert.throws(() => code.profileConfig({ name: 'x', kind: 'local', provider: {} }, envFor(d)), (e) => e.exit === 3);
});

// ---------- --setup end to end ----------

test('setup with a key: checks it, saves the profile and code.env/code.key, writes the config and teknik-code', async () => {
  const d = tmp();
  const env = envFor(d);
  const r = await cli(['code', '--setup', '--core', coreUrl, '--key-stdin', '--json'], { env, input: `${GOOD}\n` });
  assert.equal(r.code, 0, r.stderr + r.stdout);
  assert.equal(r.json.kind, 'core'); assert.equal(r.json.profile, 'default'); assert.equal(r.json.plugin, true);
  assert.equal(r.json.opencode.installed, false); assert.equal(r.json.opencode.version, '2.6.4');
  assert.equal(r.stdout.trim().split('\n').length, 1, '--json prints one value');
  assert.match(r.stderr, /key works/);
  assert.equal(fs.readFileSync(path.join(d.tk, 'code.env'), 'utf8'), `TEKNIK_API_KEY=${GOOD}\nTEKNIK_CORE=${coreUrl}\n`);
  assert.equal(fs.readFileSync(path.join(d.tk, 'code.key'), 'utf8'), `${GOOD}\n`);
  assert.equal(mode(path.join(d.tk, 'code.env')), 0o600); assert.equal(mode(path.join(d.tk, 'code.key')), 0o600);
  const c = new Config({ ...env }).load();
  assert.equal(c.cli.current, 'default'); assert.equal(c.cli.profiles.default.core, coreUrl);
  assert.equal(c.cli.prefs.opencode.plugin, true);
  const cfg = JSON.parse(fs.readFileSync(d.ocCfg, 'utf8'));
  assert.deepEqual(cfg.providers.teknik, OLD_PROVIDER(coreUrl));
  assert.equal(cfg.model, 'teknik/coder');
  assert.equal(cfg.plugins[0].package, PLUGIN_DIR);
  assert.equal(cfg.plugins[0].options.core, coreUrl);
  assert.equal(r.json.wrapper, path.join(d.bin, 'teknik-code'));
  assert.equal(mode(r.json.wrapper) & 0o111, 0o111);
  assert.deepEqual(calls(d), [], 'a local plugin folder needs no `plugin add`');
  // human output
  const h = await cli(['code', '--setup'], { env });
  assert.equal(h.code, 0, h.stderr);
  assert.match(h.stdout, /Start it in any project folder: +teknik code/);
  assert.match(h.stdout, /teknik\/coder \(default\)/);
  assert.match(h.stdout, /no changes needed/);
});

test('setup: a rejected key is exit 5 and saves nothing; no key and no terminal is a usage error', async () => {
  const d = tmp();
  const bad = await cli(['code', '--setup', '--core', coreUrl, '--key', 'tk_wrong', '--json'], { env: envFor(d) });
  assert.equal(bad.code, 5); assert.equal(bad.json.error.type, 'refused');
  assert.match(bad.json.error.message, /rejected this key \(401\)/);
  assert.ok(!fs.existsSync(path.join(d.tk, 'code.env')));
  const none = await cli(['code', '--setup', '--core', coreUrl], { env: envFor(d) });
  assert.equal(none.code, 2); assert.match(none.stderr, /--key tk_\.\.\. or --key-stdin/);
  const notSet = await cli(['code', '--setup'], { env: envFor(d) });
  assert.equal(notSet.code, 3);
  // TEKNIK_API_KEY works as before (code.sh's environment variable)
  const viaEnv = await cli(['code', '--setup', '--core', coreUrl, '--json'], { env: envFor(d, { TEKNIK_API_KEY: GOOD }) });
  assert.equal(viaEnv.code, 0, viaEnv.stderr);
  // an old code.env is imported and its key reused (running code.sh again without --key)
  const e = tmp();
  fs.mkdirSync(e.tk, { recursive: true });
  fs.writeFileSync(path.join(e.tk, 'code.env'), `TEKNIK_API_KEY=${GOOD}\nTEKNIK_CORE=${coreUrl}\n`, { mode: 0o600 });
  const again = await cli(['code', '--setup', '--core', coreUrl, '--json'], { env: envFor(e) });
  assert.equal(again.code, 0, again.stderr); assert.equal(again.json.profile, 'default');
});

test('setup: OpenCode installed when missing or another version, plugin add, and a failed plugin leaves no entry', async () => {
  const d = tmp();
  // A fake of OpenCode's installer: puts the fake OpenCode in ~/.opencode/bin and records the version asked for.
  const installer = path.join(d.root, 'install.sh');
  fs.writeFileSync(installer, `#!/bin/bash\necho "$@" >> "${d.root}/installs"\nmkdir -p "$HOME/.opencode/bin"\ncp "${d.oc}" "$HOME/.opencode/bin/opencode"\n`);
  const env = envFor(d, { TEKNIK_OPENCODE_BIN: '', TEKNIK_OPENCODE_INSTALLER: installer, TEKNIK_PLUGIN: 'git+https://example.invalid/x.git#path:packages/opencode-plugin', TEKNIK_OPENCODE_VERSION: '2.6.4' });
  const r = await cli(['code', '--setup', '--core', coreUrl, '--key', GOOD, '--json'], { env });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(fs.readFileSync(path.join(d.root, 'installs'), 'utf8'), '--no-modify-path --version 2.6.4\n');
  assert.equal(r.json.opencode.installed, true); assert.equal(r.json.opencode.file, path.join(d.home, '.opencode', 'bin', 'opencode'));
  assert.deepEqual(calls(d).map((c) => c.args), [['plugin', 'add', 'git+https://example.invalid/x.git#path:packages/opencode-plugin']]);
  assert.equal(JSON.parse(fs.readFileSync(d.ocCfg, 'utf8')).plugins[0].package, 'git+https://example.invalid/x.git#path:packages/opencode-plugin');
  // same version: no install. Another version: installed again.
  await cli(['code', '--setup', '--json'], { env });
  assert.equal(fs.readFileSync(path.join(d.root, 'installs'), 'utf8').split('\n').filter(Boolean).length, 1);
  await cli(['code', '--setup', '--json'], { env: { ...env, TEKNIK_OPENCODE_VERSION: '2.7.0' } });
  assert.match(fs.readFileSync(path.join(d.root, 'installs'), 'utf8'), /--version 2\.7\.0/);
  // plugin add fails: OpenCode still set up, no Teknik plugin entry, prefs remember it
  reset(d);
  const f = await cli(['code', '--setup', '--json'], { env: { ...env, FAKE_PLUGIN_EXIT: '1' } });
  assert.equal(f.code, 0, f.stderr); assert.equal(f.json.plugin, false);
  assert.match(f.stderr, /Could not install the Teknik plugin/);
  assert.equal(JSON.parse(fs.readFileSync(d.ocCfg, 'utf8')).plugins, undefined);
  assert.equal(new Config(env).load().cli.prefs.opencode.plugin, false);
  // OpenCode missing on a normal run without a terminal: exit 3 naming --setup
  const g = tmp();
  const miss = await cli(['code'], { env: envFor(g, { TEKNIK_OPENCODE_BIN: path.join(g.root, 'nope') }) });
  assert.equal(miss.code, 3, miss.stderr);
});

// ---------- launching ----------

async function setUp(d, extra = {}) {
  const r = await cli(['code', '--setup', '--core', coreUrl, '--key', GOOD, '--json'], { env: envFor(d, extra) });
  assert.equal(r.code, 0, r.stderr);
  reset(d);
}

test('run: arguments, key and Core in the environment, exit code passed through, the config follows the profile', async () => {
  const d = tmp();
  await setUp(d);
  const r = await cli(['code', 'run', 'hello', '--model', 'teknik/main'], { env: envFor(d, { FAKE_EXIT: '7' }), cwd: d.root });
  assert.equal(r.code, 7, r.stderr);
  const [c] = calls(d);
  assert.deepEqual(c.args, ['run', 'hello', '--model', 'teknik/main']);
  assert.equal(c.cwd, d.root);
  assert.deepEqual(c.env, { TEKNIK_API_KEY: GOOD, TEKNIK_CORE: coreUrl });
  // a one-off TEKNIK_API_KEY alone (as people exported for the plugin) does not stop it
  reset(d);
  assert.equal((await cli(['code'], { env: envFor(d, { TEKNIK_API_KEY: 'tk_env_only' }) })).code, 0);
  assert.equal(calls(d)[0].env.TEKNIK_API_KEY, GOOD, 'the saved key, as teknik-code read code.env');
  // switching to an own-AI profile rewrites the provider on the next run
  new Config(envFor(d)).setProfile('mine', { kind: 'local', provider: { preset: 'custom', kind: 'openai', base_url: 'http://127.0.0.1:9/v1', model: 'm1' } }, {});
  reset(d);
  await cli(['code'], { env: envFor(d) });
  const cfg = JSON.parse(fs.readFileSync(d.ocCfg, 'utf8'));
  assert.equal(cfg.providers['teknik-own'].settings.baseURL, 'http://127.0.0.1:9/v1'); assert.equal(cfg.model, 'teknik-own/m1');
  assert.equal(calls(d)[0].env.TEKNIK_API_KEY, undefined);
  // and back
  new Config(envFor(d)).use('default');
  await cli(['code'], { env: envFor(d) });
  assert.equal(JSON.parse(fs.readFileSync(d.ocCfg, 'utf8')).model, 'teknik/coder');
});

test('--continue: checks the conversation, then OpenCode --standalone with TEKNIK_CONTINUE; unknown ids stop', async () => {
  const d = tmp();
  await setUp(d);
  const ok = await cli(['code', '--continue', CONV, 'run', 'x'], { env: envFor(d) });
  assert.equal(ok.code, 0, ok.stderr);
  assert.deepEqual(calls(d)[0].args, ['--standalone', 'run', 'x']);
  assert.equal(calls(d)[0].env.TEKNIK_CONTINUE, CONV);
  reset(d);
  const no = await cli(['code', '--continue', OTHER], { env: envFor(d) });
  assert.equal(no.code, 1);
  assert.match(no.stderr, new RegExp(`Teknik has no conversation ${OTHER} for this key \\(HTTP 404\\)\\.`));
  assert.deepEqual(calls(d), []);
});

test('--review: a private OpenCode with an "ask before edits" rule added after the user\'s own', async () => {
  const d = tmp();
  await setUp(d);
  const r = await cli(['code', '--review', 'run', 'x'], { env: envFor(d, { OPENCODE_CONFIG_CONTENT: '{"permissions":[{"action":"edit","resource":"*","effect":"allow"}],"theme":"t"}' }) });
  assert.equal(r.code, 0, r.stderr);
  const c = calls(d)[0];
  assert.deepEqual(c.args, ['--standalone', 'run', 'x']);
  const content = JSON.parse(c.env.OPENCODE_CONFIG_CONTENT);
  assert.equal(content.theme, 't');
  assert.deepEqual(content.permissions.at(-1), { action: 'edit', resource: '*', effect: 'ask' });
  assert.equal(content.permissions.length, 2);
  assert.deepEqual(code.launchPlan(code.parseArgs(['--review', '--standalone']), null, {}).args, ['--standalone']);
});

test('--desktop: hands the folder to the desktop app (--code <dir>); missing app is a clear error', async () => {
  const d = tmp();
  const app = path.join(d.root, 'Teknik');
  const rec = path.join(d.root, 'desktop.json');
  fs.writeFileSync(app, `#!/usr/bin/env node\nrequire('fs').writeFileSync(${JSON.stringify(rec)}, JSON.stringify(process.argv.slice(2)));\n`, { mode: 0o755 });
  const proj = path.join(d.root, 'proj');
  fs.mkdirSync(proj);
  const r = await cli(['code', '--desktop', 'proj', '--json'], { env: envFor(d, { TEKNIK_DESKTOP_BIN: app }), cwd: d.root });
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(r.json, { desktop: app, folder: proj });
  for (let i = 0; i < 50 && !fs.existsSync(rec); i++) await new Promise((res) => setTimeout(res, 50));
  assert.deepEqual(JSON.parse(fs.readFileSync(rec, 'utf8')), ['--code', proj]);
  const miss = await cli(['code', '--desktop'], { env: envFor(d, { TEKNIK_DESKTOP_BIN: path.join(d.root, 'none') }) });
  assert.equal(miss.code, 1); assert.match(miss.stderr, /desktop app was not found/);
  // Linux: only a real binary counts as the desktop app (never this command's own script wrapper)
  assert.equal(code.findDesktop({}, { platform: 'linux', home: d.home }), fs.existsSync('/usr/bin/teknik') && fs.readFileSync('/usr/bin/teknik').subarray(0, 4).toString('latin1') === '\x7fELF' ? '/usr/bin/teknik' : null);
  const imgDir = path.join(d.home, 'Applications');
  fs.mkdirSync(imgDir, { recursive: true });
  fs.writeFileSync(path.join(imgDir, 'Teknik-linux-x86_64.AppImage'), 'x', { mode: 0o755 });
  if (!fs.existsSync('/usr/bin/teknik')) assert.equal(code.findDesktop({}, { platform: 'linux', home: d.home }), path.join(imgDir, 'Teknik-linux-x86_64.AppImage'));
});

test('nothing set up: OpenCode still starts (the plugin is optional), with a note', async () => {
  const d = tmp();
  const r = await cli(['code', 'run', 'x'], { env: envFor(d) });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stderr, /OpenCode runs without it/);
  assert.deepEqual(calls(d)[0].args, ['run', 'x']);
  assert.ok(!fs.existsSync(d.ocCfg), 'no config written without a profile');
  const c = await cli(['code', '--continue', CONV], { env: envFor(d) });
  assert.equal(c.code, 3);
});

// ---------- teknik-code: the new wrapper against the old one ----------

// The wrapper computer/code.sh wrote before this package (kept here word for word, with its two paths filled in).
const OLD_WRAPPER = (opencode, envFile) => `#!/usr/bin/env bash
set -a; . "${envFile}"; set +a
if [ "\${1:-}" = "--continue" ] && [[ "\${2:-}" =~ ^[0-9a-fA-F-]{36}\$ ]]; then
  CODE=\$(curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer \$TEKNIK_API_KEY" "\$TEKNIK_CORE/api/conversations/\$2" || true)
  if [ "\$CODE" != 200 ]; then echo "Teknik has no conversation \$2 for this key (HTTP \$CODE)."; exit 1; fi
  export TEKNIK_CONTINUE="\$2"; shift 2
  exec "${opencode}" --standalone "\$@"
fi
exec "${opencode}" "\$@"
`;

test('teknik-code: the new wrapper does what the old one did, case by case', { skip: process.platform === 'win32' }, async () => {
  const d = tmp();
  await setUp(d);
  const neu = path.join(d.bin, 'teknik-code');
  assert.match(fs.readFileSync(neu, 'utf8'), /code --compat "\$@"/);
  const old = path.join(d.root, 'old-teknik-code');
  fs.writeFileSync(old, OLD_WRAPPER(d.oc, path.join(d.tk, 'code.env')), { mode: 0o755 });
  const cases = [
    [], ['run', 'hello world'], ['--continue', CONV], ['--continue', CONV, 'run', 'x'], ['--continue', OTHER],
    ['--continue'], ['--continue', 'ses_1'], ['--help'], ['-m', 'teknik/main', '.'], ['run', '--continue', CONV], ['--review'],
  ];
  for (const args of cases) {
    const res = {};
    for (const [who, file] of [['old', old], ['new', neu]]) {
      reset(d);
      const r = await runFile(file, args, { env: envFor(d, { TEKNIK_API_KEY: 'tk_from_shell', FAKE_EXIT: '3' }), cwd: d.root });
      res[who] = { code: r.code, calls: calls(d), said: /Teknik has no conversation (\S+) for this key \(HTTP (\d+)\)\./.exec(r.stdout + r.stderr)?.slice(1) || null };
    }
    assert.deepEqual(res.new, res.old, `teknik-code ${args.join(' ')}`);
  }
});

test('wrapper script: sh quoting and the Windows form', () => {
  const s = code.wrapperScript(['/opt/it\'s here/teknik'], { windows: false });
  assert.match(s, /^#!\/bin\/sh\n/);
  assert.match(s, /exec '\/opt\/it'\\''s here\/teknik' code --compat "\$@"/);
  const w = code.wrapperScript(['C:\\Teknik\\teknik.cmd'], { windows: true });
  assert.match(w, /"C:\\Teknik\\teknik\.cmd" code --compat %\*/);
});

test('plain opencode keeps working: the config needs no environment (key by file, Core address in the plugin options)', async () => {
  const d = tmp();
  await setUp(d);
  const cfg = JSON.parse(fs.readFileSync(d.ocCfg, 'utf8'));
  const ref = cfg.providers.teknik.settings.apiKey.match(/^\{file:~\/(.+)\}$/)[1];
  assert.equal(fs.readFileSync(path.join(d.home, ref), 'utf8').trim(), GOOD);
  assert.equal(cfg.plugins[0].options.core, coreUrl);
});

test('the version pin and overrides', () => {
  assert.equal(code.OPENCODE_VERSION, '2.6.4');
  const d = tmp();
  const c = new Config(envFor(d));
  assert.equal(code.wantedVersion(c, {}), '2.6.4');
  assert.equal(code.wantedVersion(c, { TEKNIK_OPENCODE_VERSION: 'v2.7.1' }), '2.7.1');
  c.setPref(['opencode', 'version'], '2.6.9');
  assert.equal(code.wantedVersion(new Config(envFor(d)), {}), '2.6.9');
  assert.equal(code.findOpencode({ TEKNIK_OPENCODE_BIN: d.oc }).explicit, true);
  assert.equal(code.findOpencode({ TEKNIK_OPENCODE_BIN: path.join(d.root, 'x') }), null);
});

test('computer/code.sh is thin: installs teknik when missing, then teknik code --setup, old flag and variables kept', () => {
  const sh = fs.readFileSync(path.join(ROOT, 'computer', 'code.sh'), 'utf8');
  assert.match(sh, /CORE_URL="__TEKNIK_CORE_URL__"/);
  assert.match(sh, /--key\) KEY=/);
  assert.match(sh, /KEY="\$\{TEKNIK_API_KEY:-\}"/);
  assert.match(sh, /install\/teknik\.sh" \| bash -s -- --cli --no-login/);
  assert.match(sh, /ARGS=\(code --setup\)/);
  assert.match(sh, /--key-stdin/);
  assert.doesNotMatch(sh, /opencode\.ai\/install/, 'OpenCode is installed by teknik code --setup now');
  assert.doesNotMatch(sh, /—/);
});

test('computer/code.sh from a checkout runs this checkout\'s teknik with the key on stdin', { skip: process.platform === 'win32' }, async () => {
  const d = tmp();
  const script = path.join(d.root, 'code.sh');
  fs.writeFileSync(script, fs.readFileSync(path.join(ROOT, 'computer', 'code.sh'), 'utf8').replaceAll('__TEKNIK_CORE_URL__', coreUrl));
  const env = envFor(d, { TEKNIK_API_KEY: GOOD });
  // TEKNIK_BIN must be runnable: point it at a tiny shim that runs this checkout's teknik with this Node.
  const shim = path.join(d.root, 'teknik');
  fs.writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${BIN}" "$@"\n`, { mode: 0o755 });
  env.TEKNIK_BIN = shim;
  const r = await runFile('bash', [script], { env });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(fs.readFileSync(path.join(d.tk, 'code.key'), 'utf8'), `${GOOD}\n`);
  assert.ok(fs.existsSync(path.join(d.bin, 'teknik-code')));
  const bad = await runFile('bash', [script, '--nope'], { env });
  assert.equal(bad.code, 1); assert.match(bad.stdout, /unknown option: --nope/);
});
