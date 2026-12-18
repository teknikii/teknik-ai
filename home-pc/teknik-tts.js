#!/usr/bin/env node
'use strict';
// teknik-tts: a tiny OpenAI-compatible text-to-speech server (POST /v1/audio/speech)
// around Kokoro-82M (kokoro-js, ONNX on the CPU). llama-swap starts it on demand as model "tts".
//
//   node teknik-tts.js --port 9001 [--host 127.0.0.1] [--cache DIR] [--dtype q8]
const http = require('http');

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => {
  if (a.startsWith('--')) acc.push([a.slice(2), all[i + 1] && !all[i + 1].startsWith('--') ? all[i + 1] : 'true']);
  return acc;
}, []));
const PORT = Number(args.port || process.env.PORT || 9001);
const HOST = args.host || '127.0.0.1';
const DTYPE = args.dtype || 'q8';
const MODEL_ID = 'onnx-community/Kokoro-82M-v1.0-ONNX';
const SAMPLE_RATE = 24000;
const MAX_CHARS = 20000;

// OpenAI voice names mapped to Kokoro voices; Kokoro names (af_heart, bm_george, ...) pass straight through.
const OPENAI_VOICES = {
  alloy: 'af_alloy', ash: 'am_adam', ballad: 'bm_fable', coral: 'af_kore', echo: 'am_echo', fable: 'bm_fable',
  nova: 'af_nova', onyx: 'am_onyx', sage: 'af_sarah', shimmer: 'af_bella', verse: 'am_michael',
};
const DEFAULT_VOICE = 'af_heart';

let ttsPromise = null;
function loadTTS() {
  if (!ttsPromise) {
    ttsPromise = (async () => {
      const { KokoroTTS } = await import('kokoro-js');
      if (args.cache) {
        const { env } = await import('@huggingface/transformers');
        env.cacheDir = args.cache;
      }
      const t0 = Date.now();
      const tts = await KokoroTTS.from_pretrained(MODEL_ID, { dtype: DTYPE, device: 'cpu' });
      console.log(`Kokoro loaded (${DTYPE}) in ${Date.now() - t0} ms`);
      return tts;
    })().catch((e) => { ttsPromise = null; throw e; });
  }
  return ttsPromise;
}

function wav(samples, rate) {
  const n = samples.length;
  const buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write('WAVE', 8);
  buf.write('fmt ', 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(rate, 24); buf.writeUInt32LE(rate * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
  buf.write('data', 36); buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    buf.writeInt16LE(Math.round(s < 0 ? s * 0x8000 : s * 0x7fff), 44 + i * 2);
  }
  return buf;
}

// Split into sentence-ish chunks Kokoro handles well (it caps around 500 tokens per call).
function chunks(text) {
  const parts = text.replace(/\s+/g, ' ').trim().match(/[^.!?\n]+[.!?]*\s*/g) || [];
  const out = []; let cur = '';
  for (const p of parts) {
    if ((cur + p).length > 300 && cur) { out.push(cur.trim()); cur = ''; }
    cur += p;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

async function speak({ input, voice, speed }) {
  const tts = await loadTTS();
  const v = OPENAI_VOICES[voice] || (tts.voices && tts.voices[voice] ? voice : DEFAULT_VOICE);
  const pieces = [];
  let total = 0;
  for (const c of chunks(input)) {
    const audio = await tts.generate(c, { voice: v, speed: Number(speed) > 0 ? Math.min(Math.max(Number(speed), 0.5), 2) : 1 });
    pieces.push(audio.audio); total += audio.audio.length;
  }
  const all = new Float32Array(total); let off = 0;
  for (const p of pieces) { all.set(p, off); off += p.length; }
  return wav(all, SAMPLE_RATE);
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

const server = http.createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/health') return sendJson(res, 200, { status: 'ok' });
  if (req.method === 'GET' && req.url === '/v1/models') return sendJson(res, 200, { object: 'list', data: [{ id: 'tts', object: 'model' }] });
  if (req.method === 'GET' && req.url === '/v1/audio/voices') {
    return loadTTS().then((t) => sendJson(res, 200, { voices: Object.keys(t.voices || {}), aliases: OPENAI_VOICES }))
      .catch((e) => sendJson(res, 500, { error: { message: e.message } }));
  }
  if (req.method !== 'POST' || req.url !== '/v1/audio/speech') return sendJson(res, 404, { error: { message: 'not found' } });
  let body = '';
  req.on('data', (c) => { body += c; if (body.length > MAX_CHARS * 4) req.destroy(); });
  req.on('end', async () => {
    let j; try { j = JSON.parse(body || '{}'); } catch { return sendJson(res, 400, { error: { message: 'invalid JSON' } }); }
    const input = String(j.input || '').slice(0, MAX_CHARS);
    if (!input.trim()) return sendJson(res, 400, { error: { message: 'input is required' } });
    try {
      const t0 = Date.now();
      const audio = await speak({ input, voice: j.voice, speed: j.speed });
      console.log(`spoke ${input.length} chars in ${Date.now() - t0} ms`);
      res.writeHead(200, { 'content-type': 'audio/wav', 'content-length': audio.length });
      res.end(audio);
    } catch (e) {
      console.error(e);
      sendJson(res, 500, { error: { message: `tts failed: ${e.message}` } });
    }
  });
});

if (require.main === module) {
  server.listen(PORT, HOST, () => console.log(`teknik-tts on http://${HOST}:${PORT}`));
  if (args.preload !== 'false') loadTTS().catch((e) => console.error('preload failed:', e.message));
}
module.exports = { wav, chunks };
