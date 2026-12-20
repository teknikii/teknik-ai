'use strict';
// packages/cloud-client: end-to-end encryption, proof of work, and the vendored copy in the app. No server needed.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
let C;
test.before(async () => { C = await import(path.join(ROOT, 'packages/cloud-client/index.js')); });

const kdf = () => ({ alg: 'pbkdf2-sha256', iterations: 600000, salt: crypto.randomBytes(16).toString('base64') });

test('vendored copy in the app is identical to packages/cloud-client', () => {
  const src = fs.readFileSync(path.join(ROOT, 'packages/cloud-client/index.js'));
  assert.ok(src.equals(fs.readFileSync(path.join(ROOT, 'app/js/cloud/index.js'))), 'app/js/cloud/index.js drifted: run bin/sync-providers.sh');
});

test('item round trip; wrong passphrase and swapped slots fail; ciphertext holds no plaintext', async () => {
  const k = kdf();
  const key = await C.deriveKey('correct horse battery staple', k);
  const payload = { data: { title: 'PLAINTEXT-MARKER-42', n: 1 }, updated_at: '2026-12-20T00:00:00.000Z' };
  const ct = await C.encryptItem(key, 'conversations', 'abc', payload);
  assert.ok(!Buffer.from(ct, 'base64').toString('latin1').includes('PLAINTEXT-MARKER-42'));
  assert.ok(!ct.includes('PLAINTEXT'));
  assert.deepEqual(await C.decryptItem(key, 'conversations', 'abc', ct), payload);
  // Same passphrase + same salt = same key (a second device).
  const again = await C.deriveKey('correct horse battery staple', k);
  assert.deepEqual(await C.decryptItem(again, 'conversations', 'abc', ct), payload);
  const wrong = await C.deriveKey('wrong passphrase', k);
  await assert.rejects(C.decryptItem(wrong, 'conversations', 'abc', ct), /wrong sync passphrase/);
  // The server cannot move an item to another slot.
  await assert.rejects(C.decryptItem(key, 'conversations', 'other', ct), /Could not decrypt/);
  // Each encryption uses a fresh IV.
  assert.notEqual(await C.encryptItem(key, 'conversations', 'abc', payload), ct);
});

test('key check tells a wrong passphrase apart; weak key settings are refused', async () => {
  const k = kdf();
  const key = await C.deriveKey('pass one', k);
  const check = await C.makeKeyCheck(key);
  assert.equal(await C.verifyKeyCheck(key, check), true);
  assert.equal(await C.verifyKeyCheck(await C.deriveKey('pass two', k), check), false);
  await assert.rejects(C.deriveKey('x', { ...k, iterations: 1000 }), /weak/);
  await assert.rejects(C.deriveKey('', k), /passphrase/);
});

test('blobs (backups) round trip and reject tampering', async () => {
  const key = await C.deriveKey('blob pass', kdf());
  const bytes = new Uint8Array(crypto.randomBytes(300000));
  const sealed = await C.encryptBlob(key, bytes);
  assert.deepEqual(Buffer.from(await C.decryptBlob(key, sealed)), Buffer.from(bytes));
  const bad = sealed.slice(); bad[bad.length - 1] ^= 1;
  await assert.rejects(C.decryptBlob(key, bad), /Could not decrypt/);
  await assert.rejects(C.decryptBlob(key, new Uint8Array([1, 2, 3, 4, 5])), /not a Teknik Cloud backup/);
});

test('raw key export/import works (how a device remembers the unlocked key)', async () => {
  const key = await C.deriveKey('remember me', kdf(), { extractable: true });
  const raw = await C.exportRawKey(key);
  const back = await C.importRawKey(raw);
  const ct = await C.encryptItem(key, 'settings', 'app', { a: 1 });
  assert.deepEqual(await C.decryptItem(back, 'settings', 'app', ct), { a: 1 });
});

test('proof of work: solution meets the difficulty', async () => {
  const s = await C.solvePow('abc.def', 10);
  const h = crypto.createHash('sha256').update(`abc.def:${s}`).digest();
  assert.ok(C.leadingZeroBits(h) >= 10);
});

test('stableJson ignores key order', () => {
  assert.equal(C.stableJson({ b: 1, a: [1, { d: 2, c: 3 }] }), C.stableJson({ a: [1, { c: 3, d: 2 }], b: 1 }));
});
