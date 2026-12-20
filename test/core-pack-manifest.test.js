'use strict';
// Core pack (docs/contracts.md section 29): manifest shape, sha256 and size, the signature check (made the way
// `tauri signer sign` makes it, checked before any field is read), tarball layout and the version lock.
// The Rust side (desktop/src-tauri/src/core_here/pack.rs) checks the same fixture in its own tests.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync, spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const FIX = path.join(__dirname, 'fixtures', 'core-pack');
const SCRIPT = path.join(ROOT, 'desktop', 'scripts', 'prepare-core-pack.mjs');
const load = () => import(SCRIPT);
const TARGETS = ['linux-x86_64', 'linux-aarch64', 'windows-x86_64', 'windows-aarch64', 'darwin-aarch64', 'darwin-x86_64'];

// A throwaway minisign key and signer, in the format `tauri signer sign` writes (base64 of the .sig text).
function makeKey() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const keyId = crypto.randomBytes(8);
  const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(12);
  const pubFile = `untrusted comment: minisign public key\n${Buffer.concat([Buffer.from('Ed'), keyId, raw]).toString('base64')}\n`;
  return { privateKey, keyId, pubB64: Buffer.from(pubFile).toString('base64') };
}
function sign(k, bytes, { prehash = true, trusted = 'timestamp:1797724800\tfile:core-pack.json' } = {}) {
  const msg = prehash ? crypto.createHash('blake2b512').update(bytes).digest() : bytes;
  const sig = crypto.sign(null, msg, k.privateKey);
  const global = crypto.sign(null, Buffer.concat([sig, Buffer.from(trusted)]), k.privateKey);
  const text = `untrusted comment: signature from tauri secret key\n${Buffer.concat([Buffer.from(prehash ? 'ED' : 'Ed'), k.keyId, sig]).toString('base64')}\ntrusted comment: ${trusted}\n${global.toString('base64')}\n`;
  return Buffer.from(text).toString('base64');
}
const tmp = (name) => fs.mkdtempSync(path.join(os.tmpdir(), `teknik-pack-${name}-`));

// A small fake pack source: a "teknik" bundle folder and a folder holding node/.
function fakeSources(dir, target) {
  const teknik = path.join(dir, 'teknik');
  fs.mkdirSync(path.join(teknik, 'packages', 'core-runtime'), { recursive: true });
  fs.writeFileSync(path.join(teknik, 'packages', 'core-runtime', 'main.js'), "'use strict';\n");
  fs.writeFileSync(path.join(teknik, 'package.json'), '{"version":"1.2.3"}\n');
  const nodeRoot = path.join(dir, `node-${target}`);
  const bin = target.startsWith('windows-') ? path.join(nodeRoot, 'node', 'node.exe') : path.join(nodeRoot, 'node', 'bin', 'node');
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(bin, '#!/bin/sh\necho fake\n', { mode: 0o755 });
  return { teknik, nodeRoot };
}

test('the fixture manifest has the contract shape and verifies with the test key', async () => {
  const { checkManifest } = await load();
  const bytes = fs.readFileSync(path.join(FIX, 'core-pack.json'));
  const m = checkManifest(bytes, fs.readFileSync(path.join(FIX, 'core-pack.json.sig'), 'utf8'), fs.readFileSync(path.join(FIX, 'test-key.pub.b64'), 'utf8'), '9.9.9');
  assert.deepEqual(Object.keys(m), ['format', 'schema', 'version', 'pub_date', 'node', 'files']);
  assert.equal(m.format, 'teknik-core-pack');
  assert.equal(m.schema, 1);
  assert.match(m.pub_date, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
  for (const [t, f] of Object.entries(m.files)) {
    assert.ok(TARGETS.includes(t), t);
    assert.equal(f.url, `TeknikCorePack-${t}.tar.gz`);
    assert.match(f.sha256, /^[0-9a-f]{64}$/);
    assert.ok(Number.isSafeInteger(f.size) && f.size > 0);
  }
  // The fixture uses the prehashed form `tauri signer sign` writes.
  const sigText = Buffer.from(fs.readFileSync(path.join(FIX, 'core-pack.json.sig'), 'utf8'), 'base64').toString();
  assert.equal(Buffer.from(sigText.split('\n')[1], 'base64').subarray(0, 2).toString(), 'ED');
});

test('the signature is checked first: tampering, another key, the real updater key and no signature are refused', async () => {
  const { checkManifest } = await load();
  const bytes = fs.readFileSync(path.join(FIX, 'core-pack.json'));
  const sig = fs.readFileSync(path.join(FIX, 'core-pack.json.sig'), 'utf8');
  const pub = fs.readFileSync(path.join(FIX, 'test-key.pub.b64'), 'utf8');
  const bad = Buffer.from(bytes); bad[bad.indexOf('9')] = '8'.charCodeAt(0);
  assert.throws(() => checkManifest(bad, sig, pub, '9.9.9'), /signature does not match/);
  assert.throws(() => checkManifest(Buffer.from('not json'), sig, pub, '9.9.9'), /signature/);
  assert.throws(() => checkManifest(bytes, sig, makeKey().pubB64, '9.9.9'), /another key/);
  const conf = JSON.parse(fs.readFileSync(path.join(ROOT, 'desktop/src-tauri/tauri.conf.json'), 'utf8'));
  assert.throws(() => checkManifest(bytes, sig, conf.plugins.updater.pubkey, '9.9.9'), /signature/);
  assert.throws(() => checkManifest(bytes, '', pub, '9.9.9'), /signature/);
  // A changed trusted comment breaks the global signature.
  const lines = Buffer.from(sig, 'base64').toString().split('\n');
  lines[2] = 'trusted comment: timestamp:1\tfile:other.json';
  assert.throws(() => checkManifest(bytes, Buffer.from(lines.join('\n')).toString('base64'), pub, '9.9.9'), /trusted comment/);
});

test('version lock, newer schema and unsafe addresses are refused after a good signature', async () => {
  const { checkManifest, buildManifest } = await load();
  const k = makeKey();
  const files = { 'linux-x86_64': { sha256: 'a'.repeat(64), size: 10 } };
  const good = Buffer.from(JSON.stringify(buildManifest({ version: '1.2.3', files })));
  assert.equal(checkManifest(good, sign(k, good), k.pubB64, '1.2.3').version, '1.2.3');
  assert.equal(checkManifest(good, sign(k, good, { prehash: false }), k.pubB64, '1.2.3').version, '1.2.3', 'legacy Ed signatures are allowed, as the updater allows them');
  assert.throws(() => checkManifest(good, sign(k, good), k.pubB64, '1.2.4'), /This Teknik Core pack is for version 1\.2\.3; this app is 1\.2\.4/);
  const newer = Buffer.from(JSON.stringify({ ...JSON.parse(good), schema: 2 }));
  assert.throws(() => checkManifest(newer, sign(k, newer), k.pubB64, '1.2.3'), /newer Teknik/);
  for (const url of ['http://mirror.example/p.tar.gz', 'file:///etc/passwd', '../p.tar.gz', '/p.tar.gz']) {
    const m = JSON.parse(good); m.files['linux-x86_64'].url = url;
    const b = Buffer.from(JSON.stringify(m));
    assert.throws(() => checkManifest(b, sign(k, b), k.pubB64, '1.2.3'), /refused address/, url);
  }
  const m = JSON.parse(good); m.files['linux-x86_64'].url = 'https://mirror.example/p.tar.gz';
  const b = Buffer.from(JSON.stringify(m));
  assert.ok(checkManifest(b, sign(k, b), k.pubB64, '1.2.3'));
});

test('buildManifest: relative urls, sorted targets, bad entries refused', async () => {
  const { buildManifest } = await load();
  const m = buildManifest({ version: '1.2.3', pubDate: '2026-12-20T01:02:03.456Z', files: { 'windows-x86_64': { sha256: 'b'.repeat(64), size: 2 }, 'darwin-aarch64': { sha256: 'c'.repeat(64), size: 3 } } });
  assert.deepEqual(m, { format: 'teknik-core-pack', schema: 1, version: '1.2.3', pub_date: '2026-12-20T01:02:03Z', node: '20.20.2',
    files: { 'darwin-aarch64': { url: 'TeknikCorePack-darwin-aarch64.tar.gz', sha256: 'c'.repeat(64), size: 3 },
      'windows-x86_64': { url: 'TeknikCorePack-windows-x86_64.tar.gz', sha256: 'b'.repeat(64), size: 2 } } });
  assert.deepEqual(Object.keys(m.files), ['darwin-aarch64', 'windows-x86_64']);
  assert.throws(() => buildManifest({ version: '1', files: { 'linux-x86_64': { sha256: 'ABC', size: 1 } } }), /bad sha256/);
  assert.throws(() => buildManifest({ version: '1', files: { 'linux-x86_64': { sha256: 'a'.repeat(64), size: 0 } } }), /bad size/);
  assert.throws(() => buildManifest({ version: '1', files: { 'plan9-mips': { sha256: 'a'.repeat(64), size: 1 } } }), /unknown target/);
});

test('makePack: the tarball layout, pack.json, size and sha256', async () => {
  const { makePack, checkTarball, listTarball, sha256File } = await load();
  const dir = tmp('layout');
  for (const target of ['linux-x86_64', 'windows-aarch64']) {
    const { teknik, nodeRoot } = fakeSources(dir, target);
    const p = makePack({ target, version: '1.2.3', teknikDir: teknik, nodeRoot, out: path.join(dir, 'out') });
    assert.equal(path.basename(p.file), `TeknikCorePack-${target}.tar.gz`);
    assert.equal(p.size, fs.statSync(p.file).size);
    assert.equal(p.sha256, sha256File(p.file));
    const names = listTarball(p.file).map((e) => `${e.type} ${e.path}`);
    const node = target.startsWith('windows-') ? 'node/node.exe' : 'node/bin/node';
    for (const want of ['- pack.json', `- ${node}`, '- teknik/packages/core-runtime/main.js']) assert.ok(names.includes(want), `${target}: ${want} in ${names}`);
    assert.ok(names.every((n) => /^[-d] (pack\.json|node\/|teknik\/)/.test(n)), names.join('\n'));
    assert.deepEqual(JSON.parse(execFileSync('tar', ['-xzOf', p.file, 'pack.json'], { encoding: 'utf8' })), { format: 'teknik-core-pack', version: '1.2.3', target, node: '20.20.2' });
    assert.ok(checkTarball(p.file, { version: '1.2.3', target }) > 3);
    assert.throws(() => checkTarball(p.file, { version: '1.2.4', target }), /pack\.json does not match/);
    if (!target.startsWith('windows-')) {
      const x = tmp('x'); execFileSync('tar', ['-xzf', p.file, '-C', x]);
      assert.equal(fs.statSync(path.join(x, node)).mode & 0o111, 0o111, 'node stays executable');
    }
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

test('links never go into a pack: removed from the bundle, refused in a tarball', async () => {
  const { makePack, removeLinks, checkTarball } = await load();
  const dir = tmp('links');
  const { teknik, nodeRoot } = fakeSources(dir, 'linux-x86_64');
  fs.mkdirSync(path.join(teknik, 'node_modules', '.bin'), { recursive: true });
  fs.symlinkSync('../x/cli.js', path.join(teknik, 'node_modules', '.bin', 'x'));
  assert.throws(() => makePack({ target: 'linux-x86_64', version: '1.2.3', teknikDir: teknik, nodeRoot, out: path.join(dir, 'out') }), /not a plain file/);
  assert.equal(removeLinks(teknik), 1);
  makePack({ target: 'linux-x86_64', version: '1.2.3', teknikDir: teknik, nodeRoot, out: path.join(dir, 'out') });
  // A hand-made tarball with a link, or with something outside pack.json/node/teknik, is refused.
  const evil = path.join(dir, 'evil'); fs.mkdirSync(evil);
  fs.writeFileSync(path.join(evil, 'pack.json'), '{}'); fs.symlinkSync('/etc/passwd', path.join(evil, 'teknik'));
  execFileSync('tar', ['-czf', path.join(dir, 'link.tar.gz'), '-C', evil, 'pack.json', 'teknik']);
  assert.throws(() => checkTarball(path.join(dir, 'link.tar.gz'), { version: '1.2.3', target: 'linux-x86_64' }), /not a plain file/);
  fs.rmSync(path.join(evil, 'teknik')); fs.writeFileSync(path.join(evil, 'extra.txt'), 'x');
  execFileSync('tar', ['-czf', path.join(dir, 'extra.tar.gz'), '-C', evil, 'pack.json', 'extra.txt']);
  assert.throws(() => checkTarball(path.join(dir, 'extra.tar.gz'), { version: '1.2.3', target: 'linux-x86_64' }), /unexpected extra\.txt/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('end to end: built packs + signed manifest pass `verify`; a changed tarball fails it', async () => {
  const { makePack, buildManifest } = await load();
  const dir = tmp('e2e');
  const out = path.join(dir, 'out');
  const files = {};
  for (const target of ['linux-x86_64', 'darwin-aarch64']) {
    const { teknik, nodeRoot } = fakeSources(dir, target);
    const p = makePack({ target, version: '1.2.3', teknikDir: teknik, nodeRoot, out });
    files[target] = { sha256: p.sha256, size: p.size };
  }
  const bytes = Buffer.from(`${JSON.stringify(buildManifest({ version: '1.2.3', files }), null, 2)}\n`);
  fs.writeFileSync(path.join(out, 'core-pack.json'), bytes);
  const k = makeKey();
  fs.writeFileSync(path.join(out, 'core-pack.json.sig'), sign(k, bytes));
  fs.writeFileSync(path.join(dir, 'key.pub'), k.pubB64);
  const run = () => spawnSync(process.execPath, [SCRIPT, 'verify', '--dir', out, '--pubkey', `@${path.join(dir, 'key.pub')}`, '--version', '1.2.3'], { encoding: 'utf8' });
  let r = run();
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /signature ok, 2 packs ok/);
  const f = path.join(out, 'TeknikCorePack-darwin-aarch64.tar.gz');
  const buf = fs.readFileSync(f); buf[buf.length - 20] ^= 1; fs.writeFileSync(f, buf);
  r = run();
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /sha256 does not match/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('version lock at build time: the app, Cargo and package.json versions agree', async () => {
  const { appVersion } = await load();
  const v = appVersion();
  assert.equal(JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version, v, 'the runtime reports package.json');
  assert.match(fs.readFileSync(path.join(ROOT, 'desktop/src-tauri/Cargo.toml'), 'utf8'), new RegExp(`^version = "${v.replace(/\./g, '\\.')}"`, 'm'), 'CI checks the built pack against CARGO_PKG_VERSION');
});

test('the runtime lives in packages/core-runtime and the old Core app build points there', () => {
  assert.ok(fs.existsSync(path.join(ROOT, 'packages/core-runtime/main.js')));
  assert.ok(!fs.existsSync(path.join(ROOT, 'core-app/runtime')));
  assert.match(fs.readFileSync(path.join(ROOT, 'core-app/src-tauri/src/lib.rs'), 'utf8'), /join\("packages"\)\.join\("core-runtime"\)\.join\("main\.js"\)/);
  const { App } = require(path.join(ROOT, 'packages/core-runtime/main.js'));
  assert.equal(typeof App, 'function');
});

test('CI: the core-pack job builds every target, signs with the updater key on tags and checks the result in Rust', () => {
  const yml = fs.readFileSync(path.join(ROOT, '.github/workflows/apps.yml'), 'utf8');
  const job = yml.slice(yml.indexOf('\n  core-pack:'), yml.indexOf('\n  release:'));
  assert.ok(job.length > 100, 'core-pack job present');
  assert.match(job, /prepare-core-pack\.mjs build/);
  assert.match(job, /prepare-core-pack\.mjs verify/);
  assert.match(job, /secrets\.TAURI_SIGNING_PRIVATE_KEY\b/);
  assert.match(job, /cargo test[^\n]*core_here::pack/);
  assert.match(job, /TeknikCorePack-\*\.tar\.gz/);
  assert.match(job, /core-pack\.json\.sig/);
});
