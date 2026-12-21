#!/usr/bin/env node
'use strict';
// A stand-in for the system `ssh` (TEKNIK_SSH_BIN) for test/teknik-cli-ssh.test.js. No network, no real host:
// - parses ssh's options, `--`, the target and the remote command (one string, as ssh sends it);
// - appends {argv, env} to FAKE_SSH_LOG (env: exactly what the "remote" command gets);
// - emulates `-R 127.0.0.1:P:127.0.0.1:L` with a local TCP forward from P to L (with ExitOnForwardFailure a port
//   that is taken, or one of the first FAKE_SSH_FAIL_FORWARDS tries, ends with exit 255 and ssh's message);
// - runs the remote command with `sh -c` under FAKE_REMOTE_HOME, with a clean environment: HOME, PATH
//   (FAKE_REMOTE_PATH) and the JSON object FAKE_REMOTE_ENV, nothing from this side;
// - stdin, stdout and stderr pass through, and the exit code is the remote command's. Without -R, stdin is read
//   first and anything under 64 KB is also logged (as `stdin`), so a test sees what was written on the remote even
//   when the remote deletes it later (the tunnel ticket);
// - asks for a host key and a password first when FAKE_SSH_PROMPTS says so, through SSH_ASKPASS like OpenSSH
//   (fake-ssh-auth.js).
const fs = require('fs');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');

const argv = process.argv.slice(2);
const withValue = new Set(['-o', '-R', '-L', '-p', '-i', '-l', '-F', '-J', '-E', '-S', '-b', '-c', '-m', '-D', '-W', '-w', '-O', '-Q', '-B', '-e', '-I']);
let forward = null; const opts = {}; let i = 0;
for (; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--') { i++; break; }
  if (!a.startsWith('-')) break;
  if (withValue.has(a)) {
    const v = argv[++i];
    if (a === '-o') { const [k, ...rest] = v.split('='); opts[k] = rest.join('='); }
    if (a === '-R') forward = v;
  }
}
const target = argv[i];
const command = argv.slice(i + 1).join(' ');
const remoteEnv = { HOME: process.env.FAKE_REMOTE_HOME, PATH: process.env.FAKE_REMOTE_PATH || '/usr/bin:/bin', ...JSON.parse(process.env.FAKE_REMOTE_ENV || '{}') };
const log = (extra) => { if (process.env.FAKE_SSH_LOG) fs.appendFileSync(process.env.FAKE_SSH_LOG, JSON.stringify({ argv, target, command, env: remoteEnv, ...extra }) + '\n'); };
if (!target || !process.env.FAKE_REMOTE_HOME) { log({}); process.stderr.write('fake-ssh: no target or FAKE_REMOTE_HOME\n'); process.exit(255); }
// Sign-in questions (FAKE_SSH_PROMPTS): through SSH_ASKPASS, or a failure in BatchMode (fake-ssh-auth.js).
require('./fake-ssh-auth').authenticate({ target, batch: opts.BatchMode === 'yes', remoteHome: process.env.FAKE_REMOTE_HOME });

function failForward(port) {
  process.stderr.write(`Warning: remote port forwarding failed for listen port ${port}\n`);
  process.exit(opts.ExitOnForwardFailure === 'yes' ? 255 : 0);
}

function shouldFail() {
  const n = Number(process.env.FAKE_SSH_FAIL_FORWARDS || 0);
  if (!n || !process.env.FAKE_SSH_STATE) return false;
  const f = path.join(process.env.FAKE_SSH_STATE, 'forwards');
  let c = 0; try { c = Number(fs.readFileSync(f, 'utf8')) || 0; } catch { /* first */ }
  fs.writeFileSync(f, String(c + 1));
  return c < n;
}

function runRemote(done, input) {
  const child = spawn('/bin/sh', ['-c', command || 'exit 0'], { cwd: remoteEnv.HOME, env: remoteEnv, stdio: [input ? 'pipe' : 'inherit', 'inherit', 'inherit'] });
  if (input) { child.stdin.on('error', () => {}); child.stdin.end(input); }
  child.on('exit', (code, sig) => done(code === null ? (sig ? 128 + 15 : 255) : code));
}

if (!forward) {
  const parts = [];
  process.stdin.on('data', (d) => parts.push(d));
  process.stdin.on('end', () => {
    const input = Buffer.concat(parts);
    log(input.length && input.length < 65536 ? { stdin: input.toString('utf8') } : { stdin_bytes: input.length });
    runRemote((c) => process.exit(c), input.length ? input : null);
  });
} else {
  log({});
  const m = forward.match(/^127\.0\.0\.1:(\d+):127\.0\.0\.1:(\d+)$/);
  if (!m) { process.stderr.write(`fake-ssh: unexpected -R ${forward}\n`); process.exit(255); }
  const [P, L] = [Number(m[1]), Number(m[2])];
  if (shouldFail()) failForward(P);
  const server = net.createServer((sock) => {
    const up = net.connect(L, '127.0.0.1');
    sock.pipe(up); up.pipe(sock);
    sock.on('error', () => up.destroy()); up.on('error', () => sock.destroy());
  });
  server.on('error', () => failForward(P));
  server.listen(P, '127.0.0.1', () => runRemote((c) => { server.close(); process.exit(c); }));
}
