'use strict';
// Voice: speech to text (model "whisper") and text to speech (model "tts"), served by a Teknik Engine.
const crypto = require('crypto');
const upstream = require('../upstream');
const { json, error, readBody, readJson, clientGone } = require('../http');

async function collect(body) { const parts = []; for await (const c of body) parts.push(Buffer.from(c)); return Buffer.concat(parts); }

function multipart(fields, file) {
  const boundary = `----teknik${crypto.randomBytes(12).toString('hex')}`;
  const chunks = [];
  for (const [k, v] of Object.entries(fields)) chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.name}"\r\nContent-Type: ${file.type}\r\n\r\n`));
  chunks.push(file.data, Buffer.from(`\r\n--${boundary}--\r\n`));
  return { body: Buffer.concat(chunks), type: `multipart/form-data; boundary=${boundary}` };
}

function register(router) {
  router.add('POST', '/api/audio/transcribe', async (req, res) => {
    const audio = await readBody(req);
    if (!audio.length) return error(res, 400, 'empty audio', 'invalid_request');
    const type = String(req.headers['content-type'] || 'audio/wav').split(';')[0];
    const ext = type.includes('webm') ? 'webm' : type.includes('ogg') ? 'ogg' : type.includes('mpeg') ? 'mp3' : 'wav';
    const mp = multipart({ model: upstream.resolveModel('whisper').target, response_format: 'json' }, { name: `audio.${ext}`, type, data: audio });
    let up;
    try { up = await upstream.sendRaw('/v1/audio/transcriptions', 'whisper', mp.body, mp.type, clientGone(req, res), { userId: req.user.userId }); } catch (e) {
      return error(res, e.status || 502, e.status === 503 ? 'Voice input needs a computer with the whisper model installed (Teknik Core, Voice).' : e.message, e.type || 'upstream_error');
    }
    const out = (await collect(up.body)).toString('utf8');
    if (up.status >= 400) return error(res, 502, `speech server error: ${out.slice(0, 300)}`, 'upstream_error');
    let text = out; try { text = JSON.parse(out).text; } catch { /* plain text */ }
    json(res, 200, { text: String(text || '').trim() });
  });

  router.add('POST', '/api/audio/speech', async (req, res) => {
    const b = await readJson(req);
    const text = String(b.text || '').trim().slice(0, 5000);
    if (!text) return error(res, 400, 'text required', 'invalid_request');
    let up;
    try { up = await upstream.send('/v1/audio/speech', { model: 'tts', input: text, voice: b.voice || 'af_heart', response_format: 'mp3' }, clientGone(req, res), { userId: req.user.userId }); } catch (e) {
      return error(res, e.status || 502, e.status === 503 ? 'Voice output needs a computer with the tts model installed (Teknik Core, Voice).' : e.message, e.type || 'upstream_error');
    }
    const audio = await collect(up.body);
    if (up.status >= 400) return error(res, 502, `speech server error: ${audio.toString('utf8').slice(0, 300)}`, 'upstream_error');
    res.writeHead(200, { 'content-type': up.headers['content-type'] || 'audio/mpeg', 'content-length': audio.length });
    res.end(audio);
  });
}

module.exports = { register };
