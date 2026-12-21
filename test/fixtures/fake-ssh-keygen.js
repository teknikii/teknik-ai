#!/usr/bin/env node
'use strict';
// A stand-in for ssh-keygen (TEKNIK_SSH_KEYGEN_BIN) for tests: `-t ed25519 -f <file> -C <comment> [-N <pass>]` writes
// a fake private key (mode 600) and <file>.pub, refuses an existing file like ssh-keygen does (it asks
// "Overwrite (y/n)?"; with no answer that is no), and appends its argv to FAKE_KEYGEN_LOG.
const fs = require('fs');
const a = process.argv.slice(2);
if (process.env.FAKE_KEYGEN_LOG) fs.appendFileSync(process.env.FAKE_KEYGEN_LOG, JSON.stringify(a) + '\n');
const v = (f) => { const i = a.indexOf(f); return i >= 0 ? a[i + 1] : undefined; };
const file = v('-f');
if (v('-t') !== 'ed25519' || !file) { process.stderr.write('fake-ssh-keygen: expected -t ed25519 -f <file>\n'); process.exit(1); }
if (fs.existsSync(file)) { process.stderr.write(`${file} already exists.\nOverwrite (y/n)? `); process.exit(1); }
fs.writeFileSync(file, '-----BEGIN OPENSSH PRIVATE KEY-----\nFAKE-PRIVATE-KEY-NEVER-COPY\n-----END OPENSSH PRIVATE KEY-----\n', { mode: 0o600 });
fs.writeFileSync(`${file}.pub`, `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFakeFakeFakeFakeFakeFakeFakeFakeFake ${v('-C') || ''}\n`);
process.stdout.write(`Your public key has been saved in ${file}.pub\n`);
