'use strict';
// Encrypts secrets at rest (provider API keys) with AES-256-GCM. The key is TEKNIK_SECRET_KEY in .env
// (32 bytes, base64 or hex). ensureSecretKey() creates one in .env the first time.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const config = require('./config');

function keyBytes() {
  const raw = process.env.TEKNIK_SECRET_KEY || '';
  let k = null;
  if (/^[0-9a-f]{64}$/i.test(raw)) k = Buffer.from(raw, 'hex');
  else if (raw) { try { k = Buffer.from(raw, 'base64'); } catch { k = null; } }
  if (!k || k.length !== 32) throw Object.assign(new Error('TEKNIK_SECRET_KEY is missing or not 32 bytes; run `node bin/teknik.js migrate` to create it'), { status: 500 });
  return k;
}

function encrypt(plain) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', keyBytes(), iv);
  const ct = Buffer.concat([c.update(String(plain), 'utf8'), c.final()]);
  return `v1:${iv.toString('base64')}:${c.getAuthTag().toString('base64')}:${ct.toString('base64')}`;
}

function decrypt(blob) {
  if (!blob) return '';
  const [v, iv, tag, ct] = String(blob).split(':');
  if (v !== 'v1') throw new Error('unknown secret format');
  const d = crypto.createDecipheriv('aes-256-gcm', keyBytes(), Buffer.from(iv, 'base64'));
  d.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([d.update(Buffer.from(ct, 'base64')), d.final()]).toString('utf8');
}

// Make sure a key exists; write a new one into .env if not. Returns true when it created one.
function ensureSecretKey(envFile = path.join(config.ROOT, '.env')) {
  if (process.env.TEKNIK_SECRET_KEY) return false;
  const key = crypto.randomBytes(32).toString('base64');
  const line = `TEKNIK_SECRET_KEY=${key}\n`;
  const prev = fs.existsSync(envFile) ? fs.readFileSync(envFile, 'utf8') : '';
  fs.writeFileSync(envFile, prev + (prev && !prev.endsWith('\n') ? '\n' : '') + line, { mode: 0o600 });
  try { fs.chmodSync(envFile, 0o600); } catch { /* not ours */ }
  process.env.TEKNIK_SECRET_KEY = key;
  return true;
}

module.exports = { encrypt, decrypt, ensureSecretKey };
