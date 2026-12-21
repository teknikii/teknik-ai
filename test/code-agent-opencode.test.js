'use strict';
// The Code view's agent (desktop/code/src/agent) against REAL OpenCode, the way the desktop app runs it:
// `opencode serve --stdio --hostname 127.0.0.1 --port 0` in the project folder, a random password, the config from
// agent/config.js in OPENCODE_CONFIG_CONTENT and the key in the environment only. The client and the event reducer
// are the panel's own (agent/client.js, agent/model.js); the model is test/cli-mock-model.js.
//
// One session: "create hello.js ... and run node hello.js" writes the file, asks before the shell command (Build mode
// asks before commands), runs it once allowed, then a follow-up edits the same file in the same session (it
// continues, it does not start over). The stored messages read back as the same transcript.
//
// Skips unless OpenCode is installed: TEKNIK_OPENCODE_BIN, or `opencode` on the PATH (the nightly workflow).
// RECORD_AGENT_FIXTURE=<file> also writes the raw event stream for test/code-agent-panel.test.js's fake server
// (test/fixtures/opencode-agent-2.6.4.json; folder and home are replaced by __DIR__ and __HOME__).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const { pathToFileURL } = require('url');

const ROOT = path.join(__dirname, '..');
const SRC = path.join(ROOT, 'desktop', 'code', 'src', 'agent');
const ESBUILD = path.join(ROOT, 'desktop', 'node_modules', 'esbuild');

function findOpencode() {
  if (process.env.TEKNIK_OPENCODE_BIN) return fs.existsSync(process.env.TEKNIK_OPENCODE_BIN) ? process.env.TEKNIK_OPENCODE_BIN : null;
  const r = spawnSync(process.platform === 'win32' ? 'where' : 'which', ['opencode'], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout.split(/\r?\n/)[0].trim() || null : null;
}
const OC = findOpencode();
const skip = !OC ? 'OpenCode is not installed (set TEKNIK_OPENCODE_BIN)' : !fs.existsSync(ESBUILD) ? 'desktop/node_modules is missing' : false;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms, what) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(100);
  }
}

test('the Code view agent runs a real OpenCode session: write, ask, shell, follow-up edit', { skip, timeout: 240000 }, async () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-agent-bundle-'));
  await require(ESBUILD).build({
    entryPoints: { client: path.join(SRC, 'client.js'), model: path.join(SRC, 'model.js'), config: path.join(SRC, 'config.js') },
    bundle: true, format: 'esm', platform: 'node', outdir: out, outExtension: { '.js': '.mjs' }, logLevel: 'error',
  });
  const M = {};
  for (const n of ['client', 'model', 'config']) M[n] = await import(pathToFileURL(path.join(out, `${n}.mjs`)).href);

  const mock = await require('./cli-mock-model').start(0);
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-agent-')));
  const home = path.join(tmp, 'home'); const dir = path.join(tmp, 'proj');
  fs.mkdirSync(home); fs.mkdirSync(dir);
  const built = M.config.agentConfig({ mode: 'own', kind: 'openai', baseUrl: `${mock.base}/v1`, apiKey: 'sk-test-only', model: 'mock-coder', name: 'Mock' });
  assert.ok(!JSON.stringify(built.config).includes('sk-test-only'), 'the key is never in the config');
  const password = crypto.randomBytes(24).toString('base64url');
  const env = { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, '.config'), XDG_DATA_HOME: path.join(home, '.local', 'share'),
    XDG_STATE_HOME: path.join(home, '.local', 'state'), XDG_CACHE_HOME: path.join(home, '.cache'),
    OPENCODE_CONFIG_CONTENT: JSON.stringify(built.config), OPENCODE_PASSWORD: password, ...built.env };
  delete env.OPENCODE_SERVER_PASSWORD;
  const srv = spawn(OC, ['serve', '--stdio', '--hostname', '127.0.0.1', '--port', '0'], { cwd: dir, env, stdio: ['pipe', 'pipe', 'pipe'] });
  let errText = ''; srv.stderr.on('data', (d) => { errText = (errText + d).slice(-8000); });
  const ac = new AbortController();
  try {
    const url = await new Promise((resolve, reject) => {
      let buf = '';
      const t = setTimeout(() => reject(new Error(`no address from opencode serve: ${errText}`)), 90000);
      srv.stdout.on('data', (d) => {
        buf += d; const nl = buf.indexOf('\n'); if (nl < 0) return;
        clearTimeout(t);
        try { resolve(JSON.parse(buf.slice(0, nl)).url); } catch (e) { reject(e); }
      });
      srv.on('exit', (c) => reject(new Error(`opencode serve ended (${c}): ${errText}`)));
    });
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/);
    // A wrong password is refused.
    const bad = await fetch(`${url}/api/session`, { headers: { authorization: `Basic ${btoa('opencode:nope')}` } });
    assert.strictEqual(bad.status, 401);

    const client = M.client.createClient({ url, password, directory: dir });
    const raw = [];
    let state = null;
    const pending = [];
    client.events({ signal: ac.signal, onEvent: (ev) => { raw.push(ev); if (state) M.model.applyEvent(state, ev); else pending.push(ev); } });
    await until(() => raw.some((e) => e.type === 'server.connected'), 20000, 'the event stream');
    const session = await client.createSession({ agent: M.config.AGENTS.build });
    state = M.model.emptyState(session.id);
    for (const ev of pending) M.model.applyEvent(state, ev);

    // Turn 1: a new file, then a command, which asks first.
    await client.prompt(session.id, 'create hello.js with console.log(1) and run node hello.js');
    const perm = await until(() => state.items.find((i) => i.kind === 'permission' && !i.decision), 90000, 'the permission request');
    assert.strictEqual(perm.action, 'shell');
    assert.deepStrictEqual(perm.resources, ['node hello.js']);
    assert.strictEqual(fs.readFileSync(path.join(dir, 'hello.js'), 'utf8'), 'console.log(1)\n', 'the write already happened, in the real folder');
    const write = state.items.find((i) => i.kind === 'tool' && i.name === 'write');
    assert.strictEqual(write.status, 'ok');
    assert.deepStrictEqual(M.model.changedFiles(write), ['hello.js']);
    assert.strictEqual(M.model.toolDiffs(write)[0].lines[0].text, 'console.log(1)');
    await client.reply(session.id, perm.id, 'once');
    await until(() => !state.busy && state.items.some((i) => i.kind === 'text' && i.done && /Created hello\.js/.test(i.text)), 90000, 'the end of turn 1');
    const shell = state.items.find((i) => i.kind === 'tool' && i.name === 'shell');
    assert.strictEqual(shell.status, 'ok');
    assert.strictEqual(shell.output.trim(), '1');
    assert.strictEqual(shell.exit, 0);
    assert.ok(shell.shellID, 'the shell call names its shell, for live output');
    const live = await client.shellOutput(shell.shellID, 0);
    assert.strictEqual(live.output, '1\n');
    assert.strictEqual(state.items.find((i) => i.kind === 'permission').decision, 'once');

    // Turn 2: a follow-up in the same session edits the file (no rewrite of the earlier answer).
    const before = state.items.length;
    await client.prompt(session.id, 'change 1 to 2 in hello.js');
    await until(() => !state.busy && state.items.slice(before).some((i) => i.kind === 'text' && i.done && /Changed 1 to 2/.test(i.text)), 90000, 'the end of turn 2');
    assert.strictEqual(fs.readFileSync(path.join(dir, 'hello.js'), 'utf8'), 'console.log(2)\n');
    const edit = state.items.find((i) => i.kind === 'tool' && i.name === 'edit');
    const diff = M.model.toolDiffs(edit)[0];
    assert.deepStrictEqual(diff.lines.filter((l) => l.type !== 'hunk' && l.type !== 'ctx').map((l) => `${l.type} ${l.text}`), ['del console.log(1)', 'add console.log(2)']);
    assert.deepStrictEqual(state.items.filter((i) => i.kind === 'user').map((i) => i.text), ['create hello.js with console.log(1) and run node hello.js', 'change 1 to 2 in hello.js']);
    assert.ok(state.items.slice(0, before).some((i) => i.kind === 'text' && /Created hello\.js/.test(i.text)), 'the first answer is still there');

    // Opening the session again shows the same conversation.
    const again = M.model.fromMessages(session.id, await client.messages(session.id));
    const shape = (s) => s.items.filter((i) => i.kind !== 'permission').map((i) => `${i.kind}:${i.kind === 'tool' ? `${i.name}:${i.status}` : i.text}`);
    assert.deepStrictEqual(shape(again), shape(state));
    const hist = M.model.historyMessages(state);
    assert.deepStrictEqual(hist.map((m) => m.role), ['user', 'assistant', 'tool', 'tool', 'assistant', 'user', 'assistant', 'tool', 'assistant']);
    assert.ok((await client.sessions()).some((s) => s.id === session.id));

    if (process.env.RECORD_AGENT_FIXTURE) {
      const sanitize = (s) => s.split(dir).join('__DIR__').split(home).join('__HOME__');
      const events = raw.filter((e) => e.type !== 'server.connected').map((e) => JSON.parse(sanitize(JSON.stringify(e))));
      const version = spawnSync(OC, ['--version'], { encoding: 'utf8', env }).stdout.trim();
      fs.writeFileSync(process.env.RECORD_AGENT_FIXTURE, JSON.stringify({
        recorded_with: version, session: JSON.parse(sanitize(JSON.stringify(session))),
        prompts: ['create hello.js with console.log(1) and run node hello.js', 'change 1 to 2 in hello.js'],
        events, messages: JSON.parse(sanitize(JSON.stringify(await client.messages(session.id)))),
        shell: { [shell.shellID]: live },
      }, null, 1) + '\n');
    }
  } finally {
    ac.abort();
    try { srv.stdin.end(); } catch { /* closed */ }
    const gone = await Promise.race([new Promise((r) => srv.on('exit', () => r(true))), sleep(8000).then(() => false)]);
    if (!gone) srv.kill('SIGKILL');
    mock.server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(out, { recursive: true, force: true });
  }
});
