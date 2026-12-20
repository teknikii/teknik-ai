'use strict';
// Resumable, verified downloads with progress. Writes <dest>.part, resumes with Range, checks sha256, then renames.
const fs = require('fs');
const crypto = require('crypto');
const path = require('path');

async function sha256File(file) {
  const h = crypto.createHash('sha256');
  await new Promise((resolve, reject) => fs.createReadStream(file).on('data', (c) => h.update(c)).on('end', resolve).on('error', reject));
  return h.digest('hex');
}

// opts: {sha256?, size?, onProgress({done,total,bps}), signal}
async function download(url, dest, opts = {}) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const part = `${dest}.part`;
  if (fs.existsSync(dest)) {
    if (!opts.sha256 || (await sha256File(dest)) === opts.sha256) return { path: dest, reused: true };
    fs.unlinkSync(dest);
  }
  let have = fs.existsSync(part) ? fs.statSync(part).size : 0;
  const headers = { 'user-agent': 'TeknikCore/0.1' };
  if (have) headers.range = `bytes=${have}-`;
  const r = await fetch(url, { headers, redirect: 'follow', signal: opts.signal });
  if (r.status === 416) { have = 0; fs.rmSync(part, { force: true }); return download(url, dest, opts); }
  if (!(r.status === 200 || r.status === 206)) throw new Error(`download failed: HTTP ${r.status} for ${url}`);
  if (r.status === 200 && have) { have = 0; fs.rmSync(part, { force: true }); } // server ignored Range: start over
  const len = Number(r.headers.get('content-length')) || 0;
  const total = opts.size || (len ? have + len : 0);
  const out = fs.createWriteStream(part, { flags: have ? 'a' : 'w' });
  let done = have; let last = Date.now(); let lastDone = done; let bps = 0;
  try {
    for await (const chunk of r.body) {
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
    if (got !== opts.sha256) { fs.rmSync(part, { force: true }); throw new Error(`checksum mismatch for ${path.basename(dest)} (got ${got.slice(0, 12)}, want ${opts.sha256.slice(0, 12)}); deleted, try again`); }
  }
  fs.renameSync(part, dest);
  return { path: dest, reused: false };
}

module.exports = { download, sha256File };
