'use strict';
// One release, one app (docs/plans/one-app.md 4.9, WP-D8): a v* tag publishes Teknik for every OS, the Core pack
// next to latest.json where the app looks for it (contracts section 29), and the farewell editor and Core app builds.
// Checks the workflows, updater-manifest.mjs --core-pack and the site's known file names agree with the app's code.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const SCRIPT = path.join(ROOT, 'desktop/scripts/updater-manifest.mjs');
const TARGETS = ['linux-x86_64', 'linux-aarch64', 'windows-x86_64', 'windows-aarch64', 'darwin-aarch64', 'darwin-x86_64'];
const APP_FILES = ['Teknik-windows-x64-setup.exe', 'Teknik-windows-x64.msi', 'Teknik-linux-x86_64.AppImage', 'Teknik-linux-amd64.deb', 'Teknik-macos-universal.app.tar.gz'];

// A job's block in a workflow file: from "  <name>:" to the next top-level job.
function job(yml, name) {
  const start = yml.indexOf(`\n  ${name}:\n`);
  assert.ok(start >= 0, `job ${name}`);
  const rest = yml.slice(start + 1);
  const next = rest.slice(3).search(/\n {2}[a-z][\w-]*:\n/);
  return next < 0 ? rest : rest.slice(0, next + 3);
}

function releaseDir({ version = '1.2.3', drop = [], sizeOff = null, url = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-rel-'));
  for (const f of APP_FILES) { fs.writeFileSync(path.join(dir, f), 'x'); fs.writeFileSync(path.join(dir, `${f}.sig`), 'sig'); }
  const files = {};
  for (const t of TARGETS) {
    if (drop.includes(t)) continue;
    const name = `TeknikCorePack-${t}.tar.gz`;
    const data = Buffer.alloc(100 + t.length, 1);
    fs.writeFileSync(path.join(dir, name), data);
    files[t] = { url: t === 'linux-x86_64' && url ? url : name, sha256: 'a'.repeat(64), size: data.length + (t === sizeOff ? 1 : 0) };
  }
  fs.writeFileSync(path.join(dir, 'core-pack.json'), JSON.stringify({ format: 'teknik-core-pack', schema: 1, version, pub_date: '2026-12-20T00:00:00Z', node: '20.20.2', files }));
  fs.writeFileSync(path.join(dir, 'core-pack.json.sig'), 'sig');
  return dir;
}
const run = (dir, ...extra) => execFileSync(process.execPath, [SCRIPT, dir, 'v1.2.3', ...extra], { encoding: 'utf8', stdio: 'pipe' });

test('updater-manifest --core-pack accepts a release whose pack sits next to latest.json', () => {
  const dir = releaseDir();
  const m = JSON.parse(run(dir, '--core-pack'));
  assert.equal(m.version, '1.2.3');
  assert.match(m.platforms['linux-x86_64'].url, /\/releases\/download\/v1\.2\.3\/Teknik-linux-x86_64\.AppImage$/);
  // Without the flag (the farewell editor and Core app manifests) the pack is not looked at.
  fs.rmSync(path.join(dir, 'core-pack.json'));
  assert.equal(JSON.parse(run(dir)).version, '1.2.3');
});

test('updater-manifest --core-pack refuses anything the app would refuse or not find', () => {
  const cases = [
    [releaseDir({ version: '1.2.2' }), /is for 1\.2\.2, this release is 1\.2\.3/],
    [releaseDir({ drop: ['windows-aarch64'] }), /no pack for windows-aarch64/],
    [releaseDir({ sizeOff: 'darwin-x86_64' }), /darwin-x86_64: .* size does not match/],
    [releaseDir({ url: 'https://elsewhere.example/p.tar.gz' }), /not a pack file in this release/],
    [releaseDir({ url: '../TeknikCorePack-linux-x86_64.tar.gz' }), /not a pack file in this release/],
  ];
  const noSig = releaseDir(); fs.rmSync(path.join(noSig, 'core-pack.json.sig')); cases.push([noSig, /missing .*core-pack\.json\.sig/]);
  const noFile = releaseDir(); fs.rmSync(path.join(noFile, 'TeknikCorePack-linux-aarch64.tar.gz')); cases.push([noFile, /linux-aarch64: .* is not in/]);
  const noManifest = releaseDir(); fs.rmSync(path.join(noManifest, 'core-pack.json')); cases.push([noManifest, /missing .*core-pack\.json/]);
  for (const [dir, want] of cases) {
    let err = '';
    try { run(dir, '--core-pack'); } catch (e) { err = String(e.stderr); }
    assert.match(err, want, `${dir}: ${err}`);
  }
});

test('the names the release publishes are the ones the app and the pack script use', () => {
  const pack = read('desktop/src-tauri/src/core_here/pack.rs');
  const runtime = read('desktop/src-tauri/src/core_here/runtime.rs');
  const script = read('desktop/scripts/prepare-core-pack.mjs');
  const conf = JSON.parse(read('desktop/src-tauri/tauri.conf.json'));
  assert.match(pack, /pub const MANIFEST_NAME: &str = "core-pack\.json";/);
  assert.match(pack, /format!\("\{\}\.sig", manifest\.as_str\(\)\)/, 'signature = manifest address + .sig');
  assert.match(runtime, /pack::manifest_url\(&feed\(app\)\?\)/, 'the manifest is looked up next to the update feed');
  assert.match(script, /tarballName = \(target\) => `TeknikCorePack-\$\{target\}\.tar\.gz`/);
  for (const t of TARGETS) assert.ok(pack.includes(`Some("${t}")`), `app knows ${t}`);
  // The built-in feed is latest.json in the newest release, so core-pack.json must be published in that same release.
  assert.match(conf.plugins.updater.endpoints[0], /\/releases\/latest\/download\/latest\.json$/);
});

test('apps.yml: a tag builds every OS and the pack, and the release publishes the pack beside latest.json', () => {
  const yml = read('.github/workflows/apps.yml');
  for (const j of ['linux', 'windows', 'macos', 'android', 'android-smoke', 'ios', 'core-pack', 'release']) job(yml, j);
  const rel = job(yml, 'release');
  assert.match(rel, /needs: \[linux, windows, macos, android, android-smoke, ios, core-pack\]/);
  assert.match(rel, /always\(\) && startsWith\(github\.ref, 'refs\/tags\/v'\)/, 'publishes from tags only');
  assert.match(rel, /-name 'TeknikCorePack-\*\.tar\.gz' -o -name 'core-pack\.json' -o -name 'core-pack\.json\.sig'/);
  assert.match(rel, /updater-manifest\.mjs out "\$TAG" --core-pack > out\/latest\.json/);
  assert.match(rel, /prepare-core-pack\.mjs verify --dir out --pubkey/);
  assert.match(rel, /tauri\.conf\.json'\)\.version/, 'tag checked against the app version');
  assert.match(rel, /files: out\/\*/);
  const cp = job(yml, 'core-pack');
  assert.match(cp, /prepare-core-pack\.mjs build --out core-pack/);
  assert.match(cp, /core-pack\/TeknikCorePack-\*\.tar\.gz/);
});

test('editor.yml and core-app.yml still build the farewell versions and add them to the same release', () => {
  for (const [file, prefix, feed] of [['editor.yml', 'TeknikCode', 'latest-code.json'], ['core-app.yml', 'TeknikCore', 'latest-core.json']]) {
    const yml = read(`.github/workflows/${file}`);
    assert.match(yml, /tags: \['v\*'\]/, file);
    for (const j of ['linux', 'windows', 'macos', 'release']) job(yml, j);
    const rel = job(yml, 'release');
    assert.ok(rel.includes(`updater-manifest.mjs out "`) && rel.includes(`${prefix} > out/${feed}`), `${file} writes ${feed}`);
    assert.ok(!rel.includes('--core-pack'), `${file}: the pack belongs to Teknik only`);
    assert.match(rel, /gh release view "\$TAG"/, `${file} waits for the apps release`);
    assert.match(yml, /Farewell build/, file);
  }
});

test('the site redirects every file the release publishes, old app names included', () => {
  const { KNOWN_FILES } = require('../site/src/releases');
  for (const t of TARGETS) assert.ok(KNOWN_FILES.has(`TeknikCorePack-${t}.tar.gz`), t);
  for (const f of ['core-pack.json', 'core-pack.json.sig', 'latest.json', 'SHA256SUMS', 'teknik-chrome.zip', 'teknik-firefox.zip', ...APP_FILES.filter((f) => !f.endsWith('.app.tar.gz')), 'Teknik-macos-universal.dmg', 'Teknik-android-arm64.apk']) {
    assert.ok(KNOWN_FILES.has(f), f);
  }
  // Farewell names stay known for two releases after the merge, so old links keep working.
  for (const p of ['TeknikCode', 'TeknikCore']) {
    for (const s of ['-windows-x64-setup.exe', '-windows-x64.msi', '-macos-universal.dmg', '-linux-x86_64.AppImage', '-linux-amd64.deb', '-SHA256SUMS']) assert.ok(KNOWN_FILES.has(p + s), p + s);
  }
  assert.ok(KNOWN_FILES.has('latest-code.json') && KNOWN_FILES.has('latest-core.json'));
});

test('apps.yml: iOS builds an unsigned IPA (Payload/Teknik.app) without an Apple account, and a tag publishes it', () => {
  const yml = read('.github/workflows/apps.yml');
  const ios = job(yml, 'ios');
  assert.match(ios, /runs-on: macos-latest/);
  assert.match(ios, /targets: 'aarch64-apple-ios'/);
  assert.match(ios, /npm run ios:init/);
  assert.match(ios, /npm run ios:unsigned/);
  assert.doesNotMatch(ios, /secrets\.|APPLE_|DEVELOPMENT_TEAM/, 'no Apple account, no secrets');
  assert.match(ios, /Payload\/Teknik\\\.app\/Info\\\.plist/, 'the package layout is checked');
  assert.match(ios, /CFBundleIdentifier/); assert.match(ios, /NSMicrophoneUsageDescription/); assert.match(ios, /lipo -info .* arm64/);
  assert.match(ios, /Authority=/, 'refuses a build that is signed with a certificate');
  assert.match(ios, /::notice title=iOS IPA::/, 'the size and layout are readable without signing in');
  assert.match(ios, /OUT="out\/Teknik-\$\{GITHUB_REF_NAME\/\/\\\/\/-\}-ios-unsigned\.ipa"/);
  assert.match(ios, /name: teknik-ios\n\s+path: desktop\/out\/\*\.ipa/);
  const pkg = JSON.parse(read('desktop/package.json'));
  assert.match(pkg.scripts['ios:unsigned'], /tauri ios build --target aarch64 --no-sign --ci/);
  assert.match(pkg.scripts['ios:init'], /tauri ios init --ci/);
  assert.match(read('desktop/src-tauri/Info.ios.plist'), /<key>NSMicrophoneUsageDescription<\/key>/);
  // The commented-out paid TestFlight job is gone; a tag puts the IPA in the release under a stable name.
  assert.doesNotMatch(yml, /# ios:|TestFlight|app-store-connect/);
  const rel = job(yml, 'release');
  assert.match(rel, /pick '\*-ios-unsigned\.ipa' Teknik-ios-unsigned\.ipa/);
  // The IPA never holds the release back (no Mac runner shows as a failed iOS job); everything else must succeed.
  assert.doesNotMatch(rel.split('runs-on')[0], /needs\.ios\.result/);
  assert.match(rel, /needs: \[[^\]]*\bios\b/, 'the release still waits for the iOS job to finish');
  for (const j of ['linux', 'windows', 'macos', 'android', 'android-smoke', 'core-pack']) assert.match(rel, new RegExp(`needs\\.${j}\\.result == 'success'`), `${j} must succeed`);
  assert.match(rel, /if \[ "\$IOS_RESULT" = success \]; then pick/);
  assert.match(rel, /sideload Teknik-ios-unsigned\.ipa/);
  assert.match(rel, /every 7 days/);
  const { KNOWN_FILES, IOS } = require('../site/src/releases');
  assert.equal(IOS.file, 'Teknik-ios-unsigned.ipa');
  assert.ok(KNOWN_FILES.has('Teknik-ios-unsigned.ipa'));
  // Pushes that touch the phone code build it too (the artifact is how a branch checks the IPA).
  assert.match(yml, /paths: \[[^\]]*'desktop\/mobile\/\*\*'/);
});
