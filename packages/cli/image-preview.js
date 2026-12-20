'use strict';
// Shows a picture in the terminal when the terminal can draw one: the kitty graphics protocol (kitty, Ghostty),
// iTerm2's inline images (iTerm2, WezTerm), or sixel (foot, mlterm, contour, or TERM naming sixel). Otherwise the
// caller saves the picture to a file and prints the path. TEKNIK_IMAGE_PREVIEW=kitty|iterm|sixel|none overrides
// the guess. Inside tmux or screen nothing is drawn unless the override says so (they swallow these sequences).
// No dependencies: PNG is decoded here (zlib from Node) for sixel; kitty and iTerm2 take the file bytes as they are.
const zlib = require('zlib');

const PROTOCOLS = ['kitty', 'iterm', 'sixel'];

function detect(env = process.env, stream = process.stdout) {
  const o = String(env.TEKNIK_IMAGE_PREVIEW || '').toLowerCase();
  if (o === 'none' || o === 'off' || o === '0') return null;
  if (PROTOCOLS.includes(o)) return o;
  if (!stream || !stream.isTTY) return null;
  if (env.TERM === 'dumb' || env.TEKNIK_NO_TUI === '1') return null;
  if (env.TMUX || /^screen/.test(env.TERM || '')) return null;
  const term = String(env.TERM || ''); const prog = String(env.TERM_PROGRAM || '');
  if (env.KITTY_WINDOW_ID || term === 'xterm-kitty' || term === 'xterm-ghostty' || prog === 'ghostty') return 'kitty';
  if (prog === 'iTerm.app' || prog === 'WezTerm' || env.LC_TERMINAL === 'iTerm2') return 'iterm';
  if (/sixel/.test(term) || /^(foot|foot-extra|mlterm|contour)/.test(term) || prog === 'contour') return 'sixel';
  return null;
}

const isPng = (b) => Buffer.isBuffer(b) && b.length > 8 && b.readUInt32BE(0) === 0x89504e47;

// ---------- kitty ----------
function kitty(buf) {
  const b64 = buf.toString('base64');
  const out = [];
  for (let i = 0; i < b64.length; i += 4096) {
    const part = b64.slice(i, i + 4096); const more = i + 4096 < b64.length ? 1 : 0;
    out.push(i === 0 ? `\x1b_Ga=T,f=100,m=${more};${part}\x1b\\` : `\x1b_Gm=${more};${part}\x1b\\`);
  }
  return `${out.join('')}\n`;
}

// ---------- iTerm2 ----------
function iterm(buf, name = 'image.png') {
  return `\x1b]1337;File=name=${Buffer.from(name).toString('base64')};size=${buf.length};inline=1;preserveAspectRatio=1:${buf.toString('base64')}\x07\n`;
}

// ---------- PNG decoding (8-bit gray, RGB, palette, gray+alpha, RGBA; not interlaced) ----------
function decodePng(buf) {
  if (!isPng(buf)) throw new Error('not a PNG');
  let pos = 8; let ihdr = null; let palette = null; let trns = null; const idat = [];
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos); const type = buf.toString('ascii', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') ihdr = { width: data.readUInt32BE(0), height: data.readUInt32BE(4), depth: data[8], color: data[9], interlace: data[12] };
    else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    pos += 12 + len;
  }
  if (!ihdr) throw new Error('PNG without IHDR');
  const { width, height, depth, color, interlace } = ihdr;
  if (depth !== 8 || interlace !== 0) throw new Error('only 8-bit, non-interlaced PNG is drawn');
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[color];
  if (!channels) throw new Error('unknown PNG colour type');
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const px = Buffer.alloc(stride * height);
  let prev = Buffer.alloc(stride);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const cur = px.subarray(y * stride, (y + 1) * stride);
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? cur[x - channels] : 0; const b = prev[x]; const c = x >= channels ? prev[x - channels] : 0;
      let v = line[x];
      if (f === 1) v += a; else if (f === 2) v += b; else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) { const p = a + b - c; const pa = Math.abs(p - a); const pb = Math.abs(p - b); const pc = Math.abs(p - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      cur[x] = v & 255;
    }
    prev = cur;
  }
  const rgba = Buffer.alloc(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const s = i * channels; const d = i * 4;
    if (color === 0) { rgba[d] = rgba[d + 1] = rgba[d + 2] = px[s]; rgba[d + 3] = 255; }
    else if (color === 2) { rgba[d] = px[s]; rgba[d + 1] = px[s + 1]; rgba[d + 2] = px[s + 2]; rgba[d + 3] = 255; }
    else if (color === 3) { const k = px[s] * 3; rgba[d] = palette[k]; rgba[d + 1] = palette[k + 1]; rgba[d + 2] = palette[k + 2]; rgba[d + 3] = trns && px[s] < trns.length ? trns[px[s]] : 255; }
    else if (color === 4) { rgba[d] = rgba[d + 1] = rgba[d + 2] = px[s]; rgba[d + 3] = px[s + 1]; }
    else { px.copy(rgba, d, s, s + 4); }
  }
  return { width, height, rgba };
}

// ---------- sixel ----------
// Scales to at most maxWidth pixels wide (nearest neighbour), blends alpha onto black, and uses a fixed 6x6x6
// colour cube, which every sixel terminal accepts.
function sixel(buf, { maxWidth = 480 } = {}) {
  const img = decodePng(buf);
  const scale = Math.min(1, maxWidth / img.width);
  const w = Math.max(1, Math.round(img.width * scale)); const h = Math.max(1, Math.round(img.height * scale));
  const idx = new Uint8Array(w * h);
  const level = (v) => Math.min(5, Math.round(v / 51));
  for (let y = 0; y < h; y++) {
    const sy = Math.min(img.height - 1, Math.floor(y / scale));
    for (let x = 0; x < w; x++) {
      const sx = Math.min(img.width - 1, Math.floor(x / scale));
      const s = (sy * img.width + sx) * 4; const al = img.rgba[s + 3] / 255;
      idx[y * w + x] = level(img.rgba[s] * al) * 36 + level(img.rgba[s + 1] * al) * 6 + level(img.rgba[s + 2] * al);
    }
  }
  const out = [`\x1bPq"1;1;${w};${h}`];
  for (let i = 0; i < 216; i++) out.push(`#${i};2;${Math.round(Math.floor(i / 36) * 20)};${Math.round((Math.floor(i / 6) % 6) * 20)};${Math.round((i % 6) * 20)}`);
  for (let band = 0; band < h; band += 6) {
    const used = new Set();
    for (let y = band; y < Math.min(h, band + 6); y++) for (let x = 0; x < w; x++) used.add(idx[y * w + x]);
    const rows = [];
    for (const c of used) {
      let line = `#${c}`; let run = 0; let last = -1;
      const flush = () => { if (run === 0) return; const ch = String.fromCharCode(63 + last); line += run > 3 ? `!${run}${ch}` : ch.repeat(run); };
      for (let x = 0; x < w; x++) {
        let bits = 0;
        for (let k = 0; k < 6 && band + k < h; k++) if (idx[(band + k) * w + x] === c) bits |= 1 << k;
        if (bits === last) run++; else { flush(); last = bits; run = 1; }
      }
      flush();
      rows.push(line);
    }
    out.push(`${rows.join('$')}-`);
  }
  out.push('\x1b\\\n');
  return out.join('');
}

// The escape text that draws buf with protocol, or null when it cannot (e.g. sixel of a picture that is not PNG).
function encode(buf, protocol, { name, maxWidth } = {}) {
  if (protocol === 'kitty') return isPng(buf) ? kitty(buf) : null;
  if (protocol === 'iterm') return iterm(buf, name);
  if (protocol === 'sixel') { try { return sixel(buf, { maxWidth }); } catch { return null; } }
  return null;
}

// Draws the picture on stream when the terminal can. Returns the protocol used, or null (then print a path).
function show(buf, { stream = process.stdout, env = process.env, name, maxWidth } = {}) {
  const p = detect(env, stream);
  if (!p) return null;
  const text = encode(buf, p, { name, maxWidth });
  if (!text) return null;
  stream.write(text);
  return p;
}

module.exports = { detect, show, encode, decodePng, kitty, iterm, sixel, isPng, PROTOCOLS };
