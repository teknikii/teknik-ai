'use strict';
// Desktop auto-update: config consistency + latest.json generation with minisign-format signatures
// (the same format `tauri signer sign` writes), verified the way the Tauri updater verifies them.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const conf = JSON.parse(fs.readFileSync(path.join(ROOT, 'desktop/src-tauri/tauri.conf.json'), 'utf8'));
const cargo = fs.readFileSync(path.join(ROOT, 'desktop/src-tauri/Cargo.toml'), 'utf8');
// The desktop crate keeps its updater in src/{prefs,updates}.rs since the Code view merge (WP-D2).
const rustSrc = (app) => ['lib.rs', 'prefs.rs', 'updates.rs']
  .map((f) => path.join(ROOT, app, 'src-tauri/src', f))
  .filter((f) => fs.existsSync(f))
  .map((f) => fs.readFileSync(f, 'utf8'))
  .join('\n');
const lib = rustSrc('desktop');

// minisign helpers (legacy "Ed" algorithm: signs the file bytes directly)
function makeKey() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const keyId = crypto.randomBytes(8);
  const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(12);
  const pubLine = Buffer.concat([Buffer.from('Ed'), keyId, raw]).toString('base64');
  const pubFile = `untrusted comment: minisign public key\n${pubLine}\n`;
  return { privateKey, keyId, pubB64: Buffer.from(pubFile).toString('base64') };
}
function signFile(k, file) {
  const data = fs.readFileSync(file);
  const sig = crypto.sign(null, data, k.privateKey);
  const sigLine = Buffer.concat([Buffer.from('Ed'), k.keyId, sig]).toString('base64');
  const trusted = `timestamp:${Math.floor(Date.now() / 1000)}\tfile:${path.basename(file)}`;
  const g = crypto.sign(null, Buffer.concat([sig, Buffer.from(trusted)]), k.privateKey).toString('base64');
  const text = `untrusted comment: signature from tauri secret key\n${sigLine}\ntrusted comment: ${trusted}\n${g}\n`;
  fs.writeFileSync(`${file}.sig`, Buffer.from(text).toString('base64'));
}
function verify(pubB64, signatureB64, data) {
  const pub = Buffer.from(Buffer.from(pubB64, 'base64').toString('utf8').split('\n')[1], 'base64');
  const key = crypto.createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), pub.subarray(10)]), format: 'der', type: 'spki' });
  const lines = Buffer.from(signatureB64, 'base64').toString('utf8').split('\n');
  const sig = Buffer.from(lines[1], 'base64');
  if (!sig.subarray(2, 10).equals(pub.subarray(2, 10))) return false;
  const msg = sig.subarray(0, 2).toString() === 'ED' ? crypto.createHash('blake2b512').update(data).digest() : data;
  return crypto.verify(null, msg, key, sig.subarray(10, 74));
}

test('updater is configured: signed artifacts, stable endpoint, minisign public key', () => {
  assert.equal(conf.bundle.createUpdaterArtifacts, true);
  const u = conf.plugins.updater;
  assert.deepEqual(u.endpoints, ['https://github.com/teknikii/teknik-ai/releases/latest/download/latest.json']);
  const pubText = Buffer.from(u.pubkey, 'base64').toString('utf8');
  assert.match(pubText, /^untrusted comment: minisign public key/);
  assert.equal(Buffer.from(pubText.split('\n')[1], 'base64').length, 42, 'Ed + key id + 32-byte key');
  const keyFile = path.join(ROOT, 'secrets/tauri-updater.key.pub');
  if (fs.existsSync(keyFile)) assert.equal(fs.readFileSync(keyFile, 'utf8').trim(), u.pubkey, 'matches the server copy of the key');
});

test('updater code is desktop-only and always asks before installing', () => {
  assert.match(cargo, /cfg\(not\(any\(target_os = "android", target_os = "ios"\)\)\)'\.dependencies\][\s\S]*tauri-plugin-updater/);
  assert.match(lib, /#\[cfg\(desktop\)\]\s*mod updates/);
  const check = lib.slice(lib.indexOf('pub async fn check'));
  assert.ok(check.indexOf('ask(app, "Update available"') < check.indexOf('download_and_install'), 'asks first');
  assert.match(lib, /"Install and restart", Some\("Later"\)/);
});

test('latest.json lists every desktop install type with a verifiable signature', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-upd-'));
  const k = makeKey();
  const files = ['Teknik-windows-x64-setup.exe', 'Teknik-windows-x64.msi', 'Teknik-linux-x86_64.AppImage', 'Teknik-linux-amd64.deb', 'Teknik-macos-universal.app.tar.gz'];
  for (const f of files) { fs.writeFileSync(path.join(dir, f), crypto.randomBytes(2048)); signFile(k, path.join(dir, f)); }
  const out = execFileSync(process.execPath, [path.join(ROOT, 'desktop/scripts/updater-manifest.mjs'), dir, 'v1.2.3'], { encoding: 'utf8' });
  const m = JSON.parse(out);
  assert.equal(m.version, '1.2.3');
  assert.deepEqual(Object.keys(m.platforms).sort(), ['darwin-aarch64', 'darwin-x86_64', 'linux-x86_64', 'linux-x86_64-appimage', 'linux-x86_64-deb', 'windows-x86_64', 'windows-x86_64-msi', 'windows-x86_64-nsis']);
  for (const [name, e] of Object.entries(m.platforms)) {
    assert.match(e.url, /^https:\/\/github\.com\/teknikii\/teknik-ai\/releases\/download\/v1\.2\.3\//, name);
    const data = fs.readFileSync(path.join(dir, path.basename(e.url)));
    assert.ok(verify(k.pubB64, e.signature, data), `${name} signature verifies`);
  }
  // a tampered download must not verify
  const deb = m.platforms['linux-x86_64-deb'];
  assert.equal(verify(k.pubB64, deb.signature, Buffer.concat([fs.readFileSync(path.join(dir, 'Teknik-linux-amd64.deb')), Buffer.from('x')])), false);
  // a missing signature is an error, not a silent gap
  fs.rmSync(path.join(dir, 'Teknik-linux-amd64.deb.sig'));
  assert.throws(() => execFileSync(process.execPath, [path.join(ROOT, 'desktop/scripts/updater-manifest.mjs'), dir, 'v1.2.3'], { stdio: 'pipe' }));
});

// Every app checks for updates on its own only while the user allows it, and a fork can point it at its own feed.
for (const app of ['desktop', 'core-app', 'editor']) {
  test(`${app}: automatic update checks have an off switch, read before every check; the feed can be replaced`, () => {
    const src = rustSrc(app);
    const autoCalls = [...src.matchAll(/updates::check\(&handle, false\)/g)];
    assert.ok(autoCalls.length >= 1, 'has an automatic check');
    for (const m of autoCalls) {
      const before = src.slice(Math.max(0, m.index - 120), m.index);
      assert.match(before, /if prefs::auto_check\(&handle\) \{\s*$/, 'the automatic check is guarded by the setting');
    }
    assert.match(src, /fn auto_check</);
    assert.match(src, /TEKNIK_UPDATE_URL/);
    assert.match(src, /updater_builder\(\)\.endpoints\(vec!\[url\]\)/);
    assert.doesNotMatch(src, /6 \* 60 \* 60/, 'no 6-hour checks');
    assert.match(src, /24 \* 60 \* 60/);
  });
}

test('each app shows the switch and a manual check', () => {
  const desk = fs.readFileSync(path.join(ROOT, 'desktop/src-tauri/src/lib.rs'), 'utf8');
  assert.match(desk, /CheckMenuItemBuilder::with_id\("auto-updates", "Check for updates automatically"\)/);
  assert.match(desk, /"check-updates", "Check for updates\.\.\."/);
  const coreUi = fs.readFileSync(path.join(ROOT, 'desktop/computer/ui.js'), 'utf8');
  assert.match(coreUi, /'Check for updates automatically'/); assert.match(coreUi, /checkUpdates: 'check_updates'/); assert.match(coreUi, /native\('checkUpdates'\)/);
  const coreLib = fs.readFileSync(path.join(ROOT, 'core-app/src-tauri/src/lib.rs'), 'utf8');
  assert.match(coreLib, /generate_handler!\[[^\]]*check_updates/);
  const ed = fs.readFileSync(path.join(ROOT, 'desktop/code/src/settings.js'), 'utf8');
  assert.match(ed, /'Check for updates automatically'/);
  const edLib = fs.readFileSync(path.join(ROOT, 'editor/src-tauri/src/lib.rs'), 'utf8');
  assert.match(edLib, /get_auto_updates, set_auto_updates/);
  // The Code view's Settings > Updates now talks to the one desktop updater.
  assert.match(desk, /updates::check_updates,\s*updates::get_auto_updates,\s*updates::set_auto_updates/);
  const settings = require('../packages/core-runtime/settings.js');
  assert.deepEqual(settings.defaults().updates, { auto: true });
});
