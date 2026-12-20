'use strict';
// Security S2: stdio MCP servers on a computer run in the same bubblewrap sandbox as shell commands.
// bwrap itself is replaced by a stand-in that records its arguments and runs the command after "--",
// so the test checks exactly what would be sandboxed without needing user namespaces here.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createMcpHost, mcpSpawnArgs } = require('../node/teknik-engine.js');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-mcpsb-'));
const WS = fs.mkdtempSync(path.join(TMP, 'ws-'));
const HOME = path.join(TMP, 'mcp-home');
const LOG = path.join(TMP, 'bwrap-argv.json');
const FAKE_BWRAP = path.join(TMP, 'bwrap');
fs.writeFileSync(FAKE_BWRAP, `#!${process.execPath}
const fs = require('fs');
const argv = process.argv.slice(2);
fs.writeFileSync(${JSON.stringify(LOG)}, JSON.stringify(argv));
const i = argv.indexOf('--');
const env = { ...process.env };
for (let k = 0; k < i; k++) if (argv[k] === '--setenv') env[argv[k + 1]] = argv[k + 2];
const r = require('child_process').spawnSync(argv[i + 1], argv.slice(i + 2), { stdio: 'inherit', env });
process.exit(r.status === null ? 1 : r.status);
`, { mode: 0o755 });
// A one-line MCP-ish server: answers each line with its HOME and the sandbox marker.
const SERVER = path.join(TMP, 'server.js');
fs.writeFileSync(SERVER, `process.stdin.on('data', (d) => { for (const l of d.toString().split('\\n').filter(Boolean)) process.stdout.write(JSON.stringify({ got: JSON.parse(l), home: process.env.HOME, sb: process.env.TEKNIK_SANDBOX || null }) + '\\n'); });`);

const hosts = [];
function host(sandbox) {
  const sent = [];
  const waiters = [];
  const h = createMcpHost((m) => { sent.push(m); for (const w of waiters.splice(0)) w(); }, WS, () => sandbox, { mcpHome: HOME });
  const next = (pred, ms = 5000) => new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timeout; sent: ${JSON.stringify(sent)}`)), ms);
    const check = () => { const m = sent.find(pred); if (m) { clearTimeout(t); resolve(m); } else waiters.push(check); };
    check();
  });
  hosts.push(h);
  return { h, sent, next };
}

test('without a sandbox the command runs as given', () => {
  assert.deepStrictEqual(mcpSpawnArgs({ kind: 'none' }, WS, 'npx', ['-y', 'x']), ['npx', ['-y', 'x'], null]);
});

test('with bwrap: read-only root, workspace + private home writable, no shell, command after --', () => {
  const [cmd, args, home] = mcpSpawnArgs({ kind: 'bwrap', bin: '/usr/bin/bwrap' }, WS, 'npx', ['-y', 'a b;rm -rf ~'], HOME);
  assert.strictEqual(cmd, '/usr/bin/bwrap');
  assert.strictEqual(home, HOME);
  const at = (flag, a, b) => args.some((v, i) => v === flag && args[i + 1] === a && (b === undefined || args[i + 2] === b));
  assert.ok(at('--ro-bind', '/', '/'));
  assert.ok(at('--bind', WS, WS));
  assert.ok(at('--bind', HOME, HOME));
  assert.ok(at('--setenv', 'HOME', HOME));
  assert.ok(args.includes('--unshare-pid') && args.includes('--die-with-parent'));
  assert.ok(!args.includes('bash') && !args.includes('-lc'), 'no shell');
  const dd = args.indexOf('--');
  assert.deepStrictEqual(args.slice(dd + 1), ['npx', '-y', 'a b;rm -rf ~']);
  // The user's real home is never bound writable.
  assert.ok(!at('--bind', os.homedir(), os.homedir()));
});

test('an MCP server starts through bwrap and talks JSON lines', async () => {
  const { h, next } = host({ kind: 'bwrap', bin: FAKE_BWRAP });
  h.start({ id: 's1', command: process.execPath, args: [SERVER] });
  h.message({ id: 's1', data: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }) });
  const m = await next((x) => x.t === 'mcp_msg');
  const body = JSON.parse(m.data);
  assert.strictEqual(body.got.method, 'ping');
  assert.strictEqual(body.home, HOME);
  assert.strictEqual(body.sb, 'bwrap');
  assert.ok(fs.statSync(HOME).isDirectory(), 'private home created');
  const argv = JSON.parse(fs.readFileSync(LOG, 'utf8'));
  assert.deepStrictEqual(argv.slice(argv.indexOf('--') + 1), [process.execPath, SERVER]);
  h.stopAll();
  await next((x) => x.t === 'mcp_exit');
});

test('a broken sandbox refuses to start MCP servers', async () => {
  const { h, sent, next } = host({ kind: 'broken' });
  h.start({ id: 's2', command: process.execPath, args: [SERVER] });
  const m = await next((x) => x.t === 'mcp_exit');
  assert.match(m.error, /sandbox is not working/);
  assert.strictEqual(h.procs.size, 0);
  assert.strictEqual(sent.filter((x) => x.t === 'mcp_msg').length, 0);
});

test.after(() => {
  // Kill every server even when an assertion failed mid-test, so the run always ends.
  for (const h of hosts) for (const p of h.procs.values()) { try { p.child.kill('SIGKILL'); } catch { /* gone */ } }
  fs.rmSync(TMP, { recursive: true, force: true });
});
