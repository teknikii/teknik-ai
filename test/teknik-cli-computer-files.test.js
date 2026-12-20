'use strict';
// `teknik computers files|cat|edit|run` (docs/contracts.md section 34, WP-R4) against a real Core on in-memory PGlite
// and a real Teknik Core engine with an added folder. edit uses a fake $EDITOR (a node script) on a temp copy and saves
// with base_sha256, so a change made on the computer meanwhile is not overwritten. run asks first (or --yes).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { Readable } = require('stream');

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-cli-pcfiles-')));
process.env.TEKNIK_DB = 'pglite'; process.env.TEKNIK_PGLITE_DIR = 'memory://'; process.env.NODE_ENV = 'test';
process.env.TEKNIK_ENV_FILE = path.join(TMP, 'missing.env');
process.env.TEKNIK_FILES_DIR = path.join(TMP, 'files');
process.env.TEKNIK_SECRET_KEY = crypto.randomBytes(32).toString('base64');
delete process.env.TEKNIK_OWNER;

const { main } = require('../packages/cli/router');
const db = require('../core/db');
const auth = require('../core/auth');
const nodes = require('../core/nodes');
const { startNode } = require('../node/teknik-engine');

let core; let base; let key; let engine;
const ws = path.join(TMP, 'work'); const app = path.join(TMP, 'app');
const sink = () => { const s = { text: '', isTTY: false, write(c) { s.text += c; return true; } }; return s; };
const D = { config: path.join(TMP, 'cfg'), home: path.join(TMP, 'home') };
async function run(argv, env = {}) {
  const stdout = sink(); const stderr = sink();
  const e = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^TEKNIK_|^(VISUAL|EDITOR)$/.test(k) && k !== 'NO_COLOR') e[k] = v;
  Object.assign(e, { TEKNIK_CONFIG_DIR: D.config, TEKNIK_HOME: D.home, NO_COLOR: '1', TEKNIK_CORE: base, TEKNIK_API_KEY: key, ...env });
  const code = await main(argv, { env: e, stdout, stderr, interactive: false, stdin: Readable.from([]) });
  let json = null; try { json = JSON.parse(stdout.text); } catch { /* text */ }
  return { code, out: stdout.text, err: stderr.text, json };
}

test.before(async () => {
  for (const d of [ws, path.join(app, 'src')]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(app, 'src', 'a.txt'), 'alpha\n');
  await db.migrate();
  key = await auth.createApiKey('owner', 'cli files');
  core = require('../core/server').createServer();
  await new Promise((r) => core.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${core.address().port}`;
  engine = startNode({ core: base, token: await auth.createNodeToken('vps'), backend: 'http://127.0.0.1:9', name: 'vps', workspace: ws, tools: true, sandbox: 'none', mcp: false, admin: false, folders: [{ path: app, label: 'app' }] });
  for (let i = 0; i < 200 && !nodes.list().some((n) => n.capabilities.files); i++) await new Promise((r) => setTimeout(r, 25));
});
test.after(async () => {
  engine.stop(); nodes.closeAll(); core.closeAllConnections?.(); core.close();
  await auth.stopRevokeListener().catch(() => {}); await db.pool.end();
  fs.rmSync(TMP, { recursive: true, force: true });
});

test('files: the roots, a folder, its git state', async () => {
  const roots = await run(['computers', 'files', 'vps']);
  assert.equal(roots.code, 0, roots.err);
  assert.match(roots.out, /workspace\s+Workspace/); assert.match(roots.out, /f1\s+app/);
  const list = await run(['computers', 'files', 'vps', 'f1:src', '--json']);
  assert.deepEqual(list.json.entries.map((e) => e.name), ['a.txt']);
  assert.match((await run(['computers', 'files', 'vps', 'f1:'])).out, /src\//);
  const out = await run(['computers', 'files', 'vps', 'f1:../..']);
  assert.equal(out.code, 1); assert.match(out.err, /outside the folder/);
  const git = await run(['computers', 'files', 'vps', 'f1:', '--git']);
  assert.equal(git.code, 1); assert.match(git.err, /not in a git repository/);
});

test('cat prints the file; edit saves through $EDITOR with base_sha256 and refuses when it changed meanwhile', async () => {
  assert.equal((await run(['computers', 'cat', 'vps', 'f1:src/a.txt'])).out, 'alpha\n');
  const ed = path.join(TMP, 'fake-editor.js');
  fs.writeFileSync(ed, "const fs = require('fs'); const f = process.argv[2]; fs.writeFileSync(f, fs.readFileSync(f, 'utf8').toUpperCase());\n");
  const r = await run(['computers', 'edit', 'vps', 'f1:src/a.txt'], { EDITOR: `${process.execPath} ${ed}` });
  assert.equal(r.code, 0, r.err); assert.match(r.out, /Saved f1:src\/a\.txt on vps/);
  assert.equal(fs.readFileSync(path.join(app, 'src', 'a.txt'), 'utf8'), 'ALPHA\n');
  // The editor "takes a while" and the file changes on the computer meanwhile: nothing is overwritten.
  const sneaky = path.join(TMP, 'sneaky-editor.js');
  fs.writeFileSync(sneaky, `const fs = require('fs'); fs.writeFileSync(${JSON.stringify(path.join(app, 'src', 'a.txt'))}, 'changed elsewhere\\n'); fs.writeFileSync(process.argv[2], 'mine\\n');\n`);
  const c = await run(['computers', 'edit', 'vps', 'f1:src/a.txt'], { EDITOR: `${process.execPath} ${sneaky}` });
  assert.equal(c.code, 1); assert.match(c.err, /changed on vps while you edited it/);
  assert.equal(fs.readFileSync(path.join(app, 'src', 'a.txt'), 'utf8'), 'changed elsewhere\n');
  const same = await run(['computers', 'edit', 'vps', 'f1:src/a.txt'], { EDITOR: 'true' });
  assert.match(same.out, /No changes/);
});

test('run asks first, then runs in the root and passes the exit code on', async () => {
  const no = await run(['computers', 'run', 'vps', '--root', 'f1', '--', 'touch', 'made.txt']);
  assert.equal(no.code, 2); assert.match(no.err, /--yes/);
  assert.ok(!fs.existsSync(path.join(app, 'made.txt')));
  const r = await run(['computers', 'run', 'vps', '--root', 'f1', '--cwd', 'src', '--yes', '--', 'echo hi; pwd; exit 3']);
  assert.equal(r.code, 3);
  assert.match(r.out, new RegExp(`hi\\n${path.join(app, 'src')}\\nexit code 3`));
  // How the home screen asks: run -- <pc> <command>.
  const h = await run(['computers', 'run', '--yes', '--', 'vps', 'touch made.txt']);
  assert.equal(h.code, 0, h.err); assert.ok(fs.existsSync(path.join(ws, 'made.txt')));
  assert.equal((await run(['computers', 'run', 'vps', '--yes'])).code, 2);
});
