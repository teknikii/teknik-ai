'use strict';
// The installer's full-screen picker under a real pty, with stdin a PIPE (as in `curl ... | bash`) and the
// keys arriving on /dev/tty. Covers the owner's two bugs: Enter did nothing, and installed Voice/Images
// showed unchecked. Also: live Hugging Face search, quant list, image model radio, name prompt, review, quit.
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { runPty } = require('./tui-pty-helpers');

const FX = path.join(__dirname, 'fixtures', 'hf');
const HEADER = zlib.gunzipSync(fs.readFileSync(path.join(FX, 'qwen3-0.6b-header.gguf.gz')));
const ENGINE = path.join(__dirname, '..', 'node', 'teknik-engine.js');
const SHOTS = process.env.TEKNIK_TUI_SHOTS; // optional: save screens for screenshots
let hub; let hubUrl; let tmp; const searches = [];

test.before(async () => {
  hub = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/api/models') { searches.push(u.searchParams.get('search')); res.writeHead(200, { 'content-type': 'application/json' }); return res.end(fs.readFileSync(path.join(FX, 'search-qwen3.json'))); }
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
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-tuipick-'));
});
test.after(() => { hub.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

function start(name, { installed = {} } = {}) {
  const d = path.join(tmp, name); fs.mkdirSync(path.join(d, 'models', 'image'), { recursive: true }); fs.mkdirSync(path.join(d, 'models', 'whisper'), { recursive: true });
  if (installed.chroma) fs.writeFileSync(path.join(d, 'models', 'image', 'Chroma1-HD-Q4_K_M.gguf'), 'x');
  if (installed.voice) fs.writeFileSync(path.join(d, 'models', 'whisper', 'ggml-large-v3-turbo-q5_0.bin'), 'x');
  fs.mkdirSync(path.join(d, 'cfg'), { recursive: true }); fs.writeFileSync(path.join(d, 'cfg', 'engine.json'), JSON.stringify({ name: 'den-pc' }));
  const out = path.join(d, 'choices.json');
  const p = runPty([process.execPath, ENGINE, 'models', 'setup', '--out', out], { dir: d, env: {
    TEKNIK_HOME: path.join(d, 'home'), TEKNIK_CONFIG_DIR: path.join(d, 'cfg'), TEKNIK_ENGINE_CONFIG: path.join(d, 'cfg', 'engine.json'),
    TEKNIK_MODELS_DIR: path.join(d, 'models'), HF_ENDPOINT: hubUrl, TEKNIK_FAKE_VRAM_GB: '16', TEKNIK_FAKE_FREE_DISK_GB: '500' } });
  p.out = out;
  p.shot = (n) => { if (SHOTS) { fs.mkdirSync(SHOTS, { recursive: true }); fs.writeFileSync(path.join(SHOTS, `${n}.txt`), p.screen()); try { fs.copyFileSync(`${p.frames}.ansi`, path.join(SHOTS, `${n}.ansi`)); } catch { /* none */ } } };
  return p;
}

test('stdin is a pipe: arrows + Enter work, installed Voice and Chroma start checked, name asked on the same screen', async () => {
  const p = start('installed', { installed: { chroma: true, voice: true } });
  try {
    const s = await p.waitFor('Review and install');
    p.shot('picker-main');
    assert.match(s, /\[x\] Voice \(Whisper \+ Kokoro\)\s+installed/, 'voice is installed so it starts checked');
    assert.match(s, /\[x\] Images\s+installed/, 'images are installed so they start checked');
    assert.match(s, /\(\*\) Chroma1-HD\s+installed/, 'installed Chroma is the selected image model');
    assert.match(s, /> Main/, 'the cursor starts on the first role');
    assert.match(s, /Name for this computer: den-pc/);
    // Change the name in the same UI: End = Quit, Up x3 = Name
    await p.press('end', 'up', 'up');
    await p.waitFor('> Name for this computer');
    await p.press('enter'); await p.waitFor('Shown in Teknik');
    await p.press('backspace', 'backspace', 'backspace', 'backspace', 'backspace', 'backspace', 'studio', 'enter');
    await p.waitFor('Name for this computer: studio');
    await p.press('down', 'enter');
    await p.waitFor('Review'); await p.waitFor('> Install');
    p.shot('picker-review');
    assert.match(p.screen(), /Voice\s+yes \(installed\)/); assert.match(p.screen(), /Images\s+Chroma1-HD \(installed\)/);
    await p.press('enter');
    assert.equal(await p.exited, 0, p.output.slice(-800));
    const c = JSON.parse(fs.readFileSync(p.out, 'utf8'));
    assert.equal(c.voice, true); assert.equal(c.images, true); assert.equal(c.imageModel, 'chroma'); assert.equal(c.name, 'studio');
    assert.deepEqual(c.roles.main, { kind: 'curated', id: 'qwen3-vl-8b' }, 'a 16 GB GPU gets a Main that fits easily (WP-U5 fit rule)');
  } finally { p.kill(); }
});

test('live Hugging Face search for the Coder, quant list with fit, Space toggles extras and the image radio', async () => {
  const p = start('search');
  try {
    let s = await p.waitFor('Review and install');
    assert.match(s, /\[ \] Voice/); assert.match(s, /\[ \] Images/);
    await p.press('down', 'enter');
    await p.waitFor('Coder model'); p.shot('picker-role-sheet');
    assert.match(p.screen(), /Search Hugging Face/); assert.match(p.screen(), /Uncensored models/); assert.match(p.screen(), /None for this role/);
    await p.press('end', 'up', 'up', 'enter');
    await p.waitFor('Search:');
    await p.press('q', 'w', 'e', 'n', '3', ' ', '0', '.', '6', 'b');
    s = await p.waitFor('unsloth/Qwen3-0.6B-GGUF'); p.shot('picker-search');
    assert.ok(searches.some((q) => q && q.includes('qwen3 0.6b')), `the search went to the hub with the typed words: ${searches}`);
    await p.press('down', 'enter');
    s = await p.waitFor('recommended'); p.shot('picker-quants');
    assert.match(s, /qwen3, 28 layers/); assert.match(s, /Q8_0/);
    await p.press('enter');
    s = await p.waitFor(/Coder\s+Qwen3-0\.6B \(Q8_0\)/);
    // Space on Voice and on the Z-Image radio (which also turns Images on)
    await p.press('down', 'down', 'space'); // Coder -> Quick -> Voice (headings are skipped)
    await p.waitFor('[x] Voice');
    await p.press('down', 'down', 'space'); // Images -> Z-Image Turbo
    s = await p.waitFor('(*) Z-Image Turbo');
    assert.match(s, /\[x\] Images/); assert.match(s, /Download: /); assert.match(s, /Fits/);
    await p.press('end', 'up', 'enter'); await p.waitFor('> Install'); await p.press('enter');
    assert.equal(await p.exited, 0, p.output.slice(-800));
    const c = JSON.parse(fs.readFileSync(p.out, 'utf8'));
    assert.equal(c.roles.coder.kind, 'hf'); assert.equal(c.roles.coder.choice.repo, 'unsloth/Qwen3-0.6B-GGUF'); assert.equal(c.roles.coder.choice.quant, 'Q8_0');
    assert.equal(c.voice, true); assert.equal(c.images, true); assert.equal(c.imageModel, 'zimage');
  } finally { p.kill(); }
});

test('Esc quits with exit code 3 and the terminal is given back (cursor shown, alternate screen left)', async () => {
  const p = start('quit');
  try {
    await p.waitFor('Review and install');
    await p.press('esc');
    assert.equal(await p.exited, 3);
    assert.ok(p.output.includes('\x1b[?1049l'), 'left the alternate screen');
    assert.ok(p.output.includes('\x1b[?25h'), 'cursor shown again');
    assert.ok(!fs.existsSync(p.out));
  } finally { p.kill(); }
});

test('Ctrl+C restores the terminal too', async () => {
  const p = start('ctrlc');
  try {
    await p.waitFor('Review and install');
    await p.press('ctrlc');
    const code = await p.exited;
    assert.notEqual(code, 0);
    assert.ok(p.output.lastIndexOf('\x1b[?1049l') > p.output.lastIndexOf('\x1b[?1049h'), 'alternate screen left after it was entered');
  } finally { p.kill(); }
});
