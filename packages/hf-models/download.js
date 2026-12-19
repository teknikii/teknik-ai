'use strict';
// Resumable, verified downloads with progress (used by the Engine and the installer).
// Writes <dest>.part, resumes with Range, checks sha256 when known, then renames. The Hugging Face token
// (if any) is sent only to the Hugging Face host, never to the CDN the download redirects to.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { hfGet } = require('./index');

async function sha256File(file) {
  const h = crypto.createHash('sha256');
  await new Promise((resolve, reject) => fs.createReadStream(file).on('data', (c) => h.update(c)).on('end', resolve).on('error', reject));
  return h.digest('hex');
}

// opts: {sha256?, size?, token?, onProgress({done,total,bps,verifying}), signal, fetchImpl}
async function download(url, dest, opts = {}) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const part = `${dest}.part`;
  if (fs.existsSync(dest)) {
    if (!opts.sha256 || (await sha256File(dest)) === opts.sha256) { if (opts.onProgress) opts.onProgress({ done: opts.size || 0, total: opts.size || 0 }); return { path: dest, reused: true }; }
    fs.unlinkSync(dest);
  }
  let have = fs.existsSync(part) ? fs.statSync(part).size : 0;
  if (opts.size && have > opts.size) { fs.rmSync(part, { force: true }); have = 0; }
  const r = await hfGet(url, { token: opts.token, range: have ? `bytes=${have}-` : undefined, fetchImpl: opts.fetchImpl || ((u, o) => fetch(u, { ...o, signal: opts.signal })) });
  if (r.status === 416) { fs.rmSync(part, { force: true }); return download(url, dest, opts); }
  if (!(r.status === 200 || r.status === 206)) throw new Error(`download failed: HTTP ${r.status} for ${path.basename(dest)}`);
  if (r.status === 200 && have) { have = 0; fs.rmSync(part, { force: true }); } // server ignored Range: start over
  const len = Number(r.headers.get('content-length')) || 0;
  const total = opts.size || (len ? have + len : 0);
  const out = fs.createWriteStream(part, { flags: have ? 'a' : 'w' });
  let done = have; let last = Date.now(); let lastDone = done; let bps = 0;
  try {
    for await (const chunk of r.body) {
      if (opts.signal && opts.signal.aborted) throw new Error('cancelled');
      if (!out.write(chunk)) await new Promise((res) => out.once('drain', res));
      done += chunk.length;
      const now = Date.now();
      if (now - last >= 500) { bps = Math.round(((done - lastDone) * 1000) / (now - last)); last = now; lastDone = done; if (opts.onProgress) opts.onProgress({ done, total, bps }); }
    }
  } finally {
    await new Promise((res) => out.end(res));
  }
  if (opts.onProgress) opts.onProgress({ done, total, bps, verifying: !!opts.sha256 });
  if (opts.sha256) {
    const got = await sha256File(part);
    if (got !== opts.sha256) { fs.rmSync(part, { force: true }); throw new Error(`checksum mismatch for ${path.basename(dest)}; the file was deleted, try again`); }
  }
  fs.renameSync(part, dest);
  return { path: dest, reused: false };
}

module.exports = { download, sha256File };
