'use strict';
// `teknik-core` with no arguments in a real pty (stdin a pipe) opens the full-screen dashboard. A fake engine:
// recorded service calls, a fake model server (/v1/models) and a fake Teknik Core for memory and chat history.
// Walks every section and runs one action in each that has one.
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { runPty } = require('./tui-pty-helpers');

const ENGINE = path.join(__dirname, '..', 'node', 'teknik-engine.js');
const SHOTS = process.env.TEKNIK_TUI_SHOTS;
let tmp; let swap; let core; const coreCalls = []; let mems; let history;

test.before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-dash-'));
  swap = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(req.url.startsWith('/running') ? '{"running":[]}' : '{"data":[]}'); });
  await new Promise((r) => swap.listen(0, '127.0.0.1', r));
  mems = [{ id: 1, text: 'Likes teal', created_at: '2026-12-01' }, { id: 2, text: 'Lives in Lisbon', created_at: '2026-12-02' }];
  history = { recent: 0, summarize: false };
  core = http.createServer(async (req, res) => {
    let body = ''; for await (const c of req) body += c;
    coreCalls.push(`${req.method} ${req.url} ${req.headers.authorization}`);
    const send = (code, o) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    const b = body ? JSON.parse(body) : {};
    if (req.url === '/api/memories/overview') return send(200, { memories: mems, projects: [{ id: 'p', name: 'Garden', instructions: 'Answer in metric' }], crew: [{ id: 1, name: 'Ada', notes: ['short answers'] }] });
    if (req.url.startsWith('/api/memories') && req.method === 'GET') return send(200, { data: mems });
    if (req.url === '/api/memories' && req.method === 'POST') { const m = { id: 3, text: b.text }; mems.unshift(m); return send(201, m); }
    let m = req.url.match(/^\/api\/memories\/(\d+)$/);
    if (m && req.method === 'PATCH') { const x = mems.find((y) => y.id === Number(m[1])); x.text = b.text; return send(200, x); }
    if (m && req.method === 'DELETE') { mems = mems.filter((y) => y.id !== Number(m[1])); return send(200, { deleted: true }); }
    if (req.url === '/api/settings' && req.method === 'GET') return send(200, { history });
    if (req.url === '/api/settings' && req.method === 'PATCH') { history = { ...history, ...b.history }; return send(200, { history }); }
    send(404, { error: { message: 'no' } });
  });
  await new Promise((r) => core.listen(0, '127.0.0.1', r));
});
test.after(() => { swap.close(); core.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

function env() {
  const home = path.join(tmp, 'home'); const cfg = path.join(tmp, 'cfg'); const models = path.join(tmp, 'models');
  fs.mkdirSync(path.join(home, 'llama.cpp'), { recursive: true }); fs.writeFileSync(path.join(home, 'llama.cpp', 'llama-server'), '');
  fs.mkdirSync(path.join(models, 'qwen3-8b-test'), { recursive: true }); fs.mkdirSync(cfg, { recursive: true });
  // A model already on disk (a sparse file: real size, no disk use); rescan adopts it.
  const f = path.join(models, 'gpt-oss-20b-MXFP4.gguf'); if (!fs.existsSync(f)) { fs.closeSync(fs.openSync(f, 'w')); fs.truncateSync(f, 12110000000); }
  fs.mkdirSync(path.join(tmp, 'journal'), { recursive: true }); fs.writeFileSync(path.join(tmp, 'journal', 'engine.log'), 'engine started\nlinked to the Core\n');
  fs.writeFileSync(path.join(cfg, 'engine.json'), JSON.stringify({ name: 'den-pc', core: `http://127.0.0.1:${core.address().port}`, coreApiKey: 'tk_testkey_123456', backend: `http://127.0.0.1:${swap.address().port}` }));
  return { TEKNIK_HOME: home, TEKNIK_CONFIG_DIR: cfg, TEKNIK_ENGINE_CONFIG: path.join(cfg, 'engine.json'), TEKNIK_MODELS_DIR: models, TEKNIK_FAKE_VRAM_GB: '16', TEKNIK_FAKE_FREE_DISK_GB: '400',
    TEKNIK_FAKE_SERVICES: path.join(tmp, 'services.log'), TEKNIK_FAKE_JOURNAL_DIR: path.join(tmp, 'journal'), TEKNIK_HEALTH_TIMEOUT_MS: '3000', TEKNIK_NO_SHARED_FOLDERS: '1', INVOCATION_ID: '' };
}

test('teknik-core with no arguments opens the dashboard; every section works and runs its shared actions', async () => {
  const e = env(); // INVOCATION_ID is '' (this test may itself run under systemd)
  const p = runPty([process.execPath, ENGINE], { dir: tmp, env: e, cols: 120, rows: 34 });
  const shot = (n) => { if (SHOTS) { fs.mkdirSync(SHOTS, { recursive: true }); fs.writeFileSync(path.join(SHOTS, `${n}.txt`), p.screen()); try { fs.copyFileSync(`${p.frames}.ansi`, path.join(SHOTS, `${n}.ansi`)); } catch { /* none */ } } };
  try {
    let s = await p.waitFor('Model server');
    for (const sec of ['Home', 'Models', 'Memory', 'Context', 'Connections', 'Logs', 'Health', 'Settings']) assert.match(s, new RegExp(`\\b${sec}\\b`), `${sec} in the menu`);
    await p.waitFor(/Model server\s+running/); shot('dash-home');
    // Home: restart (shared op swap.restart)
    await p.press('enter', 'r'); await p.waitFor('Restarted');
    assert.match(fs.readFileSync(e.TEKNIK_FAKE_SERVICES, 'utf8'), /restart/);
    // Models: the adopted gpt-oss, give it the Quick role
    await p.press('esc', 'down', 'enter');
    s = await p.waitFor('gpt-oss 20B'); shot('dash-models');
    assert.match(s, /12\.1 GB/);
    await p.press('enter'); await p.waitFor('Give gpt-oss 20B a role');
    await p.press('down', 'down', 'enter');
    await p.waitFor('is now the Quick model');
    s = await p.waitFor(/Quick gpt-oss-20b/);
    // Memory: list, add, edit, forget, overview
    await p.press('esc', 'down', 'enter');
    await p.waitFor('Likes teal'); shot('dash-memory');
    await p.press('a'); await p.waitFor('Something Teknik should remember');
    await p.press('B', 'i', 'k', 'e', 's', ' ', 't', 'o', ' ', 'w', 'o', 'r', 'k', 'enter');
    await p.waitFor('Bikes to work');
    await p.press('home', 'e'); await p.waitFor('Edit memory');
    await p.press('!', 'enter'); await p.waitFor('Bikes to work!');
    await p.press('down', 'd'); await p.waitFor('Forget this?'); await p.press('y');
    await p.waitFor('Forgotten');
    assert.ok(!mems.some((m) => m.text === 'Likes teal'), 'forgotten in the Core');
    await p.press('v'); s = await p.waitFor('Project instructions'); assert.match(s, /Garden: Answer in metric/); assert.match(s, /Ada: short answers/);
    assert.ok(coreCalls.every((c) => c.endsWith('Bearer tk_testkey_123456')), 'memory calls use the saved API key');
    // Context: change the history policy, see the GPU estimate
    await p.press('esc', 'down', 'enter');
    // Both parts load on their own (models from this computer, chat history from Core): wait for both.
    s = await p.waitFor(/^(?=[\s\S]*GPU memory)(?=[\s\S]*Every message is sent word for word)/); shot('dash-context');
    assert.match(s, /gpt-oss 20B\s+ctx \d+/); assert.match(s, /Every message is sent word for word/);
    await p.press('h'); await p.waitFor('How many of the newest messages');
    await p.press('backspace', '2', '0', 'enter'); await p.waitFor('Summarize them with the Quick model');
    await p.press('y'); await p.waitFor('The newest 20 messages word for word; older ones summarized');
    assert.deepEqual(history, { recent: 20, summarize: true });
    // Context: change ctx and KV cache with a preview, then a safe restart
    await p.press('enter'); await p.waitFor('Context for gpt-oss 20B');
    for (let i = 0; i < 8; i++) await p.press('backspace');
    await p.press('1', '6', '3', '8', '4', 'enter');
    await p.waitFor('KV cache'); await p.press('down', 'enter');
    await p.waitFor('Flash attention'); await p.press('down', 'enter');
    await p.waitFor('Save and restart?'); shot('dash-context-confirm');
    await p.press('y'); await p.waitFor('The model server restarted.');
    const store = JSON.parse(fs.readFileSync(path.join(e.TEKNIK_MODELS_DIR, 'teknik-models.json'), 'utf8'));
    assert.equal(store.models['gpt-oss-20b'].tuning.ctx, 16384); assert.equal(store.models['gpt-oss-20b'].tuning.kvCache, 'q8_0'); assert.equal(store.models['gpt-oss-20b'].tuning.flashAttn, 'on');
    assert.match(fs.readFileSync(path.join(e.TEKNIK_CONFIG_DIR, 'llama-swap.yaml'), 'utf8'), /-c 16384 -ctk q8_0 -ctv q8_0 -fa on/);
    // Connections, Logs, Health
    await p.press('esc', 'down', 'enter'); s = await p.waitFor('API key'); assert.match(s, /127\.0\.0\.1/);
    await p.press('esc', 'down', 'enter'); await p.waitFor('linked to the Core'); shot('dash-logs');
    await p.press('esc', 'down', 'enter'); s = await p.waitFor(/OK|CHECK|FIX/); shot('dash-health');
    // Settings: change the name (shared op settings.set)
    await p.press('esc', 'down', 'enter'); await p.waitFor('Name for this computer'); shot('dash-settings');
    await p.press('enter'); await p.waitFor('Enter OK');
    for (let i = 0; i < 6; i++) await p.press('backspace');
    await p.press('s', 't', 'u', 'd', 'i', 'o', 'enter'); await p.waitFor('Saved');
    assert.equal(JSON.parse(fs.readFileSync(e.TEKNIK_ENGINE_CONFIG, 'utf8')).name, 'studio');
    await p.press('esc', 'q');
    assert.equal(await p.exited, 0);
    assert.ok(p.output.lastIndexOf('\x1b[?1049l') > p.output.lastIndexOf('\x1b[?1049h'), 'terminal given back');
  } finally { p.kill(); }
});

test('under a service manager (INVOCATION_ID) or without a terminal, no arguments still starts the connector', async () => {
  const e = env(); e.INVOCATION_ID = 'abc';
  const p = runPty([process.execPath, ENGINE], { dir: tmp, env: { ...e, TEKNIK_ENGINE_TOKEN: '' } });
  try {
    const code = await Promise.race([p.exited, new Promise((r) => setTimeout(() => r('running'), 4000))]);
    assert.ok(!fs.existsSync(p.frames), 'no dashboard drawn');
    assert.ok(code === 'running' || /token|Pair/i.test(p.output), p.output.slice(-300));
  } finally { p.kill(); }
});
