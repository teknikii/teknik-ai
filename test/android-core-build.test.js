'use strict';
// Teknik Core on Android, AC1 (docs/plans/android-core.md, contracts section 47): what goes into the APK and how the
// generated Android project is set up for it. No Android SDK, Kotlin or Gradle on the test host: these check the
// scripts' output and keep the native files, the runtime and CI in step. The emulator smoke test (apps.yml,
// android-smoke) starts it for real.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { pathToFileURL } = require('url');

const ROOT = path.join(__dirname, '..');
const load = (rel) => import(pathToFileURL(path.join(ROOT, rel)).href);
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

// The file names inside llama.cpp's b13584 android-arm64 release (tar -tzf), the tools besides the server included.
const RELEASE = ['libggml-cpu-android_armv8.2_1.so', 'libllama-server-impl.so', 'libggml-cpu-android_armv9.2_2.so', 'llama-imatrix', 'llama-tts', 'llama-cli',
  'llama-llava-cli', 'libggml-cpu-android_armv9.2_1.so', 'LICENSE', 'llama-gemma3-cli', 'llama-bench', 'llama-server', 'llama-fit-params', 'llama-minicpmv-cli',
  'llama-gguf-split', 'libggml.so', 'llama-qwen2vl-cli', 'libggml-cpu-android_armv8.6_1.so', 'llama-mtmd-debug', 'libggml-cpu-android_armv9.0_1.so',
  'libllama-bench-impl.so', 'llama-tokenize', 'llama-results', 'libllama-fit-params-impl.so', 'libggml-cpu-android_armv8.0_1.so', 'libllama-batched-bench-impl.so',
  'libllama-common.so', 'libllama.so', 'llama-quantize', 'libllama-quantize-impl.so', 'libllama-perplexity-impl.so', 'llama-completion', 'llama-perplexity',
  'libggml-rpc.so', 'llama-mtmd-cli', 'ggml-rpc-server', 'llama', 'libggml-cpu-android_armv8.2_2.so', 'libggml-base.so', 'libmtmd.so', 'libllama-cli-impl.so',
  'libllama-completion-impl.so', 'llama-batched-bench'];

test('pins: nodejs-mobile 18.20.4, llama.cpp android-arm64, llama-swap at a fixed commit, each with a sha256', async () => {
  const c = await load('desktop/scripts/android-core.mjs');
  assert.equal(c.NODEJS_MOBILE.version, '18.20.4');
  assert.match(c.NODEJS_MOBILE.url, /^https:\/\/github\.com\/nodejs-mobile\/nodejs-mobile\/releases\/download\/v18\.20\.4\/nodejs-mobile-v18\.20\.4-android\.zip$/);
  assert.match(c.LLAMA_CPP.url, new RegExp(`/releases/download/${c.LLAMA_CPP.build}/llama-${c.LLAMA_CPP.build}-bin-android-arm64\\.tar\\.gz$`));
  for (const p of [c.NODEJS_MOBILE, c.LLAMA_CPP]) { assert.match(p.sha256, /^[0-9a-f]{64}$/); assert.ok(p.size > 1e6); }
  assert.match(c.LLAMA_SWAP.commit, /^[0-9a-f]{40}$/);
  // The workflow builds the same llama-swap commit the script names.
  const yml = read('.github/workflows/apps.yml');
  assert.ok(yml.includes(c.LLAMA_SWAP.commit), 'apps.yml checks out the pinned llama-swap commit');
  assert.ok(!fs.existsSync(path.join(ROOT, 'desktop', 'nodejs-mobile-v18.20.4-android.zip')), 'downloads are never committed');
});

test('llama.cpp: llama-server becomes libllama-server.so beside the libraries it needs; other tools stay out', async () => {
  const c = await load('desktop/scripts/android-core.mjs');
  const plan = c.llamaPlan(RELEASE);
  assert.deepEqual(plan[0], { from: 'llama-server', to: 'libllama-server.so' });
  const to = plan.map((p) => p.to);
  for (const l of c.LLAMA_LIBS) assert.ok(to.includes(l), l);
  assert.equal(to.filter((n) => /^libggml-cpu-android_/.test(n)).length, 7, 'every CPU back end (ggml picks one at start)');
  for (const n of to) assert.match(n, /^lib[\w.+-]+\.so$/, `${n}: Android installs only lib*.so files`);
  for (const n of ['libggml-rpc.so', 'libllama-bench-impl.so', 'llama-cli', 'llama-quantize']) assert.ok(!to.includes(n), `${n} is not needed`);
  assert.throws(() => c.llamaPlan(RELEASE.filter((n) => n !== 'libmtmd.so')), /no libmtmd\.so/);
  assert.throws(() => c.llamaPlan(RELEASE.filter((n) => n !== 'llama-server')), /no llama-server/);
  assert.throws(() => c.llamaPlan(RELEASE.filter((n) => !/cpu-android/.test(n))), /CPU back end/);
});

test('ELF check: the libraries a program needs are read from the file; anything missing is named', async () => {
  const c = await load('desktop/scripts/android-core.mjs');
  const node = fs.readFileSync(process.execPath); // a real 64-bit ELF on this Linux host
  const needed = c.elfNeeded(node);
  assert.ok(needed.some((n) => /^libc\.so/.test(n)), `node needs libc: ${needed.join(' ')}`);
  assert.throws(() => c.elfNeeded(Buffer.from('#!/bin/sh\n'.padEnd(80, ' '))), /not an ELF/);
  const missing = c.missingLibs(new Map([['libnode-test.so', node]]));
  assert.ok(missing.some((m) => m.startsWith('libc.so.6 (needed by libnode-test.so)')), missing.join(', '));
  assert.ok(c.SYSTEM_LIBS.includes('libc.so') && c.SYSTEM_LIBS.includes('liblog.so'));
  assert.ok(!c.SYSTEM_LIBS.includes('libc++_shared.so'), 'libnode.so needs libc++_shared.so: it ships with the app');
});

test('APK check: every piece for arm64; Node and Core only for the x86_64 emulator build', async () => {
  const c = await load('desktop/scripts/android-core.mjs');
  const arm = ['lib/arm64-v8a/libnode.so', 'lib/arm64-v8a/libteknikcore.so', 'lib/arm64-v8a/libc++_shared.so', 'assets/teknik-core.zip', 'assets/teknik-core.json',
    'lib/arm64-v8a/libllama-server.so', 'lib/arm64-v8a/libllama-swap.so', ...c.LLAMA_LIBS.map((l) => `lib/arm64-v8a/${l}`), 'lib/arm64-v8a/libggml-cpu-android_armv8.0_1.so', 'lib/arm64-v8a/libapp_lib.so'];
  assert.deepEqual(c.checkEntries(arm, 'arm64-v8a').missing, []);
  assert.deepEqual(c.checkEntries(arm.filter((e) => !e.endsWith('libllama-swap.so')), 'arm64-v8a').missing, ['lib/arm64-v8a/libllama-swap.so']);
  assert.deepEqual(c.checkEntries(arm.filter((e) => !/cpu-android/.test(e)), 'arm64-v8a').missing, ['lib/arm64-v8a/libggml-cpu-android_*.so']);
  assert.deepEqual(c.checkEntries(arm.filter((e) => !e.includes('c++_shared')), 'arm64-v8a').missing, ['lib/arm64-v8a/libc++_shared.so']);
  const x86 = ['lib/x86_64/libnode.so', 'lib/x86_64/libteknikcore.so', 'lib/x86_64/libc++_shared.so', 'assets/teknik-core.zip', 'assets/teknik-core.json'];
  assert.deepEqual(c.checkEntries(x86, 'x86_64').missing, [], 'no model server on the emulator');
  assert.deepEqual(c.checkEntries(x86.slice(1), 'x86_64').missing, ['lib/x86_64/libnode.so']);
  // A real zip (an APK is one): the entry list comes from its central directory.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-apk-'));
  for (const e of x86) { fs.mkdirSync(path.join(tmp, 'in', path.dirname(e)), { recursive: true }); fs.writeFileSync(path.join(tmp, 'in', e), 'x'.repeat(1000)); }
  execFileSync('zip', ['-q', '-r', path.join(tmp, 'app.apk'), 'lib', 'assets'], { cwd: path.join(tmp, 'in') });
  const r = c.checkApk(path.join(tmp, 'app.apk'), 'x86_64', { engine: false });
  assert.deepEqual(r.missing, []);
  assert.equal(r.libs.size, 3000);
  assert.equal(r.core.size, 1000);
  assert.ok(c.zipEntries(fs.readFileSync(path.join(tmp, 'app.apk'))).some((e) => e.name === 'assets/teknik-core.json'));
  assert.throws(() => c.zipEntries(Buffer.from('not a zip at all, not at all')), /not a zip/);
});

const MANIFEST = `<?xml version="1.0" encoding="utf-8"?>
<manifest xmlns:android="http://schemas.android.com/apk/res/android">
    <uses-permission android:name="android.permission.INTERNET" />
    <application
        android:icon="@mipmap/ic_launcher"
        android:usesCleartextTraffic="\${usesCleartextTraffic}">
        <activity android:name=".MainActivity" android:exported="true">
            <intent-filter>
                <action android:name="android.intent.action.MAIN" />
                <category android:name="android.intent.category.LAUNCHER" />
            </intent-filter>
        </activity>
    </application>
</manifest>
`;

test('manifest: the :core foreground service, its permissions and the network config, in a block of its own', async () => {
  const s = await load('desktop/scripts/android-setup.mjs');
  const xml = s.coreManifest(s.manifest(MANIFEST));
  assert.equal(s.coreManifest(xml), xml, 'running it twice changes nothing');
  const svc = xml.match(/<service\b[^>]*>/)[0];
  assert.match(svc, /android:name="\.CoreService"/);
  assert.match(svc, /android:process=":core"/, 'its own process: a crash in Node never takes the window with it');
  assert.match(svc, /android:exported="false"/, 'no other app can start or stop it');
  assert.match(svc, /android:foregroundServiceType="specialUse"/);
  assert.match(xml, /PROPERTY_SPECIAL_USE_FGS_SUBTYPE/);
  for (const p of ['FOREGROUND_SERVICE', 'FOREGROUND_SERVICE_SPECIAL_USE']) assert.ok(xml.includes(`"android.permission.${p}"`), p);
  assert.match(xml.match(/<application\b[^>]*>/)[0], /android:networkSecurityConfig="@xml\/network_security_config"/);
  // The rest of the WP-M1 setup is still there (the other helper's blocks are untouched).
  assert.match(xml, /android.intent.action.SEND/);
  assert.match(xml, /EmojiCompatInitializer/);
  const net = read('desktop/mobile/android/core/network_security_config.xml');
  // Plain http is permitted here and limited to the owner's own network by the app (android-plain-http.test.js).
  assert.match(net, /base-config cleartextTrafficPermitted="true"/);
});

test('gradle: CMake shim with the shared C++ library, native libraries extracted, smoke flag off unless asked', async () => {
  const s = await load('desktop/scripts/android-setup.mjs');
  const kts = 'android {\n    compileSdk = 36\n}\ndependencies {\n    implementation("androidx.webkit:webkit:1.14.0")\n}\n';
  const out = s.coreGradle(s.gradle(kts));
  assert.equal(s.coreGradle(out), out, 'running it twice changes nothing');
  assert.ok(out.startsWith('android {\n    compileSdk = 36\n}'), "Tauri's own block is left as it was");
  const block = out.slice(out.indexOf(s.CORE_GRADLE_MARK));
  assert.match(block, /cmake \{ path = file\("src\/main\/cpp\/CMakeLists\.txt"\) \}/);
  assert.match(block, /-DANDROID_STL=c\+\+_shared/);
  assert.match(block, /useLegacyPackaging = true/, 'extractNativeLibs: Android runs programs only from the extracted folder');
  assert.match(block, /"TEKNIK_SMOKE", if \(project\.findProperty\("teknikSmoke"\) == "true"\) "true" else "false"/);
  assert.match(block, /buildConfig = true/);
  assert.match(out, /implementation\("androidx\.core:core-ktx:/);
});

test('files: CoreService and CoreBridge in the app package, the JNI name matches, nothing left to fill in', async () => {
  const s = await load('desktop/scripts/android-setup.mjs');
  const files = s.coreFiles('sh.teknik.app', path.join('src', 'main', 'java', 'sh', 'teknik', 'app'));
  const kt = files[path.join('src', 'main', 'java', 'sh', 'teknik', 'app', 'CoreService.kt')];
  const bridge = files[path.join('src', 'main', 'java', 'sh', 'teknik', 'app', 'CoreBridge.kt')];
  const cpp = files[path.join('src', 'main', 'cpp', 'teknik_core.cpp')];
  assert.match(kt, /^package sh\.teknik\.app\n/);
  assert.match(bridge, /^package sh\.teknik\.app\n/);
  for (const t of Object.values(files)) assert.doesNotMatch(t, /__PACKAGE__|__JNI_START__/);
  assert.match(cpp, /JNICALL Java_sh_teknik_app_CoreService_startNode\(JNIEnv\* env, jobject \/\* service \*\/, jobjectArray args, jstring log_path\)/);
  assert.match(kt, /private external fun startNode\(args: Array<String>, logPath: String\): Int/);
  assert.equal(s.jniStart('a.my_app'), 'Java_a_my_1app_CoreService_startNode');
  assert.match(files[path.join('src', 'main', 'cpp', 'CMakeLists.txt')], /add_library\(teknikcore SHARED teknik_core\.cpp\)/);
  assert.match(kt, /System\.loadLibrary\("node"\)[\s\S]*System\.loadLibrary\("teknikcore"\)/, 'libnode first, then the shim');
});

test('native side and runtime agree: arguments, file names, assets, the page channel', async () => {
  const c = await load('desktop/scripts/android-core.mjs');
  const kt = read('desktop/mobile/android/core/CoreService.kt');
  const bridge = read('desktop/mobile/android/core/CoreBridge.kt');
  const main = read('packages/core-runtime/main.js');
  for (const a of ['--data', '--resources', '--bin', '--ready-file', '--no-stdin']) {
    assert.ok(kt.includes(`"${a}"`), `CoreService passes ${a}`);
    assert.ok(main.includes(a.slice(2)), `main.js reads ${a}`);
  }
  assert.ok(kt.includes('teknik/packages/core-runtime/main.js'), 'the bundle unpacks to teknik/ (prepare-core-pack layout)');
  assert.ok(kt.includes(`"${c.ASSET_ZIP}"`) && kt.includes(`"${c.ASSET_JSON}"`));
  assert.match(kt, /\/quit/, 'Stop asks the runtime to quit (the database closes cleanly)');
  assert.match(kt, /x-teknik-control/);
  assert.match(kt, /LD_LIBRARY_PATH/, 'llama-server finds its libraries in the native library folder');
  assert.match(kt, /START_NOT_STICKY/);
  assert.match(kt, /canonicalPath\.startsWith\(base\)/, 'no file from the bundle lands outside its folder');
  // Only the app's own page gets the channel (and with it the token).
  assert.match(bridge, /addWebMessageListener\(webView, CHANNEL, setOf\(PAGE_ORIGIN\)\)/);
  assert.match(bridge, /PAGE_ORIGIN = "http:\/\/tauri\.localhost"/);
  assert.match(bridge, /isMainFrame && trusted\(origin\)/);
  assert.match(bridge, /BuildConfig\.TEKNIK_SMOKE/, 'the smoke start exists only in the smoke build');
  // MainActivity: three one-line calls, in blocks of their own (the phone link work changes the same file).
  const act = read('desktop/mobile/android/MainActivity.kt');
  assert.equal((act.match(/CoreBridge\.(install|onIntent)\(/g) || []).length, 3, 'three calls into CoreBridge, nothing else changed');
  assert.match(act, /CoreBridge\.install\(this, webView\)/);
});

test('android-setup --check writes the Core files into a generated project', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-gen-'));
  const java = path.join(tmp, 'app', 'src', 'main', 'java', 'sh', 'teknik', 'app');
  fs.mkdirSync(java, { recursive: true });
  fs.writeFileSync(path.join(tmp, 'app', 'src', 'main', 'AndroidManifest.xml'), MANIFEST);
  fs.writeFileSync(path.join(tmp, 'app', 'build.gradle.kts'), 'android {\n}\ndependencies {\n}\n');
  fs.writeFileSync(path.join(java, 'MainActivity.kt'), 'package sh.teknik.app\n\nclass MainActivity : TauriActivity()\n');
  fs.mkdirSync(path.join(tmp, 'buildSrc'));
  fs.writeFileSync(path.join(tmp, 'buildSrc', 'build.gradle.kts'), 'plugins {\n    `kotlin-dsl`\n}\n');
  execFileSync(process.execPath, [path.join(ROOT, 'desktop/scripts/android-setup.mjs'), '--check', tmp]);
  const bs = fs.readFileSync(path.join(tmp, 'buildSrc', 'settings.gradle.kts'), 'utf8');
  assert.match(bs, /pluginManagement \{\s*repositories \{\s*mavenCentral\(\)\s*google\(\)\s*gradlePluginPortal\(\)/, 'buildSrc: Maven Central first');
  execFileSync(process.execPath, [path.join(ROOT, 'desktop/scripts/android-setup.mjs'), '--check', tmp]);
  assert.equal(fs.readFileSync(path.join(tmp, 'buildSrc', 'settings.gradle.kts'), 'utf8'), bs, 'running it twice changes nothing');
  for (const f of ['app/src/main/java/sh/teknik/app/CoreService.kt', 'app/src/main/java/sh/teknik/app/CoreBridge.kt', 'app/src/main/cpp/CMakeLists.txt',
    'app/src/main/cpp/teknik_core.cpp', 'app/src/main/res/xml/network_security_config.xml', 'app/teknik-core.pro']) assert.ok(fs.existsSync(path.join(tmp, f)), f);
  assert.match(fs.readFileSync(path.join(java, 'MainActivity.kt'), 'utf8'), /CoreBridge\.install/);
  assert.match(fs.readFileSync(path.join(tmp, 'app', 'src', 'main', 'AndroidManifest.xml'), 'utf8'), /\.CoreService/);
});

test('CI: both Android jobs put Teknik Core in the APK and check it; the smoke test starts it and signs in', () => {
  const yml = read('.github/workflows/apps.yml');
  const job = (name) => { const i = yml.indexOf(`\n  ${name}:\n`); const j = yml.indexOf('\n  # ', i + 5); return yml.slice(i, j > i ? j : undefined); };
  const android = job('android'); const smoke = job('android-smoke');
  assert.match(android, /GOOS=android GOARCH=arm64/);
  assert.match(android, /android-core\.mjs fetch --abis arm64-v8a --swap/);
  assert.match(android, /android-core\.mjs check-apk .* --abi arm64-v8a/);
  assert.match(smoke, /android-core\.mjs fetch --abis x86_64/);
  assert.match(smoke, /check-apk .* --abi x86_64 --no-engine/);
  assert.match(smoke, /ORG_GRADLE_PROJECT_teknikSmoke: 'true'|ORG_GRADLE_PROJECT_teknikSmoke=true/);
  assert.doesNotMatch(android, /teknikSmoke/, 'the release APK has no smoke start');
  assert.match(smoke, /android-smoke-report\.mjs "\$GITHUB_WORKSPACE\/smoke" core-ready --logs/);
  // The six fold and theme scenarios stay.
  for (const sc of ['dark-cold', 'light-live', 'unfolded-live', 'folded-live', 'light-cold', 'unfolded-cold']) assert.ok(smoke.includes(sc), sc);
});

test('smoke test: core-ready starts the smoke build and passes only on ready + Teknik Core\'s signed-in page', async () => {
  const sh = read('desktop/scripts/android-smoke.sh');
  assert.match(sh, /am start -W -n "\$ACT" --es sh\.teknik\.app\.SMOKE core/);
  assert.match(sh, /localabstract:webview_devtools_remote_\$pid/);
  assert.match(sh, /capture core-ready/);
  const r = await load('desktop/scripts/android-smoke-report.mjs');
  for (const sc of ['dark-cold', 'light-live', 'unfolded-live', 'folded-live', 'light-cold', 'unfolded-cold', 'core-ready']) assert.ok(r.SCENARIOS.includes(sc), sc);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-smoke-')); const d = path.join(dir, 'core-ready'); fs.mkdirSync(d);
  const page = (o) => fs.writeFileSync(path.join(d, 'page.json'), JSON.stringify(o));
  fs.writeFileSync(path.join(d, 'core-state.txt'), 'state: ready after 40 s\n');
  page({ ok: true, url: 'http://127.0.0.1:41234/', me: 200 });
  assert.deepEqual(r.coreProblems(d), []);
  page({ ok: false, url: 'http://127.0.0.1:41234/', me: 401 });
  assert.match(r.coreProblems(d).join(), /not signed in \(\/api\/me answered 401\)/);
  page({ ok: false, url: 'http://tauri.localhost/index.html', me: 404 });
  assert.match(r.coreProblems(d).join(), /not Teknik Core on this phone/);
  fs.writeFileSync(path.join(d, 'core-state.txt'), 'state: failed after 20 s\n');
  page({ ok: true, url: 'http://127.0.0.1:41234/', me: 200 });
  assert.match(r.coreProblems(d).join(), /did not get ready \(state: failed/);
  assert.ok(r.judge(d).problems.some((x) => /did not get ready/.test(x)), 'core-ready fails the run (--check, --assert) too');
  fs.rmSync(path.join(d, 'page.json'));
  assert.match(r.coreProblems(d).join(), /could not be read through DevTools/);
  // The other scenarios are judged as before: no Teknik Core checks there.
  const other = path.join(dir, 'dark-cold'); fs.mkdirSync(other);
  assert.ok(!r.judge(other).problems.some((p) => /Teknik Core/.test(p)));
  fs.rmSync(dir, { recursive: true, force: true });
  // The page check picks Teknik Core's page over others, and needs 127.0.0.1 + 200.
  const p = await load('desktop/scripts/android-smoke-page.mjs');
  const ws = 'ws://x';
  assert.equal(p.pickPage([{ type: 'page', url: 'http://tauri.localhost/', webSocketDebuggerUrl: ws }, { type: 'page', url: 'http://127.0.0.1:5/', webSocketDebuggerUrl: ws }]).url, 'http://127.0.0.1:5/');
  assert.equal(p.pickPage([{ type: 'service_worker', url: 'x', webSocketDebuggerUrl: ws }]), null);
  assert.match(p.PROBE, /fetch\('\/api\/me'/);
});

test('buildSrc: Kotlin for Gradle\'s own build comes from Maven Central, not only through the Gradle Plugin Portal', async () => {
  const s = await load('desktop/scripts/android-setup.mjs');
  // The CI failure: "Could not resolve org.jetbrains.kotlin:kotlin-stdlib:... Required by: buildscript of project
  // ':buildSrc' > org.gradle.kotlin.kotlin-dsl". Without settings, buildSrc's plugins and their libraries come from
  // the portal alone.
  const mine = s.buildSrcSettings(null);
  const repos = mine.match(/pluginManagement \{\s*repositories \{([^}]*)\}/)[1].trim().split(/\s+/);
  assert.deepEqual(repos, ['mavenCentral()', 'google()', 'gradlePluginPortal()'], 'the portal last: it still has the kotlin-dsl plugin itself');
  assert.equal(s.buildSrcSettings(mine), mine);
  assert.equal(s.buildSrcSettings(''), mine);
  const theirs = 'pluginManagement {\n    repositories { gradlePluginPortal() }\n}\n';
  assert.equal(s.buildSrcSettings(theirs), theirs, 'a settings file with its own pluginManagement is left alone');
  assert.match(s.buildSrcSettings('rootProject.name = "buildSrc"\n'), /^\/\/ Teknik[\s\S]*mavenCentral\(\)[\s\S]*rootProject\.name = "buildSrc"\n$/);
});

test('CI: Android builds keep Gradle\'s downloads, retry them, and try the build once more only after a failed download', () => {
  const yml = read('.github/workflows/apps.yml');
  const job = (name) => { const i = yml.indexOf(`\n  ${name}:\n`); const j = yml.indexOf('\n  # ', i + 5); return yml.slice(i, j > i ? j : undefined); };
  for (const name of ['android', 'android-smoke']) {
    const j = job(name);
    assert.match(j, /uses: actions\/cache@v4[\s\S]*~\/\.gradle\/caches\/modules-2/, `${name}: Gradle's downloads kept`);
    assert.match(j, /systemProp\.org\.gradle\.internal\.repository\.max\.retries=6/, `${name}: Gradle retries a download itself`);
    assert.match(j, /bash scripts\/android-build-retry\.sh \.\.\/android-(release|build)\.log "android (release )?build" -- /, `${name}: the build goes through the retry`);
  }
  assert.match(job('android'), /android-build-retry\.sh \.\.\/android-release\.log "android release build" -- npm run android:release/);
  assert.match(job('android-smoke'), /android-build-retry\.sh \.\.\/android-build\.log "android build" -- npx tauri android build --apk --target x86_64/);
});

test('android-build-retry.sh: a failed download is tried once more (warning), a build error never (error)', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-retry-'));
  const script = path.join(ROOT, 'desktop/scripts/android-build-retry.sh');
  const fake = path.join(tmp, 'build.sh');
  const runs = path.join(tmp, 'runs');
  // Fails as the CI run did the first time, then builds.
  fs.writeFileSync(fake, `#!/bin/bash
echo x >> "${runs}"
if [ "$(wc -l < "${runs}")" -eq 1 ] || [ "$MODE" = always ]; then
  if [ "$MODE" = rust ]; then echo 'error[E0425]: cannot find value \`x\` in this scope'; exit 101; fi
  printf 'FAILURE: Build failed with an exception.\\n\\n* What went wrong:\\nA problem occurred configuring project %s.\\n> Could not resolve all artifacts for configuration %s.\\n   > Could not resolve org.jetbrains.kotlin:kotlin-stdlib:2.4.21.\\n      > Could not GET %s. Received status code 502 from server: Bad Gateway\\n' "':buildSrc'" "'classpath'" "'https://plugins.gradle.org/m2/x.pom'"
  exit 1
fi
echo BUILD SUCCESSFUL
`, { mode: 0o755 });
  const run = (mode) => {
    fs.rmSync(runs, { force: true });
    const r = require('child_process').spawnSync('bash', [script, path.join(tmp, 'build.log'), 'android build', '--', fake], { env: { ...process.env, MODE: mode, RETRY_WAIT: '0' }, encoding: 'utf8' });
    return { code: r.status, out: r.stdout, runs: fs.existsSync(runs) ? fs.readFileSync(runs, 'utf8').split('\n').filter(Boolean).length : 0 };
  };
  const once = run('once');
  assert.equal(once.code, 0, once.out);
  assert.equal(once.runs, 2, 'built on the second try');
  assert.match(once.out, /^::warning title=android build: a download failed, trying once more::.*Could not resolve org\.jetbrains\.kotlin:kotlin-stdlib:2\.4\.21\..*Received status code 502/m, 'the warning names the download and why');
  const always = run('always');
  assert.equal(always.code, 1);
  assert.equal(always.runs, 2, 'only one more try');
  assert.match(always.out, /^::error title=android build::FAILURE: Build failed/m);
  const rust = run('rust');
  assert.equal(rust.code, 101, 'the build\'s own exit code');
  assert.equal(rust.runs, 1, 'a build error is never tried again');
  assert.match(rust.out, /^::error title=android build::error\[E0425\]/m);
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('smoke test: when the page stays on the app, the report says where opening Teknik Core stopped', async () => {
  const r = await load('desktop/scripts/android-smoke-report.mjs');
  const p = await load('desktop/scripts/android-smoke-page.mjs');
  assert.deepEqual(r.appProblems({ channel: true, steps: ['00:00:01 smoke: start', '00:00:09 failed while setting it up for this phone: POST /setup/local: boom'], reach: 401 }),
    ['last step: 00:00:09 failed while setting it up for this phone: POST /setup/local: boom']);
  assert.match(r.appProblems({ channel: true, steps: [], reach: 401 }).join(), /never started opening Teknik Core/);
  assert.match(r.appProblems({ channel: false, steps: null, reach: 401 }).join(), /no teknikCore channel/);
  assert.match(r.appProblems({ channel: true, steps: ['x'], reach: 'Failed to fetch' }).join(), /cannot reach the control address: Failed to fetch/);
  assert.match(r.appProblems({ channel: true, steps: ['x'], reach: null }).join(), /control address was not in the log/);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-smoke-')); const d = path.join(dir, 'core-ready'); fs.mkdirSync(d);
  fs.writeFileSync(path.join(d, 'core-state.txt'), 'state: ready after 5 s\n');
  fs.writeFileSync(path.join(d, 'page.json'), JSON.stringify({ ok: false, url: 'http://tauri.localhost/', me: 200, app: { channel: true, steps: ['00:00:02 waiting for Teknik Core'], reach: 'Failed to fetch' } }));
  const problems = r.coreProblems(d).join(' | ');
  assert.match(problems, /not Teknik Core on this phone \| last step: 00:00:02 waiting for Teknik Core \| the page cannot reach the control address: Failed to fetch/);
  fs.rmSync(dir, { recursive: true, force: true });
  // The probe's look at the app page: its steps and a plain request to the control address (from the log, checked).
  const probe = p.appProbe('http://127.0.0.1:34563');
  assert.match(probe, /window\.__teknikCoreSteps/);
  assert.match(probe, /fetch\("http:\/\/127\.0\.0\.1:34563" \+ '\/state'\)/);
  assert.match(p.appProbe(null), /if \(null\)/, 'no address, no request');
  const sh = read('desktop/scripts/android-smoke.sh');
  assert.match(sh, /grep -v 'page: ' \| grep -o 'state: \[a-z\]\[a-z\]\*'/, 'the page\'s steps never pass for the service\'s state');
  assert.match(sh, /android-smoke-page\.mjs" http:\/\/127\.0\.0\.1:9333 "\$ctl"/);
});

test('CoreBridge: the smoke answer lasts until the page is on its way, and the page\'s steps reach the system log', () => {
  const bridge = read('desktop/mobile/android/core/CoreBridge.kt');
  const hello = bridge.match(/"hello" -> \{[^\n]*\n/)[0];
  assert.match(hello, /if \(smoke\) o\.put\("smoke", "core"\)/);
  assert.doesNotMatch(hello, /smoke = false/, 'a page that reloads while Teknik Core starts is told again');
  assert.match(bridge, /"smoke-done" -> \{ smoke = false \}/);
  assert.match(bridge, /"note" -> android\.util\.Log\.i\("TeknikCore", "page: \$\{m\.optString\("text"\)[^\n]*\.take\(300\)\}"\)/);
  const page = read('app/js/android-core.js');
  assert.match(page, /do: 'smoke-done'/);
  assert.match(page, /do: 'note', text: line/);
});
