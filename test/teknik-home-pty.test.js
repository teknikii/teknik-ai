'use strict';
// `teknik` with no arguments (WP-T3): the full-screen home in a real pseudo terminal (test/tui-pty-helpers.js).
// Own AI against the mock provider (app/dev/mock-providers.js): recent chats, running an entry (ask), `:` for any
// command line. A Core profile against a small fake Core: the approvals count on the menu and deciding one from the
// home. Without a terminal, plain `teknik` prints help as before.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');
const { spawn } = require('child_process');
const { Readable } = require('stream');
const { runPty } = require('./tui-pty-helpers');

const ROOT = path.join(__dirname, '..');
const BIN = path.join(ROOT, 'packages', 'cli', 'bin', 'teknik.js');
const router = require('../packages/cli/router');
const home = require('../packages/cli/home');

const hasScript = (() => { try { return require('child_process').spawnSync('script', ['--version']).status === 0; } catch { return false; } })();
const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-home-'));
test.after(() => fs.rmSync(SCRATCH, { recursive: true, force: true }));
let n = 0;
const dirFor = () => { const d = path.join(SCRATCH, String(++n)); fs.mkdirSync(d, { recursive: true }); return d; };
const envFor = (d, extra = {}) => ({ TEKNIK_CONFIG_DIR: path.join(d, 'cfg'), TEKNIK_HOME: path.join(d, 'home'), NO_COLOR: '1', TEKNIK_PROFILE: '', TEKNIK_CORE: '', TEKNIK_API_KEY: '', ...extra });
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function sink() { const s = { text: '', isTTY: false, write(c) { s.text += c; return true; } }; return s; }
function cleanEnv(extra) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^TEKNIK_/.test(k)) env[k] = v;
  return { ...env, ...extra };
}

let mock; let P;
test.before(async () => {
  const port = await freePort();
  mock = spawn(process.execPath, [path.join(ROOT, 'app/dev/mock-providers.js'), String(port)], { stdio: 'ignore' });
  P = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 50; i++) { try { await fetch(`${P}/_requests`); break; } catch { await sleep(100); } }
});
test.after(() => { if (mock) mock.kill(); });

test('without a terminal, plain teknik prints help (and --json lists the commands)', async () => {
  const d = dirFor();
  const out = sink();
  const code = await router.main([], { env: cleanEnv(envFor(d)), stdout: out, stderr: sink(), interactive: false, stdin: Readable.from([]) });
  assert.equal(code, 0);
  assert.match(out.text, /Usage: teknik <command>/);
  const j = sink();
  assert.equal(await router.main(['--json'], { env: cleanEnv(envFor(d)), stdout: j, stderr: sink(), stdin: Readable.from([]) }), 0);
  assert.ok(JSON.parse(j.text).commands.includes('teknik chat'));
  // A terminal that asks for no full-screen UI also gets help.
  assert.equal(home.canHome({ stdout: { isTTY: true } }, { TEKNIK_NO_TUI: '1' }), false);
  assert.equal(home.canHome({ stdout: { isTTY: false } }, {}), false);
});

test('home: the plan\'s sections, and every entry runs a real teknik command', () => {
  const commands = router.loadCommands();
  const secs = home.sectionList(commands, {});
  const titles = secs.map((s) => s.title);
  for (const t of ['Chats', 'Code', 'Crew', 'Approvals', 'Projects', 'Memory', 'Schedules', 'Images', 'Computers', 'This computer', 'Settings', 'Sync and backup']) {
    assert.ok(titles.includes(t), `section ${t} (plan section 5.1)`);
  }
  for (const s of secs) {
    assert.ok(s.title.length <= 17, `${s.title} fits the menu`);
    assert.doesNotMatch(`${s.title} ${s.desc}`, /[\u2014\u2013]|\p{Extended_Pictographic}/u);
    for (const it of s.items) {
      if (it.heading || it.native) continue;
      assert.ok(commands.has(it.argv[0]), `${s.id} > ${it.label}: teknik ${it.argv[0]} is not a command`);
      assert.ok(!commands.get(it.argv[0]).hidden, `${it.label} runs a hidden command`);
    }
  }
  // Entries for a command this version does not have are left out, not shown broken.
  const fewer = new Map([...commands].filter(([k]) => k !== 'crew'));
  assert.ok(!home.sectionList(fewer, {}).flatMap((s) => s.items).some((it) => it.argv && it.argv[0] === 'crew'));
  assert.deepEqual(home.splitWords(`chats search "two words" 'x y' z`), ['chats', 'search', 'two words', 'x y', 'z']);
});

test('home (own AI): recent chats, run an entry, `:` runs any command, q leaves', { skip: !hasScript && 'needs util-linux script' }, async () => {
  const d = dirFor();
  const env = envFor(d);
  const setup = require('child_process').spawnSync(process.execPath, [BIN, 'setup', '--own-ai', '--preset', 'ollama', '--base-url', `${P}/v1`, '--model', 'mock-llama', '--profile', 'mine', '--json'], { env: cleanEnv(env), encoding: 'utf8' });
  assert.equal(setup.status, 0, setup.stderr);
  const first = require('child_process').spawnSync(process.execPath, [BIN, 'ask', 'an earlier question'], { env: cleanEnv(env), encoding: 'utf8' });
  assert.equal(first.status, 0, first.stderr);

  const p = runPty([process.execPath, BIN], { dir: d, cols: 100, rows: 30, env });
  try {
    let s = await p.waitFor('an earlier question');
    assert.match(s, /Teknik +mine: your own AI \(mock-llama\)/);
    assert.match(s, /Recent/);
    assert.match(s, /needs a Teknik Core/, 'Core-only entries say so for own AI');
    fs.writeFileSync(path.join(SCRATCH, 'home-100x30.txt'), s);
    // Chats > Ask one question: the answer streams in the terminal, Enter brings the home back.
    await p.press('enter', 'down', 'down', 'down');
    await p.waitFor('> Ask one question');
    await p.press('enter');
    await p.waitFor('Ask Teknik');
    await p.press(...'hi from home', 'enter');
    for (let i = 0; i < 150 && !/Press Enter to go back to Teknik/.test(p.output); i++) await sleep(100);
    assert.match(p.output, /\$ teknik ask "hi from home"/);
    assert.match(p.output, /You said: hi from home/);
    await p.press('enter');
    s = await p.waitFor(/hi from home +[0-9a-f]{8}/);
    // `:` runs any command line (here memory, which works without a Core now).
    await p.press(':');
    await p.waitFor('Run a teknik command');
    await p.press(...'memory add teal is nice', 'enter');
    for (let i = 0; i < 100 && !/Saved memory/.test(p.output); i++) await sleep(100);
    assert.match(p.output, /Saved memory 1\./);
    await p.press('enter');
    await p.waitFor('Up/Down move');
    // Every section opens from the menu.
    await p.press('esc');
    for (const t of ['Code', 'Crew', 'Approvals', 'Projects', 'Memory', 'Schedules', 'Images', 'Voice and web', 'Computers', 'This computer', 'Tools, connectors', 'Settings', 'Sync and backup', 'Server']) {
      await p.press('down');
      await p.waitFor(new RegExp(`\\| ${t.replace(/[,]/g, '.')}\\n`));
    }
    await p.press('q');
    assert.equal(await p.exited, 0);
  } finally { p.kill(); }
});

test('home (Core): approvals count on the menu, decide one from the home', { skip: !hasScript && 'needs util-linux script' }, async () => {
  const d = dirFor();
  const decided = [];
  let waiting = [{ id: 'conv:c1:call1', kind: 'conversation', tool: 'pc_shell', title: 'Clean the build folder', arguments: { command: 'rm -rf build' }, decisions: ['once', 'always', 'refuse'], created_at: new Date().toISOString() }];
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const send = (code, j) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(j)); };
      if (req.headers.authorization !== 'Bearer tk_test') return send(401, { error: { message: 'no', type: 'unauthorized' } });
      const u = new URL(req.url, 'http://x');
      if (req.method === 'GET' && u.pathname === '/api/approvals') return send(200, { data: waiting });
      if (req.method === 'GET' && u.pathname === '/api/conversations') return send(200, { data: [{ id: '11111111-2222-3333-4444-555555555555', title: 'From the Core', updated_at: new Date().toISOString() }] });
      const m = u.pathname.match(/^\/api\/approvals\/([^/]+)\/decide$/);
      if (req.method === 'POST' && m) {
        const b = JSON.parse(body || '{}');
        decided.push({ id: decodeURIComponent(m[1]), decision: b.decision });
        waiting = [];
        return send(200, { decision: b.decision, status: 'allowed' });
      }
      return send(404, { error: { message: `no route ${req.method} ${u.pathname}`, type: 'not_found' } });
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const core = `http://127.0.0.1:${srv.address().port}`;
  const p = runPty([process.execPath, BIN], { dir: d, cols: 100, rows: 30, env: envFor(d, { TEKNIK_CORE: core, TEKNIK_API_KEY: 'tk_test' }) });
  try {
    let s = await p.waitFor('Approvals 1');
    assert.match(s, /1 waiting for your OK/);
    assert.match(s, /From the Core/);
    await p.press('down', 'down', 'down');
    await p.press('enter');
    s = await p.waitFor('> #1 pc_shell');
    assert.match(s, /Clean the build folder/);
    await p.press('enter');
    await p.waitFor('Teknik wants to use pc_shell');
    await p.press('enter'); // Allow once
    await p.waitFor('Allowed pc_shell');
    assert.deepEqual(decided, [{ id: 'conv:c1:call1', decision: 'once' }]);
    for (let i = 0; i < 100 && /Approvals 1/.test(p.screen()); i++) await sleep(50);
    assert.ok(!/Approvals 1/.test(p.screen()), 'the count goes away once decided');
    await p.press('q');
    assert.equal(await p.exited, 0);
  } finally { p.kill(); srv.close(); }
});
