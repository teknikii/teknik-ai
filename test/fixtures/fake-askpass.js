#!/usr/bin/env node
'use strict';
// A stand-in for an SSH_ASKPASS program, for tests. Two modes:
// - TEKNIK_ASKPASS_PORT and TEKNIK_ASKPASS_TOKEN set: speaks the app's askpass wire exactly like teknik-askpass
//   (desktop/src-tauri/src/remote/askpass_wire.rs): one JSON line {v:1, token, prompt, hint} to 127.0.0.1:<port>,
//   one JSON line back {ok:true, answer} (print it, exit 0) or {ok:false} (exit 1).
// - otherwise: answers from FAKE_ASKPASS_ANSWERS (JSON {"password": "...", "hostkey": "yes"|"no", "passphrase": "..."};
//   a missing kind cancels with exit 1) and appends each prompt to FAKE_ASKPASS_LOG.
const fs = require('fs');
const net = require('net');

const prompt = process.argv[2] || '';
const kind = /authenticity of host|continue connecting/i.test(prompt) ? 'hostkey' : /passphrase/i.test(prompt) ? 'passphrase' : /password/i.test(prompt) ? 'password' : 'text';

if (process.env.TEKNIK_ASKPASS_PORT && process.env.TEKNIK_ASKPASS_TOKEN) {
  const s = net.connect(Number(process.env.TEKNIK_ASKPASS_PORT), '127.0.0.1');
  let buf = '';
  s.on('connect', () => s.write(JSON.stringify({ v: 1, token: process.env.TEKNIK_ASKPASS_TOKEN, prompt, hint: process.env.SSH_ASKPASS_PROMPT || '' }) + '\n'));
  s.on('data', (d) => {
    buf += d;
    const i = buf.indexOf('\n'); if (i < 0) return;
    let r = null; try { r = JSON.parse(buf.slice(0, i)); } catch { /* bad */ }
    s.destroy();
    if (r && r.ok === true && typeof r.answer === 'string') { process.stdout.write(`${r.answer}\n`); process.exit(0); }
    process.exit(1);
  });
  s.on('error', () => process.exit(1));
} else {
  if (process.env.FAKE_ASKPASS_LOG) fs.appendFileSync(process.env.FAKE_ASKPASS_LOG, JSON.stringify({ kind, prompt }) + '\n');
  const answers = JSON.parse(process.env.FAKE_ASKPASS_ANSWERS || '{}');
  if (typeof answers[kind] !== 'string') process.exit(1);
  process.stdout.write(`${answers[kind]}\n`);
}
