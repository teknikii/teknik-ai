'use strict';
// The `teknik` command's account and admin areas (WP-T2c) against a real test Core on in-memory PGlite: images
// (with terminal previews), voice, web search and fetch, providers, API keys and device-link approvals, settings,
// security (password session), activity (with --watch), backups to every place the owner may pick (nothing chosen
// for them) and computers. A fake computer joins over the real node WebSocket; a fake SearXNG, a fake OpenAI-style
// provider and an in-memory WebDAV server stand in for the outside world. No live database is touched.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const zlib = require('zlib');
const crypto = require('crypto');
const { Readable } = require('stream');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-cli-admin-'));
process.env.TEKNIK_DB = 'pglite'; process.env.TEKNIK_PGLITE_DIR = 'memory://'; process.env.NODE_ENV = 'test';
process.env.TEKNIK_ENV_FILE = path.join(TMP, 'missing.env');
process.env.TEKNIK_FILES_DIR = path.join(TMP, 'files');
process.env.TEKNIK_SECRET_KEY = crypto.randomBytes(32).toString('base64');

const WebSocket = require('ws');
const { startWebDav } = require('./webdav-mock');
const { main } = require('../packages/cli/router');
const { Config } = require('../packages/cli/config');
const preview = require('../packages/cli/image-preview');
const backupCmd = require('../packages/cli/commands/backup');

let db; let auth; let tools; let cb; let core; let base; let key; let pc; let dav; let searx; let provider;
const PASSWORD = 'a long owner password 7';
const engine = { seen: [], admin: [], jobPolls: 0 };

function png(w, h, rgb = [0x50, 0x90, 0xd0]) {
  const crc = (buf) => { let c = ~0; for (const b of buf) { c ^= b; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); } return ~c >>> 0; };
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) raw.set(rgb, y * (w * 3 + 1) + 1 + x * 3); // filter 0 on every row
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
const MP3 = Buffer.from('ID3\x03\x00fake mp3 bytes for the test', 'latin1');

// ---------- the fake computer ----------
const OPS = ['models.list', 'models.assign', 'models.add', 'jobs.get', 'engine.status', 'logs.get', 'doctor.run', 'doctor.fix', 'bench.results',
  'autostart.get', 'autostart.set', 'engine.apply', 'bugreport.create', 'image.info', 'swap.restart'];
function adminResult(op, args) {
  switch (op) {
    case 'image.info': return { installed: true, file: 'Chroma1-HD-Q4_K_M.gguf', family: 'chroma' };
    case 'models.list': return { models: [{ id: 'qwen3-8b', name: 'Qwen3 8B', roles: ['main'], size: 5e9, present: true, fitLabel: 'fits' }], roles: { main: 'qwen3-8b' }, freeDisk: 1e11 };
    case 'models.assign': return { roles: { [args.role]: args.id } };
    case 'models.add': return { job: { id: 'job-1', status: 'running' }, model: 'new-model' };
    case 'jobs.get': engine.jobPolls++; return engine.jobPolls < 2 ? { status: 'running', progress: { done: 50, total: 100, bps: 10 } } : { status: 'done', result: { id: 'new-model' } };
    case 'engine.status': return { version: '0.9.0', gpu: { name: 'Test GPU' }, loaded: ['main'] };
    case 'logs.get': return { unit: args.unit, lines: ['line one', `asked for ${args.lines}`] };
    case 'doctor.run': return { status: 'warn', checks: [{ id: 'swap', title: 'Model server', status: 'ok' }, { id: 'disk', title: 'Disk space', status: 'warn', detail: 'low', autofix: true }] };
    case 'doctor.fix': return { fixed: args.id };
    case 'bench.results': return { at: '2026-12-20T00:00:00Z', results: [{ role: 'main', model: 'qwen3-8b', tokensPerSecond: 41.2, promptTokensPerSecond: 900, advice: '' }] };
    case 'autostart.get': return { on: false };
    case 'autostart.set': return { on: args.on };
    case 'engine.apply': return { ok: true };
    case 'swap.restart': return { ok: true };
    case 'bugreport.create': return { name: 'report.tar.gz', size: 4, base64: Buffer.from('GZIP').toString('base64') };
    default: return {};
  }
}
function startComputer(tok) {
  return new Promise((resolve) => {
    pc = new WebSocket(`${base.replace('http', 'ws')}/node/connect`, { headers: { authorization: `Bearer ${tok}` } });
    const send = (m) => pc.send(JSON.stringify(m));
    pc.on('open', () => {
      send({ t: 'hello', name: 'home-pc', version: '0.9.0', models: ['main', 'image', 'whisper', 'tts'], capabilities: { tools: [], sandbox: 'none', models_admin: true, admin_ops: OPS } });
      setTimeout(resolve, 150);
    });
    pc.on('message', (raw) => {
      const m = JSON.parse(raw);
      if (m.t === 'engine_admin') { engine.admin.push({ op: m.op, args: m.args }); send({ t: 'engine_admin_result', id: m.id, ok: true, result: adminResult(m.op, m.args) }); return; }
      if (m.t !== 'req') return;
      const body = Buffer.from(m.body || '', 'base64');
      engine.seen.push({ path: m.path, body, headers: m.headers });
      const reply = (status, type, data) => {
        send({ t: 'head', id: m.id, status, headers: { 'content-type': type } });
        send({ t: 'chunk', id: m.id, data: Buffer.from(data).toString('base64') }); send({ t: 'end', id: m.id });
      };
      if (m.path === '/v1/audio/transcriptions') return reply(200, 'application/json', JSON.stringify({ text: ' hello from the microphone ' }));
      if (m.path === '/v1/audio/speech') return reply(200, 'audio/mpeg', MP3);
      if (m.path.startsWith('/sdapi/v1/')) {
        const j = JSON.parse(body.toString('utf8'));
        const n = j.batch_size || 1;
        return reply(200, 'application/json', JSON.stringify({ images: Array.from({ length: n }, () => png(16, 12).toString('base64')), parameters: j, info: '' }));
      }
      return reply(404, 'application/json', '{}');
    });
  });
}

// ---------- running the command ----------
function dirsFor() {
  const d = fs.mkdtempSync(path.join(TMP, 'cli-'));
  return { config: path.join(d, 'config'), home: path.join(d, 'home'), root: d };
}
function cleanEnv(d, extra = {}) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^TEKNIK_/.test(k) && k !== 'NO_COLOR') env[k] = v;
  return { ...env, TEKNIK_CONFIG_DIR: d.config, TEKNIK_HOME: d.home, NO_COLOR: '1', TEKNIK_POLL_MS: '20', TEKNIK_IMAGE_PREVIEW: 'none', ...extra };
}
function sink(tty = false) { const s = { text: '', write(c) { s.text += c; return true; }, isTTY: tty }; return s; }
const D = dirsFor();
// Runs one command line against the test Core (one-off TEKNIK_CORE + TEKNIK_API_KEY unless env says otherwise).
async function run(argv, { env = {}, stdin = '', interactive = false, signal, d = D, k } = {}) {
  const stdout = sink(); const stderr = sink();
  const e = { TEKNIK_CORE: base, TEKNIK_API_KEY: k || key, ...env };
  for (const [kk, v] of Object.entries(e)) if (v === null) delete e[kk];
  const code = await main(argv, { env: cleanEnv(d, e), stdout, stderr, interactive, signal, stdin: Readable.from(stdin ? [Buffer.from(stdin)] : []) });
  let json = null; try { json = JSON.parse(stdout.text); } catch { /* not one json value */ }
  return { code, out: stdout.text, err: stderr.text, json };
}

test.before(async () => {
  // A fake SearXNG for web search.
  searx = http.createServer((req, res) => {
    const q = new URL(req.url, 'http://x').searchParams.get('q');
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ results: q === 'nothing' ? [] : [{ title: `About ${q}`, url: 'https://example.org/a', content: 'first snippet' }, { title: 'Second', url: 'https://example.org/b', content: 'two' }] }));
  });
  await new Promise((r) => searx.listen(0, '127.0.0.1', r));
  process.env.TEKNIK_SEARXNG_URL = `http://127.0.0.1:${searx.address().port}`;
  // A fake OpenAI-compatible provider: lists models with the right key.
  provider = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url.endsWith('/models') && req.headers.authorization === 'Bearer sk-test-9876') return res.end(JSON.stringify({ data: [{ id: 'model-a' }, { id: 'model-b' }] }));
    res.statusCode = 401; res.end(JSON.stringify({ error: { message: 'bad key' } }));
  });
  await new Promise((r) => provider.listen(0, '127.0.0.1', r));
  dav = await startWebDav();

  db = require('../core/db'); auth = require('../core/auth'); tools = require('../core/tools'); cb = require('../core/cloud-backup');
  await db.migrate();
  tools._setSearchOk(true);
  key = await auth.createApiKey('owner', 'test');
  await auth.setPassword('owner', PASSWORD);
  core = require('../core/server').createServer();
  await new Promise((r) => core.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${core.address().port}`;
  await startComputer(await auth.createNodeToken('home-pc'));
});
test.after(async () => {
  pc.close(); cb.stop();
  core.closeAllConnections?.(); core.close();
  searx.close(); provider.close(); await dav.stop();
  await db.pool.end();
  fs.rmSync(TMP, { recursive: true, force: true });
});

// ---------- profiles ----------

test('an own-AI profile gets exit 4 naming the feature; no profile at all is exit 3', async () => {
  const d = dirsFor();
  new Config(cleanEnv(d)).load().setProfile('mine', { kind: 'local', provider: { preset: 'custom', base_url: 'https://api.example.com/v1', model: 'm' } }, { provider_key: 'sk-x' });
  for (const argv of [['images'], ['say', 'hi'], ['listen', 'x.wav'], ['search', 'a'], ['fetch', 'https://example.org'], ['providers'], ['keys'], ['settings', 'permissions'], ['security'], ['activity'], ['backup'], ['computers']]) {
    const r = await run([...argv, '--json'], { d, env: { TEKNIK_CORE: null, TEKNIK_API_KEY: null } });
    assert.equal(r.code, 4, `${argv[0]}: ${r.out}`);
    assert.equal(r.json.error.type, 'needs_core');
  }
  const b = await run(['backup', '--json'], { d, env: { TEKNIK_CORE: null, TEKNIK_API_KEY: null } });
  assert.match(b.json.error.message, /teknik sync/, 'own-AI backups point at sync and export');
  // Instructions and the default model are kept on this computer for own AI (WP-T3).
  const own = await run(['settings', '--json'], { d, env: { TEKNIK_CORE: null, TEKNIK_API_KEY: null } });
  assert.equal(own.code, 0, own.out); assert.equal(own.json.instructions, '');
  // The terminal's own settings still work without a Core.
  const t = await run(['settings', 'terminal', 'color', 'never', '--json'], { d, env: { TEKNIK_CORE: null, TEKNIK_API_KEY: null } });
  assert.equal(t.code, 0); assert.equal(t.json.color, 'never');
  const none = await run(['images', '--json'], { d: dirsFor(), env: { TEKNIK_CORE: null, TEKNIK_API_KEY: null } });
  assert.equal(none.code, 3);
});

// ---------- images ----------

test('images: info, make (exact prompt, saved files), list, show, save, to-chat, delete', async () => {
  const info = await run(['images', 'info', '--json']);
  assert.equal(info.code, 0, info.out);
  assert.equal(info.json.available, true); assert.equal(info.json.engine, 'home-pc'); assert.equal(info.json.family, 'chroma');

  const out = path.join(TMP, 'pics');
  const prompt = 'a lighthouse at dusk, "quoted" & <raw>';
  const r = await run(['images', 'make', prompt, '--negative', 'blurry', '--size', '832x1216', '--steps', '20', '--seed', '42', '--n', '2', '-o', out, '--json']);
  assert.equal(r.code, 0, r.out + r.err);
  const sent = engine.seen.filter((s) => s.path === '/sdapi/v1/txt2img').at(-1);
  const body = JSON.parse(sent.body.toString('utf8'));
  assert.equal(body.prompt, prompt, 'the prompt reaches the model word for word');
  assert.deepEqual([body.negative_prompt, body.width, body.height, body.steps, body.seed, body.batch_size], ['blurry', 832, 1216, 20, 42, 2]);
  assert.equal(r.json.status, 'done');
  assert.equal(r.json.images.length, 2);
  for (const img of r.json.images) {
    assert.ok(img.file.startsWith(out));
    assert.ok(preview.isPng(fs.readFileSync(img.file)), 'the saved file is the picture');
  }
  assert.deepEqual(r.json.images.map((i) => i.seed), [42, 43]);
  // Saving again without --force refuses to overwrite.
  const again = await run(['images', 'save', r.json.images[0].id, r.json.images[0].file, '--json']);
  assert.equal(again.code, 2); assert.match(again.json.error.message, /already exists/);

  const human = await run(['images', 'make', 'a cat', '-o', out]);
  assert.equal(human.code, 0, human.err);
  assert.match(human.out, /^Saved .*teknik-image-.*\.png  \(seed \d+\)$/m, 'without a picture terminal the path is printed');
  assert.match(human.err, /Waiting in the queue|Making/);

  const list = await run(['images', '--json']);
  assert.equal(list.json.data.length, 3);
  const id = r.json.images[0].id;
  const show = await run(['images', 'show', id, '--json']);
  assert.equal(show.json.prompt, prompt);
  const showHuman = await run(['images', 'show', id]);
  assert.match(showHuman.out, /File\s+.*teknik-images/, 'no preview: saved to a file and the path printed');
  const saveTo = path.join(TMP, 'one.png');
  const save = await run(['images', 'save', id, saveTo, '--json']);
  assert.equal(save.json.file, saveTo); assert.ok(preview.isPng(fs.readFileSync(saveTo)));

  const chat = await run(['images', 'to-chat', id, '--json']);
  assert.equal(chat.code, 0);
  const conv = await db.query('SELECT title FROM conversations WHERE id = $1', [chat.json.conversation_id]);
  assert.match(conv.rows[0].title, /^Image: a lighthouse/);

  const noYes = await run(['images', 'delete', id, '--json']);
  assert.equal(noYes.code, 2, 'deleting without a terminal needs --yes'); assert.match(noYes.json.error.message, /--yes/);
  const del = await run(['images', 'delete', id, '--yes', '--json']);
  assert.equal(del.json.deleted, true);
  assert.equal((await run(['images', 'show', id, '--json'])).code, 1);
});

test('images: edit a picture on this computer (uploaded first), --no-wait and job', async () => {
  const src = path.join(TMP, 'src.png'); fs.writeFileSync(src, png(64, 48));
  const r = await run(['images', 'edit', src, 'make it night', '--strength', '0.4', '-o', path.join(TMP, 'edits'), '--json']);
  assert.equal(r.code, 0, r.out);
  const sent = engine.seen.filter((s) => s.path === '/sdapi/v1/img2img').at(-1);
  const body = JSON.parse(sent.body.toString('utf8'));
  assert.equal(body.prompt, 'make it night'); assert.equal(body.denoising_strength, 0.4);
  assert.equal(r.json.images[0].mode, 'edit');
  const nw = await run(['images', 'make', 'later', '--no-wait', '--json']);
  assert.ok(nw.json.job_id);
  let j;
  for (let i = 0; i < 100; i++) { j = await run(['images', 'job', nw.json.job_id, '--json']); if (j.json.status === 'done') break; await new Promise((x) => setTimeout(x, 20)); }
  assert.equal(j.json.status, 'done');
  const notPic = path.join(TMP, 'notes.txt'); fs.writeFileSync(notPic, 'x');
  assert.equal((await run(['images', 'edit', notPic, 'x', '--json'])).code, 2);
});

test('images are drawn in the terminal when it can (kitty), else the path is printed', async () => {
  const stdout = sink(true); const stderr = sink();
  const code = await main(['images', 'make', 'drawn', '-o', path.join(TMP, 'drawn')], { env: cleanEnv(D, { TEKNIK_CORE: base, TEKNIK_API_KEY: key, TEKNIK_IMAGE_PREVIEW: 'kitty' }), stdout, stderr, interactive: false, stdin: Readable.from([]) });
  assert.equal(code, 0, stderr.text);
  assert.match(stdout.text, /\x1b_Ga=T,f=100/, 'kitty graphics sequence');
  assert.match(stdout.text, /teknik-image-/, 'the file is still named');
});

test('image-preview: detection, kitty, iTerm2 and sixel encoders, PNG decoding', () => {
  const tty = { isTTY: true }; const pipe = { isTTY: false };
  assert.equal(preview.detect({ KITTY_WINDOW_ID: '1' }, tty), 'kitty');
  assert.equal(preview.detect({ TERM: 'xterm-ghostty' }, tty), 'kitty');
  assert.equal(preview.detect({ TERM_PROGRAM: 'iTerm.app' }, tty), 'iterm');
  assert.equal(preview.detect({ TERM_PROGRAM: 'WezTerm' }, tty), 'iterm');
  assert.equal(preview.detect({ TERM: 'foot' }, tty), 'sixel');
  assert.equal(preview.detect({ TERM: 'xterm-256color' }, tty), null, 'unknown terminal: print a path');
  assert.equal(preview.detect({ KITTY_WINDOW_ID: '1' }, pipe), null, 'not a terminal');
  assert.equal(preview.detect({ KITTY_WINDOW_ID: '1', TMUX: '/tmp/x' }, tty), null, 'tmux swallows the sequences');
  assert.equal(preview.detect({ KITTY_WINDOW_ID: '1', TEKNIK_IMAGE_PREVIEW: 'none' }, tty), null);
  assert.equal(preview.detect({ TEKNIK_IMAGE_PREVIEW: 'sixel' }, pipe), 'sixel', 'the override wins');

  const pic = png(20, 13, [255, 0, 0]);
  const dec = preview.decodePng(pic);
  assert.deepEqual([dec.width, dec.height], [20, 13]);
  assert.deepEqual([...dec.rgba.subarray(0, 4)], [255, 0, 0, 255]);
  const big = png(200, 150);
  const k = preview.kitty(Buffer.concat([big, crypto.randomBytes(9000)]));
  assert.match(k, /^\x1b_Ga=T,f=100,m=1;/); assert.match(k, /\x1b_Gm=0;[^\x1b]*\x1b\\\n$/, 'chunked, last chunk m=0');
  assert.match(preview.iterm(pic, 'a.png'), /^\x1b\]1337;File=name=YS5wbmc=;size=\d+;inline=1/);
  const s = preview.sixel(pic);
  assert.match(s, /^\x1bPq"1;1;20;13#0;2;0;0;0/);
  assert.match(s, /#180!20~/, 'pure red is colour 180, a run of 20 full columns');
  assert.ok(s.includes('#180;2;100;0;0') && s.includes('#215;2;100;100;100'), 'the 6x6x6 palette in percent');
  assert.ok(s.endsWith('\x1b\\\n'));
  const scaled = preview.sixel(png(1000, 10), { maxWidth: 100 });
  assert.match(scaled, /"1;1;100;1#/);
  assert.equal(preview.encode(Buffer.from('not a picture'), 'sixel'), null);
  assert.equal(preview.encode(Buffer.from('not a picture'), 'kitty'), null);
  const st = sink(true);
  assert.equal(preview.show(pic, { stream: st, env: { TERM: 'foot' } }), 'sixel'); assert.match(st.text, /^\x1bPq/);
  assert.equal(preview.show(pic, { stream: sink(true), env: { TERM: 'xterm' } }), null);
});

// ---------- voice ----------

test('listen turns an audio file into text; say saves speech to a file', async () => {
  const wav = path.join(TMP, 'hello.wav'); fs.writeFileSync(wav, Buffer.from('RIFF....WAVEfmt fake'));
  const r = await run(['listen', wav, '--json']);
  assert.equal(r.code, 0, r.out);
  assert.equal(r.json.text, 'hello from the microphone');
  const sent = engine.seen.filter((s) => s.path === '/v1/audio/transcriptions').at(-1);
  assert.match(sent.body.toString('latin1'), /filename="audio\.wav"[\s\S]*Content-Type: audio\/wav[\s\S]*RIFF\.\.\.\.WAVEfmt fake/);
  const fromStdin = await run(['listen', '-', '--type', 'audio/ogg'], { stdin: 'OggS fake' });
  assert.equal(fromStdin.out.trim(), 'hello from the microphone');
  assert.equal((await run(['listen', path.join(TMP, 'nope.wav'), '--json'])).code, 2);
  assert.equal((await run(['listen', '--json'])).code, 2);

  const mp3 = path.join(TMP, 'speech.mp3');
  const s = await run(['say', 'Read this aloud', '-o', mp3, '--voice', 'bf_emma', '--json']);
  assert.equal(s.code, 0, s.out);
  assert.equal(s.json.file, mp3); assert.equal(s.json.type, 'audio/mpeg');
  assert.deepEqual(fs.readFileSync(mp3), MP3);
  const tts = JSON.parse(engine.seen.filter((x) => x.path === '/v1/audio/speech').at(-1).body.toString('utf8'));
  assert.deepEqual([tts.input, tts.voice], ['Read this aloud', 'bf_emma']);
  const piped = await run(['say', '-o', path.join(TMP, 'piped.mp3')], { stdin: 'from stdin\n' });
  assert.equal(piped.code, 0); assert.match(piped.out, /Saved .*piped\.mp3/);
  assert.equal((await run(['say', '-o', mp3, 'again', '--json'])).code, 2, 'an existing file is not replaced without --force');
});

// ---------- web ----------

test('search and fetch run the Core web tools', async () => {
  const r = await run(['search', 'llama', 'vulkan', '--json']);
  assert.equal(r.code, 0, r.out);
  assert.equal(r.json.query, 'llama vulkan');
  assert.deepEqual(r.json.data[0], { title: 'About llama vulkan', url: 'https://example.org/a', snippet: 'first snippet' });
  const h = await run(['search', 'llama']);
  assert.match(h.out, /1\. About llama\n {3}https:\/\/example\.org\/a\n {3}first snippet/);
  assert.equal((await run(['search', 'nothing'])).out.trim(), 'No results.');
  assert.equal((await run(['search', '--json'])).code, 2);
  const f = await run(['fetch', 'http://127.0.0.1:1/private', '--json']);
  assert.equal(f.code, 1, 'the Core refuses private addresses'); assert.match(f.json.error.message, /Reading the page did not work/);
  assert.equal((await run(['fetch', 'example.org', '--json'])).code, 2);
});

// ---------- providers ----------

test('providers: presets, add (tested, key never shown), edit, test, models, roles, remove', async () => {
  const pre = await run(['providers', 'presets', '--json']);
  assert.ok(pre.json.data.length > 3);
  const url = `http://127.0.0.1:${provider.address().port}/v1`;
  const add = await run(['providers', 'add', '--base-url', url, '--kind', 'openai', '--name', 'Test AI', '--model', 'model-a', '--key-stdin', '--json'], { stdin: 'sk-test-9876\n' });
  assert.equal(add.code, 0, add.out + add.err);
  assert.equal(add.json.name, 'Test AI'); assert.equal(add.json.key_last4, '9876'); assert.equal(add.json.has_key, true);
  assert.equal(add.json.test.ok, true); assert.deepEqual(add.json.models, ['model-a', 'model-b']);
  assert.doesNotMatch(add.out, /sk-test-9876/, 'the key is never printed');
  const id = String(add.json.id);
  const list = await run(['providers']);
  assert.match(list.out, /Test AI\s+openai/); assert.match(list.out, /\.\.\.9876/);
  const ed = await run(['providers', 'edit', 'Test AI', '--model', 'model-b', '--enabled', 'off', '--json']);
  assert.equal(ed.json.default_model, 'model-b'); assert.equal(ed.json.enabled, false);
  assert.equal((await run(['providers', 'edit', id, '--json'])).code, 2, 'nothing to change');
  const t = await run(['providers', 'test', id, '--json']);
  assert.equal(t.json.ok, true);
  const bad = await run(['providers', 'test', '--base-url', url, '--key-stdin', '--json'], { stdin: 'sk-wrong' });
  assert.equal(bad.json.ok, false);
  assert.match((await run(['providers', 'test', '--base-url', url], { stdin: '' })).out, /does not work/);
  const m = await run(['providers', 'models', id, '--json']);
  assert.deepEqual(m.json.models, ['model-a', 'model-b']);
  const role = await run(['providers', 'role', 'coder', id, 'model-a', '--json']);
  assert.deepEqual(role.json.aliases.coder, { provider_id: Number(id), model: 'model-a' });
  const roles = await run(['providers', 'role', '--json']);
  assert.deepEqual(roles.json.data.find((x) => x.role === 'coder'), { role: 'coder', provider_id: Number(id), provider: 'Test AI', model: 'model-a' });
  assert.equal((await run(['providers', 'role', 'boss', id, '--json'])).code, 2);
  const clear = await run(['providers', 'role', 'coder', '--clear', '--json']);
  assert.equal(clear.json.aliases.coder, undefined);
  const noKey = await run(['providers', 'add', '--preset', 'openai', '--json']);
  assert.equal(noKey.code, 2, 'a preset that needs a key asks for --key-stdin without a terminal');
  assert.equal((await run(['providers', 'add', '--json'])).code, 2, 'nothing is picked for you');
  assert.equal((await run(['providers', 'remove', id, '--json'])).code, 2);
  assert.equal((await run(['providers', 'remove', id, '--yes', '--json'])).json.deleted, true);
  assert.equal((await run(['providers', 'show', id, '--json'])).code, 1);
});

// ---------- keys and device links ----------

test('keys: list, create (shown once), scoped keys cannot grow, revoke, scopes', async () => {
  const list = await run(['keys', '--json']);
  assert.ok(list.json.data.some((k) => k.name === 'test'));
  const c = await run(['keys', 'create', 'backup', 'script', '--scopes', 'conversations,files', '--json']);
  assert.equal(c.code, 0, c.out);
  assert.match(c.json.key, /^tk_/); assert.deepEqual(c.json.scopes, ['conversations', 'files']); assert.equal(c.json.name, 'backup script');
  const human = await run(['keys', 'create', 'another']);
  assert.match(human.out, /^tk_\S+\nKey \d+ "another" \(full access\)\. It is shown only now/);
  const grow = await run(['keys', 'create', 'more', '--scopes', 'admin', '--json'], { k: c.json.key });
  assert.equal(grow.code, 5, 'a scoped key gets 403 for /api/keys (admin scope)');
  const scopes = await run(['keys', 'scopes', '--json']);
  assert.ok(scopes.json.data.some((s) => s.scope === 'engines'));
  assert.equal((await run(['keys', 'revoke', String(c.json.id), '--json'])).code, 2);
  const rv = await run(['keys', 'revoke', String(c.json.id), '--yes', '--json']);
  assert.equal(rv.json.revoked, true);
  assert.equal((await run(['keys', '--json'], { k: c.json.key })).code, 5, 'the revoked key stops working');
  assert.equal((await run(['keys', 'create', '--json'])).code, 2);
});

test('keys: revoking the key a saved profile uses signs that profile out', async () => {
  const d = dirsFor();
  const own = await auth.createApiKey('owner', 'terminal');
  const kid = (await db.query('SELECT id FROM api_keys WHERE hash = $1', [auth.sha256(own)])).rows[0].id;
  new Config(cleanEnv(d)).load().setProfile('home', { kind: 'core', core: base, key_id: Number(kid) }, { api_key: own });
  const env = { TEKNIK_CORE: null, TEKNIK_API_KEY: null };
  const ls = await run(['keys'], { d, env });
  assert.match(ls.out, /terminal \(this terminal\)/);
  const r = await run(['keys', 'revoke', String(kid), '--yes', '--json'], { d, env });
  assert.equal(r.json.signed_out, true, r.out);
  assert.equal((await run(['keys', '--json'], { d, env })).code, 3, 'not signed in any more');
});

test('keys: device-link requests are listed and approved with a password session (never with the key alone)', async () => {
  const start = await (await fetch(`${base}/api/device/start`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'My laptop', client: 'cli', host: 'laptop', scopes: ['chat', 'files'] }) })).json();
  const direct = await fetch(`${base}/api/device/pending`, { headers: { authorization: `Bearer ${key}` } });
  assert.equal(direct.status, 403, 'the Core refuses keys here');
  const wrong = await run(['keys', 'links', '--password-stdin', '--json'], { stdin: 'not the password' });
  assert.equal(wrong.code, 5); assert.match(wrong.json.error.message, /Sign-in failed/);
  const links = await run(['keys', 'links', '--password-stdin', '--json'], { stdin: `${PASSWORD}\n` });
  assert.equal(links.code, 0, links.out);
  const l = links.json.data.find((x) => x.user_code === start.user_code);
  assert.ok(l); assert.deepEqual(l.scopes, ['chat', 'files']);
  const sessionsLeft = await db.query("SELECT count(*)::int AS n FROM sessions WHERE user_agent LIKE 'teknik-cli/%'");
  assert.equal(sessionsLeft.rows[0].n, 0, 'the password session is signed out after the command');
  const noYes = await run(['keys', 'approve', start.user_code, '--password-stdin', '--json'], { stdin: PASSWORD });
  assert.equal(noYes.code, 2);
  const ok = await run(['keys', 'approve', start.user_code, '--scopes', 'chat', '--password-stdin', '--yes', '--json'], { stdin: PASSWORD });
  assert.equal(ok.code, 0, ok.out);
  assert.deepEqual([ok.json.status, ok.json.scopes], ['approved', ['chat']]);
  const tok = await (await fetch(`${base}/api/device/token`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ device_code: start.device_code }) })).json();
  assert.match(tok.api_key, /^tk_/); assert.deepEqual(tok.scopes, ['chat']);
  const second = await (await fetch(`${base}/api/device/start`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Unknown', client: 'other' }) })).json();
  const deny = await run(['keys', 'deny', second.user_code, '--password-stdin', '--json'], { stdin: PASSWORD });
  assert.equal(deny.json.status, 'denied');
  assert.equal((await run(['keys', 'approve', 'ZZZZ-ZZZZ', '--password-stdin', '--yes', '--json'], { stdin: PASSWORD })).code, 1);
});

// ---------- settings ----------

test('settings: show, set, instructions from stdin, permissions, and the terminal\'s own settings', async () => {
  const s = await run(['settings', '--json']);
  assert.equal(s.json.default_model, 'main');
  assert.equal((await run(['settings', 'set', 'default-model', 'coder', '--json'])).json.default_model, 'coder');
  assert.equal((await run(['settings', 'set', 'history', '12', '--json'])).json.history.recent, 12);
  assert.equal((await run(['settings', 'set', 'summarize', 'on', '--json'])).json.history.summarize, true);
  assert.equal((await run(['settings', 'set', 'history', '2', '--json'])).code, 1, 'the Core refuses 1-3');
  assert.equal((await run(['settings', 'set', 'colour', 'red', '--json'])).code, 2);
  const ins = await run(['settings', 'set', 'instructions', '-', '--json'], { stdin: 'Answer briefly.\nUse metric units.\n' });
  assert.equal(ins.json.instructions, 'Answer briefly.\nUse metric units.');
  assert.equal((await run(['settings', 'instructions'])).out.trim(), 'Answer briefly.\nUse metric units.');
  assert.equal((await run(['settings', 'instructions', '--edit', '--json'])).code, 2, '--edit needs a terminal');
  const human = await run(['settings']);
  assert.match(human.out, /Chat history\s+the newest 12 messages word for word, older ones summarized/);
  const p0 = await run(['settings', 'permissions', '--json']);
  assert.deepEqual(p0.json.data.map((x) => x.runs), ['asks first', 'asks first']);
  const p1 = await run(['settings', 'permissions', 'allow', 'shell', '--json']);
  assert.equal(p1.json.data.find((x) => x.tool === 'pc_shell').runs, 'without asking');
  assert.deepEqual((await run(['settings', '--json'])).json.auto_approve, ['pc_shell']);
  await run(['settings', 'permissions', 'ask', 'pc_shell']);
  assert.deepEqual((await run(['settings', '--json'])).json.auto_approve, []);
  assert.equal((await run(['settings', 'permissions', 'allow', 'pc_read_file', '--json'])).code, 2);

  const d = dirsFor();
  const code = await run(['settings', 'code', '--opencode-version', 'v2.7.1', '--json'], { d });
  assert.equal(code.json.version, '2.7.1');
  assert.equal(JSON.parse(fs.readFileSync(path.join(d.config, 'cli.json'), 'utf8')).prefs.opencode.version, '2.7.1');
  assert.equal((await run(['settings', 'code', '--reset', '--json'], { d })).json.version, null);
  assert.equal((await run(['settings', 'code', '--opencode-version', 'nope', '--json'], { d })).code, 2);
  const term = await run(['settings', 'terminal', 'updates', 'off', 'update-url', 'https://updates.example.net/feed.json', '--json'], { d });
  assert.deepEqual(term.json.updates, { auto: false, url: 'https://updates.example.net/feed.json', env_url: null });
  assert.equal((await run(['settings', 'terminal', 'update-url', 'none', '--json'], { d })).json.updates.url, null);
});

// ---------- security ----------

test('security: status and sessions through a password session; two-step codes when it is on', async () => {
  const st = await run(['security', '--password-stdin', '--json'], { stdin: PASSWORD });
  assert.equal(st.code, 0, st.out);
  assert.equal(st.json.two_factor, false);
  assert.ok(st.json.sessions.some((x) => x.current), 'the command\'s own session is listed as current');
  assert.equal((await run(['security', '2fa', 'on', '--password-stdin', '--json'], { stdin: PASSWORD })).code, 2, 'turning it on needs a terminal');
  assert.equal((await run(['security', 'recovery-codes', '--password-stdin', '--yes', '--json'], { stdin: PASSWORD })).code, 1, 'no recovery codes while two-step sign-in is off');
  // A browser session to sign out from the terminal.
  const browser = await auth.createSession((await db.query("SELECT id FROM users WHERE name='owner'")).rows[0].id, 'Firefox test');
  const ss = await run(['security', 'sessions', '--password-stdin', '--json'], { stdin: PASSWORD });
  const fx = ss.json.data.find((x) => x.user_agent === 'Firefox test');
  assert.ok(fx);
  const rv = await run(['security', 'sessions', 'revoke', String(fx.id), '--password-stdin', '--yes', '--json'], { stdin: PASSWORD });
  assert.equal(rv.json.revoked, true);
  assert.equal((await db.query('SELECT 1 FROM sessions WHERE hash = $1', [auth.sha256(browser.secret)])).rowCount, 0);

  // Turn on TOTP the way the app does, then sign in from the terminal with a code.
  const user = { userId: (await db.query("SELECT id FROM users WHERE name='owner'")).rows[0].id, userName: 'owner' };
  const setup = await auth.totpSetup(user);
  const secretKey = auth.base32Decode(setup.secret);
  const conf = await auth.totpConfirm(user, auth.totpAt(secretKey, Date.now() - 30000), null);
  assert.ok(conf.ok);
  const noCode = await run(['security', '--password-stdin', '--json'], { stdin: PASSWORD });
  assert.equal(noCode.code, 2, 'the code is asked for: without a terminal, --code'); assert.match(noCode.json.error.message, /--code/);
  const withCode = await run(['security', '--password-stdin', '--code', auth.totpAt(secretKey, Date.now()), '--json'], { stdin: PASSWORD });
  assert.equal(withCode.code, 0, withCode.out);
  assert.equal(withCode.json.two_factor, true);
  const badCode = await run(['security', '--password-stdin', '--code', '000000', '--json'], { stdin: PASSWORD });
  assert.equal(badCode.code, 5);
  // Off again: sign in with a recovery code, confirm with the next authenticator code.
  const off = await run(['security', '2fa', 'off', '--password-stdin', '--recovery-code', conf.recovery_codes[0], '--confirm-code', auth.totpAt(secretKey, Date.now() + 30000), '--yes', '--json'], { stdin: PASSWORD });
  assert.equal(off.code, 0, off.out);
  assert.equal(off.json.disabled, true);
  const pk = await run(['security', 'passkeys', 'add', '--json'], { stdin: '' });
  assert.deepEqual([pk.json.action, pk.json.url, pk.json.opened], ['open_browser', `${base}/`, false]);
  const pks = await run(['security', 'passkeys', '--password-stdin', '--json'], { stdin: PASSWORD });
  assert.deepEqual(pks.json.data, []);
});

// ---------- activity ----------

test('activity: the log with filters, storage, cleanup of unused files', async () => {
  const log = await run(['activity', '--json']);
  assert.equal(log.code, 0, log.out);
  assert.ok(log.json.data.some((e) => e.action === 'key.create'));
  assert.equal(log.json.retention_days, 180);
  const only = await run(['activity', '--action', 'provider', '--json']);
  assert.ok(only.json.data.length && only.json.data.every((e) => e.action.startsWith('provider.')));
  const human = await run(['activity', '--action', 'key.revoke']);
  assert.match(human.out, /key\.revoke key:\d+ {2}by key:\d+/);
  const st = await run(['activity', 'storage', '--json']);
  assert.ok(st.json.used > 0 && st.json.quota > st.json.used);
  // An old upload nothing refers to.
  const up = await (await fetch(`${base}/api/files?name=old.txt`, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'text/plain' }, body: 'old' })).json();
  await db.query("UPDATE files SET created_at = now() - interval '40 days' WHERE id = $1", [up.id]);
  const dry = await run(['activity', 'cleanup', '--days', '30', '--json']);
  assert.equal(dry.json.dry_run, true); assert.ok(dry.json.files.some((f) => f.id === up.id));
  assert.equal((await run(['activity', 'cleanup', '--delete', '--json'])).code, 2, 'deleting asks');
  const del = await run(['activity', 'cleanup', '--delete', '--yes', '--json']);
  assert.ok(del.json.removed >= 1);
  assert.equal((await db.query('SELECT 1 FROM files WHERE id = $1', [up.id])).rowCount, 0);
});

test('activity --watch prints new events as they happen (one JSON line each) until stopped', async () => {
  const ctrl = new AbortController();
  const stdout = sink(); const stderr = sink();
  const p = main(['activity', '--watch', '--interval', '0.05', '--limit', '1', '--json'], { env: cleanEnv(D, { TEKNIK_CORE: base, TEKNIK_API_KEY: key }), stdout, stderr, interactive: false, signal: ctrl.signal, stdin: Readable.from([]) });
  await new Promise((r) => setTimeout(r, 150));
  await fetch(`${base}/api/keys`, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'watched key' }) });
  for (let i = 0; i < 100 && !/watched key/.test(stdout.text); i++) await new Promise((r) => setTimeout(r, 20));
  ctrl.abort();
  const code = await p;
  assert.equal(code, 0);
  const lines = stdout.text.trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(lines.length >= 3, stdout.text);
  assert.ok(lines.some((e) => e.action === 'key.create' && e.details && e.details.name === 'watched key'));
  assert.deepEqual(lines.at(-1), { watched: true, events: lines.length - 1 });
  const ids = lines.slice(0, -1).map((e) => Number(e.id));
  assert.deepEqual(ids, [...ids].sort((a, b) => a - b), 'oldest first, no repeats');
  assert.equal(new Set(ids).size, ids.length);
});

// ---------- backups ----------

test('backup: three equal places, nothing chosen; scripts must say where', async () => {
  assert.deepEqual(backupCmd.PLACES.map((p) => p.value), ['cloud', 'webdav', 'file']);
  const st = await run(['backup', '--json']);
  assert.deepEqual(st.json, { linked: false });
  assert.match((await run(['backup'])).out, /not set up.*teknik backup setup.*teknik backup export/s);
  const noTo = await run(['backup', 'setup', '--json']);
  assert.equal(noTo.code, 2); assert.match(noTo.json.error.message, /--to cloud, --to webdav or --to file/);
  // On a terminal: the three choices are listed with no default ("Choose 1-3:" with no [n]).
  const tty = await run(['backup', 'setup'], { interactive: true, stdin: '' });
  assert.match(tty.err, /1\. A Teknik Cloud server[\s\S]*2\. A WebDAV folder[\s\S]*3\. A file you keep/);
  assert.match(tty.err, /Choose 1-3: (?!\[)/);
  // The Teknik Cloud server list (from the app) is offered by name, plus any other address; nothing preselected.
  const servers = backupCmd.publicServers();
  assert.ok(Array.isArray(servers));
  const cloudTty = await run(['backup', 'setup', '--to', 'cloud'], { interactive: true, stdin: '' });
  assert.match(cloudTty.err, /Which Teknik Cloud server\?[\s\S]*Another Teknik Cloud server[\s\S]*Choose 1-\d+: (?!\[)/);
  // A Cloud server at any address: the Core tries the one typed and says why it failed.
  const cloud = await run(['backup', 'setup', '--to', 'cloud', '--url', 'http://127.0.0.1:1', '--username', 'me', '--secrets-stdin', '--json'], { stdin: 'a cloud password 1\ngarden passphrase\n' });
  assert.equal(cloud.code, 1); assert.ok(cloud.json.error.message);
  assert.deepEqual((await run(['backup', '--json'])).json, { linked: false });
});

test('backup: a WebDAV folder, schedule, back up now, list, restore; then unlink', async () => {
  const uid = (await db.query("SELECT id FROM users WHERE name='owner'")).rows[0].id;
  await db.query('INSERT INTO memories (user_id, text) VALUES ($1, $2)', [uid, 'Likes teal backups']);
  const missing = await run(['backup', 'setup', '--to', 'webdav', '--url', dav.folder, '--username', dav.user, '--json']);
  assert.equal(missing.code, 2, 'secrets are never read from the command line'); assert.match(missing.json.error.message, /--secrets-stdin/);
  const link = await run(['backup', 'setup', '--to', 'webdav', '--url', dav.folder, '--username', dav.user, '--secrets-stdin', '--json'], { stdin: `${dav.pass}\nwebdav passphrase 1\n` });
  assert.equal(link.code, 0, link.out);
  assert.deepEqual([link.json.linked, link.json.kind], [true, 'webdav']);
  const set = await run(['backup', 'set', '--schedule', 'daily', '--files', 'on', '--json']);
  assert.deepEqual([set.json.schedule, set.json.include_files, set.json.include_secrets], ['daily', true, false]);
  assert.equal((await run(['backup', 'set', '--json'])).code, 2);
  const now = await run(['backup', 'now', '--json']);
  assert.equal(now.code, 0, now.out); assert.ok(now.json.id);
  const list = await run(['backup', 'list', '--json']);
  assert.equal(list.json.data.length, 1);
  const human = await run(['backup']);
  assert.match(human.out, /Backups go to\s+WebDAV folder http/); assert.match(human.out, /Schedule\s+every day/);
  await db.query("DELETE FROM memories WHERE text = 'Likes teal backups'");
  assert.equal((await run(['backup', 'restore', list.json.data[0].id, '--yes', '--json'])).code, 2, 'the mode is never chosen for you');
  assert.equal((await run(['backup', 'restore', list.json.data[0].id, '--mode', 'merge', '--json'])).code, 2, 'restoring asks');
  const rs = await run(['backup', 'restore', list.json.data[0].id, '--mode', 'merge', '--yes', '--json']);
  assert.equal(rs.code, 0, rs.out); assert.equal(rs.json.mode, 'merge');
  assert.equal((await db.query("SELECT 1 FROM memories WHERE text = 'Likes teal backups'")).rowCount, 1);
  const del = await run(['backup', 'delete', list.json.data[0].id, '--yes', '--json']);
  assert.equal(del.json.deleted, true);
  const un = await run(['backup', 'unlink', '--yes', '--json']);
  assert.equal(un.code, 0);
  assert.deepEqual((await run(['backup', '--json'])).json, { linked: false });
});

test('backup: a file you keep, plain or encrypted, and import it back', async () => {
  const uid = (await db.query("SELECT id FROM users WHERE name='owner'")).rows[0].id;
  await db.query('INSERT INTO memories (user_id, text) VALUES ($1, $2)', [uid, 'File backup marker']);
  assert.equal((await run(['backup', 'export', path.join(TMP, 'x.json'), '--json'])).code, 2, 'encrypt or not is never chosen for you');
  const plain = await run(['backup', 'export', path.join(TMP, 'plain.json'), '--no-encrypt', '--json']);
  assert.equal(plain.code, 0, plain.out);
  assert.equal(plain.json.encrypted, false);
  assert.match(fs.readFileSync(plain.json.file, 'utf8'), /File backup marker/);
  assert.equal(fs.statSync(plain.json.file).mode & 0o777, 0o600, 'backup files are private');
  const enc = await run(['backup', 'export', TMP, '--passphrase-stdin', '--json'], { stdin: 'file passphrase 1' });
  assert.equal(enc.code, 0, enc.out);
  assert.equal(enc.json.encrypted, true); assert.match(enc.json.file, /\.tkbackup$/); assert.equal(path.dirname(enc.json.file), TMP);
  assert.equal(fs.readFileSync(enc.json.file).subarray(0, 4).toString(), 'TKP1');
  assert.doesNotMatch(fs.readFileSync(enc.json.file).toString('latin1'), /File backup marker/);
  await db.query("DELETE FROM memories WHERE text = 'File backup marker'");
  const wrong = await run(['backup', 'import', enc.json.file, '--mode', 'merge', '--yes', '--passphrase-stdin', '--json'], { stdin: 'not it at all' });
  assert.equal(wrong.code, 1); assert.equal(wrong.json.error.type, 'wrong_passphrase');
  const imp = await run(['backup', 'import', enc.json.file, '--mode', 'merge', '--yes', '--passphrase-stdin', '--json'], { stdin: 'file passphrase 1' });
  assert.equal(imp.code, 0, imp.out); assert.ok(imp.json.counts.memories >= 1);
  assert.equal((await db.query("SELECT 1 FROM memories WHERE text = 'File backup marker'")).rowCount, 1);
  const imp2 = await run(['backup', 'import', plain.json.file, '--mode', 'merge', '--yes']);
  assert.match(imp2.out, /^Restored \(merge\)/);
  // "A file you keep" from the setup choices exports one (here into a temp folder as the current directory).
  const cwd = process.cwd(); const there = fs.mkdtempSync(path.join(TMP, 'cwd-'));
  process.chdir(there);
  try {
    const viaSetup = await run(['backup', 'setup'], { interactive: true, stdin: '3\n2\n' });
    assert.equal(viaSetup.code, 0, viaSetup.err);
    assert.match(viaSetup.out, /Saved .*teknik-core-backup.*\.json/);
    assert.equal(fs.readdirSync(there).length, 1);
  } finally { process.chdir(cwd); }
});

// ---------- computers ----------

test('computers: list with the sandbox warning, status, models, changes ask first, jobs, logs, doctor, bench, bug report, pair', async () => {
  const list = await run(['computers', '--json']);
  assert.equal(list.code, 0, list.out);
  assert.equal(list.json.data[0].name, 'home-pc');
  const human = await run(['computers']);
  assert.match(human.out, /home-pc\s+online\s+0\.9\.0/); assert.match(human.out, /Warning: home-pc has no sandbox/);
  assert.equal((await run(['computers', 'show', 'home-pc', '--json'])).json.gpu.name, 'Test GPU');
  assert.match((await run(['computers', 'models', 'home-pc'])).out, /qwen3-8b\s+Qwen3 8B\s+main/);
  assert.equal((await run(['computers', 'show', 'nobody', '--json'])).code, 1);
  assert.equal((await run(['computers', 'show', '--json'])).code, 2);
  const ask = await run(['computers', 'assign', 'home-pc', 'qwen3-8b', 'coder', '--json']);
  assert.equal(ask.code, 2); assert.match(ask.json.error.message, /--yes/);
  const as = await run(['computers', 'assign', 'home-pc', 'qwen3-8b', 'coder', '--yes', '--json']);
  assert.deepEqual(as.json.roles, { coder: 'qwen3-8b' });
  assert.deepEqual(engine.admin.filter((a) => a.op === 'models.assign').at(-1).args, { id: 'qwen3-8b', role: 'coder', confirm: true });
  engine.jobPolls = 0;
  const add = await run(['computers', 'add-model', 'home-pc', 'Qwen/Qwen3-8B-GGUF', '--quant', 'Q4_K_M', '--role', 'main', '--yes']);
  assert.equal(add.code, 0, add.err);
  assert.match(add.err, /50% of 100 B/);
  const addArgs = engine.admin.filter((a) => a.op === 'models.add').at(-1).args;
  assert.deepEqual([addArgs.repo, addArgs.quant, addArgs.role], ['Qwen/Qwen3-8B-GGUF', 'Q4_K_M', 'main']);
  assert.equal((await run(['computers', 'add-model', 'home-pc', 'x/y', '--yes', '--json'])).code, 2, 'a quant is needed');
  const logs = await run(['computers', 'logs', 'home-pc', '--unit', 'swap', '--lines', '50']);
  assert.equal(logs.out, 'line one\nasked for 50\n');
  const doc = await run(['computers', 'doctor', 'home-pc']);
  assert.match(doc.out, /warn {2}Disk space {2}low\n {6}fix: teknik computers doctor home-pc --fix disk/);
  assert.equal((await run(['computers', 'doctor', 'home-pc', '--fix', 'disk', '--yes', '--json'])).json.fixed, 'disk');
  assert.match((await run(['computers', 'bench', 'home-pc'])).out, /main\s+qwen3-8b\s+41\.2 tok\/s/);
  assert.equal((await run(['computers', 'autostart', 'home-pc', '--json'])).json.on, false);
  assert.equal((await run(['computers', 'autostart', 'home-pc', 'on', '--json'])).json.on, true);
  assert.equal((await run(['computers', 'restart', 'home-pc', '--yes', '--json'])).json.ok, true);
  const bug = await run(['computers', 'bugreport', 'home-pc', '-o', path.join(TMP, 'bug.tar.gz'), '--json']);
  assert.equal(fs.readFileSync(bug.json.file, 'utf8'), 'GZIP');
  const pair = await run(['computers', 'pair', '--name', 'office', '--json']);
  assert.match(pair.json.code, /^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
  assert.match((await run(['computers', 'pair'])).out, /Code: [A-Z0-9]{4}-[A-Z0-9]{4} \(for 10 minutes\)/);
  const scoped = await auth.createApiKey('owner', 'no engines', ['chat']);
  assert.equal((await run(['computers', '--json'], { k: scoped })).code, 5, 'a key without the engines scope is refused');
});

test('every command here has --help and lists its features', async () => {
  for (const c of ['images', 'listen', 'say', 'search', 'fetch', 'providers', 'keys', 'settings', 'security', 'activity', 'backup', 'computers']) {
    const r = await run([c, '--help']);
    assert.equal(r.code, 0, c); assert.match(r.out, new RegExp(`teknik ${c}`));
  }
  const f = await run(['--features', '--json']);
  const byName = new Map(f.json.commands.map((c) => [c.name, c.features]));
  assert.deepEqual(byName.get('teknik images'), ['images.studio']);
  assert.deepEqual(byName.get('teknik backup'), ['settings.backups']);
  assert.deepEqual(byName.get('teknik settings'), ['settings.general', 'settings.permissions', 'code.settings']);
});
