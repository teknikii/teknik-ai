'use strict';
// The installer's model picker (`teknik-engine models setup`) driven with typed answers (TEKNIK_TTY_IN) against a
// fake Hugging Face server built from the recorded fixtures.
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { execFile } = require('child_process');

const FX = path.join(__dirname, 'fixtures', 'hf');
const HEADER = zlib.gunzipSync(fs.readFileSync(path.join(FX, 'qwen3-0.6b-header.gguf.gz')));
const ENGINE = path.join(__dirname, '..', 'node', 'teknik-engine.js');
let hub; let hubUrl; let tmp;

test.before(async () => {
  hub = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/api/models') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(fs.readFileSync(path.join(FX, 'search-qwen3.json'))); }
    if (/^\/api\/models\/.+\/tree\/main$/.test(u.pathname)) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(fs.readFileSync(path.join(FX, 'tree-ggml-org_Qwen3-0.6B-GGUF.json'))); }
    if (/\/resolve\/main\//.test(u.pathname)) {
      const m = String(req.headers.range || '').match(/bytes=(\d+)-(\d+)?/);
      const a = m ? Number(m[1]) : 0; const b = m && m[2] ? Number(m[2]) + 1 : HEADER.length;
      const body = HEADER.subarray(a, Math.min(b, HEADER.length));
      res.writeHead(m ? 206 : 200, { 'content-length': body.length }); return res.end(body);
    }
    res.writeHead(404); res.end('{}');
  });
  await new Promise((r) => hub.listen(0, '127.0.0.1', r));
  hubUrl = `http://127.0.0.1:${hub.address().port}`;
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-pick-'));
});
test.after(() => { hub.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

function run(args, answers) {
  const env = { ...process.env, TEKNIK_HOME: path.join(tmp, 'home'), TEKNIK_CONFIG_DIR: path.join(tmp, 'cfg'), TEKNIK_ENGINE_CONFIG: path.join(tmp, 'cfg', 'engine.json'),
    TEKNIK_MODELS_DIR: path.join(tmp, 'models'), HF_ENDPOINT: hubUrl, TEKNIK_FAKE_VRAM_GB: '16' };
  if (answers !== undefined) { const f = path.join(tmp, `answers-${Date.now()}`); fs.writeFileSync(f, answers); env.TEKNIK_TTY_IN = f; }
  return new Promise((resolve) => execFile(process.execPath, [ENGINE, 'models', 'setup', ...args], { env, timeout: 60000 }, (err, stdout, stderr) => resolve({ code: err ? err.code : 0, stdout, stderr })));
}

test('interactive: search Hugging Face for the Coder, take the recommended quant, add voice', async () => {
  const out = path.join(tmp, 'choices.json');
  // 2 = Coder, s = search, query, 2 = unsloth/Qwen3-0.6B-GGUF, Enter = recommended quant, 4 = voice on, Enter = continue
  const r = await run(['--out', out], '2\ns\nqwen3 0.6b\n2\n\n4\n\n');
  assert.equal(r.code, 0, r.stderr + r.stdout.slice(-2000));
  assert.match(r.stdout, /Your computer:/); assert.match(r.stdout, /Search results/); assert.match(r.stdout, /recommended/);
  assert.match(r.stdout, /qwen3, 28 layers/);
  const c = JSON.parse(fs.readFileSync(out, 'utf8'));
  assert.equal(c.roles.coder.kind, 'hf');
  assert.equal(c.roles.coder.choice.repo, 'unsloth/Qwen3-0.6B-GGUF');
  assert.equal(c.roles.coder.choice.quant, 'Q8_0');
  assert.equal(c.roles.coder.choice.tuning.ctx, 32768);
  assert.deepEqual(c.roles.main, { kind: 'curated', id: 'qwen3-vl-8b' }, 'a 16 GB GPU gets a Main that fits easily (WP-U5 fit rule)');
  assert.equal(c.voice, true); assert.equal(c.images, false);
});

test('quitting installs nothing (exit code 3); scripted flags pick any repo:quant without questions', async () => {
  const q = await run(['--out', path.join(tmp, 'q.json')], 'q\n');
  assert.equal(q.code, 3);
  const out = path.join(tmp, 'scripted.json');
  const s = await run(['--out', out, '--main', 'ggml-org/Qwen3-0.6B-GGUF:Q4_0', '--quick', 'none']);
  assert.equal(s.code, 0, s.stderr);
  const c = JSON.parse(fs.readFileSync(out, 'utf8'));
  assert.equal(c.roles.main.choice.model, 'Qwen3-0.6B-Q4_0.gguf');
  assert.equal(c.roles.fast.kind, 'none');
});
