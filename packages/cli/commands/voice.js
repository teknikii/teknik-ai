'use strict';
// teknik listen / teknik say: voice through the Core (docs/contracts.md section 8). Speech to text from an audio
// file (or stdin), and text to speech into a file, played when asked. Both need a computer with the voice models
// (whisper, tts); the Core says so when there is none.
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const A = require('../admin');
const { usage } = require('../errors');

// A player for --play, found on PATH. Returns [cmd, args] or null.
function findPlayer(env = process.env, platform = process.platform) {
  const candidates = platform === 'darwin' ? [['afplay', []]]
    : platform === 'win32' ? [['powershell', ['-NoProfile', '-Command', "(New-Object Media.SoundPlayer $args[0]).PlaySync()"]]]
      : [['mpv', ['--no-video', '--really-quiet']], ['ffplay', ['-nodisp', '-autoexit', '-loglevel', 'quiet']], ['paplay', []], ['aplay', ['-q']]];
  const dirs = String(env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const [cmd, args] of candidates) {
    if (platform === 'win32' || dirs.some((d) => { try { fs.accessSync(path.join(d, cmd), fs.constants.X_OK); return true; } catch { return false; } })) return [cmd, args];
  }
  return null;
}

function play(file, ctx) {
  const p = findPlayer(ctx.env);
  if (!p) { ctx.note('No audio player found (mpv, ffplay, paplay or aplay). The file is saved.'); return Promise.resolve(false); }
  return new Promise((resolve) => {
    const child = spawn(p[0], [...p[1], file], { stdio: 'ignore' });
    if (ctx.signal) ctx.signal.addEventListener('abort', () => child.kill(), { once: true });
    child.on('error', () => resolve(false));
    child.on('exit', (code) => resolve(code === 0));
  });
}

const listen = {
  name: 'listen',
  summary: 'Turn speech in an audio file into text',
  usage: 'teknik listen <file|-> [--type audio/wav]',
  help: `
Sends the recording to your Teknik Core, which turns it into text with the computer's whisper model, and prints the
text. WAV (16 kHz mono is best), MP3, OGG and WebM work. Use - to read the audio from stdin, for example:
  arecord -f S16_LE -r 16000 -c 1 -d 5 | teknik listen - --type audio/wav`,
  flags: {
    type: { type: 'string', value: 'mime', desc: 'audio type when reading stdin or an unusual file name' },
  },
  features: ['voice.input'],
  async run(ctx) {
    const { core } = A.coreFor(ctx, 'Voice input');
    const src = ctx.args[0];
    if (!src) throw usage('Say which audio file to listen to (or - for stdin).');
    let audio; let type = ctx.flags.type;
    if (src === '-') { audio = await A.readStream(ctx.stdin); type = type || 'audio/wav'; } else { const f = A.readFile(src); audio = f.bytes; type = type || A.mimeOf(f.abs); }
    if (!audio.length) throw usage('The audio is empty.');
    if (!/^audio\//.test(type)) throw usage(`${src} does not look like audio. Pass --type, e.g. --type audio/wav.`);
    const r = await A.bytes(core, 'POST', '/api/audio/transcribe', { body: audio, type, timeoutMs: 300000, signal: ctx.signal });
    return JSON.parse(r.bytes.toString('utf8'));
  },
  human(r) { return r.text || '(no speech heard)'; },
};

const say = {
  name: 'say',
  summary: 'Read text aloud into an audio file',
  usage: 'teknik say "<text>" [-o file.mp3] [--voice name] [--play]',
  help: `
Your Teknik Core reads the text with the computer's tts model. The audio is saved to --out (default
teknik-speech-<time>.mp3 in this folder); --play also plays it. Text "-" or no text reads stdin.`,
  flags: {
    out: { type: 'string', short: 'o', value: 'file', desc: 'where to save the audio' },
    voice: { type: 'string', value: 'name', desc: 'voice name (default: the Core default)' },
    play: { type: 'boolean', desc: 'play it after saving (mpv, ffplay, paplay, aplay or afplay)' },
    force: { type: 'boolean', desc: 'replace the file if it exists' },
  },
  features: ['voice.output'],
  async run(ctx) {
    const { core } = A.coreFor(ctx, 'Voice output');
    let text = ctx.args.join(' ');
    if (!text || text === '-') text = (await A.readStream(ctx.stdin)).toString('utf8');
    text = text.trim();
    if (!text) throw usage('Give the text to read, as an argument or on stdin.');
    if (text.length > 5000) ctx.note('Only the first 5000 characters are read.');
    const r = await A.bytes(core, 'POST', '/api/audio/speech', {
      body: Buffer.from(JSON.stringify({ text, ...(ctx.flags.voice ? { voice: ctx.flags.voice } : {}) })), type: 'application/json', timeoutMs: 300000, signal: ctx.signal,
    });
    const type = r.headers.get('content-type') || 'audio/mpeg';
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '');
    const file = A.writeFile(ctx.flags.out || `teknik-speech-${stamp}${A.extOf(type) || '.mp3'}`, r.bytes, { force: ctx.flags.force });
    const out = { file, type, bytes: r.bytes.length, played: false };
    if (ctx.flags.play) out.played = await play(file, ctx);
    return out;
  },
  human(r) { return `Saved ${r.file}`; },
};

module.exports = [listen, say];
module.exports.findPlayer = findPlayer;
