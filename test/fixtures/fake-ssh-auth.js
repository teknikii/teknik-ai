'use strict';
// The sign-in part of the fake ssh programs (fake-ssh.js, fake-remote-helper.js): asks the way OpenSSH does, through
// SSH_ASKPASS when SSH_ASKPASS_REQUIRE=force (the program gets the prompt as its argument and prints the answer),
// and fails with OpenSSH's own messages. Nothing connects anywhere.
//
//   FAKE_SSH_PROMPTS     comma list, in order: hostkey (unknown host: ask yes/no once, remembered in
//                        FAKE_SSH_STATE/known_hosts), hostkey-changed (refuse with the warning, never ask),
//                        password (ask up to 3 times; skipped when the remote's authorized_keys holds the
//                        public key in FAKE_SSH_CLIENT_PUB)
//   FAKE_SSH_PASSWORD    the right password (default "secret")
//   FAKE_SSH_ASKED       append every prompt shown here (one JSON line each)
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

function askpass(prompt) {
  const ap = process.env.SSH_ASKPASS;
  if (!ap || !/^force$/i.test(process.env.SSH_ASKPASS_REQUIRE || '')) return null;
  if (process.env.FAKE_SSH_ASKED) fs.appendFileSync(process.env.FAKE_SSH_ASKED, JSON.stringify({ prompt }) + '\n');
  const js = /\.c?js$/i.test(ap);
  const r = spawnSync(js ? process.execPath : ap, js ? [ap, prompt] : [prompt], { encoding: 'utf8', env: process.env, stdio: ['ignore', 'pipe', 'inherit'] });
  if (r.status !== 0) return null;
  return String(r.stdout).replace(/\r?\n$/, '');
}

function fail(lines) { process.stderr.write(lines.map((l) => `${l}\n`).join('')); process.exit(255); }

// target: what came after `--`; batch: BatchMode=yes; remoteHome: the fake remote's $HOME (for authorized_keys).
function authenticate({ target, batch, remoteHome }) {
  const steps = String(process.env.FAKE_SSH_PROMPTS || '').split(',').map((s) => s.trim()).filter(Boolean);
  const host = String(target).replace(/^ssh:\/\//, '').replace(/^.*@/, '').replace(/:\d+$/, '');
  const state = process.env.FAKE_SSH_STATE;
  for (const step of steps) {
    if (step === 'hostkey-changed') {
      fail(['@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@', '@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @', '@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@',
        'IT IS POSSIBLE THAT SOMEONE IS DOING SOMETHING NASTY!', `Host key for ${host} has changed and you have requested strict checking.`, 'Host key verification failed.']);
    }
    if (step === 'hostkey') {
      const known = state ? path.join(state, 'known_hosts') : null;
      if (known && fs.existsSync(known) && fs.readFileSync(known, 'utf8').split('\n').includes(host)) continue;
      if (batch) fail(['Host key verification failed.']);
      const a = askpass(`The authenticity of host '${host} (127.0.0.1)' can't be established.\nED25519 key fingerprint is SHA256:FAKEfakeFAKEfake0123456789.\nThis key is not known by any other names.\nAre you sure you want to continue connecting (yes/no/[fingerprint])? `);
      if (a !== 'yes') fail(['Host key verification failed.']);
      if (known) fs.appendFileSync(known, `${host}\n`);
      process.stderr.write(`Warning: Permanently added '${host}' (ED25519) to the list of known hosts.\n`);
    }
    if (step === 'password') {
      const pub = process.env.FAKE_SSH_CLIENT_PUB;
      const ak = remoteHome ? path.join(remoteHome, '.ssh', 'authorized_keys') : null;
      if (pub && ak && fs.existsSync(ak) && fs.existsSync(pub) && fs.readFileSync(ak, 'utf8').split('\n').includes(fs.readFileSync(pub, 'utf8').trim())) continue;
      if (batch) fail([`${target}: Permission denied (publickey,password).`]);
      let ok = false;
      for (let i = 0; i < 3 && !ok; i++) {
        const a = askpass(`${target}'s password: `);
        if (a === null) break;
        if (a === (process.env.FAKE_SSH_PASSWORD || 'secret')) ok = true; else process.stderr.write('Permission denied, please try again.\n');
      }
      if (!ok) fail([`${target}: Permission denied (publickey,password).`]);
    }
  }
}

module.exports = { authenticate, askpass };
