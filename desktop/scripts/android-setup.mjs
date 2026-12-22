// After `tauri android init` (npm run android:init): make the generated Android project Teknik's (WP-M1).
// - AndroidManifest.xml: the microphone permissions voice input needs; folding, unfolding, split screen, rotation and
//   density changes never recreate the activity (android:configChanges), so the WebView keeps the page, the draft and
//   the scroll position; the activity is resizable (split screen, freeform windows) and has no orientation lock;
//   "Share to Teknik" for text, pictures and text files.
// - MainActivity.kt: desktop/mobile/android/MainActivity.kt (safe areas, fold awareness, shared items).
// - app/build.gradle.kts: Jetpack WindowManager, which MainActivity uses to see the hinge.
// - Teknik Core on the phone (docs/plans/android-core.md, contracts section 47), in blocks of its own (coreManifest,
//   coreGradle, coreFiles): the :core foreground service, its permissions, plain http to 127.0.0.1 only, the JNI shim
//   (CMake, desktop/mobile/android/core), CoreService.kt and CoreBridge.kt. scripts/android-core.mjs fetch then puts
//   Node, the model server and the Core bundle in place.
// - buildSrc/settings.gradle.kts: where buildSrc's own plugins and their libraries come from (buildSrcSettings).
// Run with --check <dir> to apply it to a copy of a generated project (test/android-setup.test.js).
import { readFileSync, writeFileSync, readdirSync, statSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { jniName } from './android-core.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const at = process.argv[2] === '--check' ? process.argv[3] : join(here, '..', 'src-tauri', 'gen', 'android');
const main = join(at, 'app', 'src', 'main');

// Every configuration change a foldable, split screen or a rotation makes. The activity handles them itself.
export const CONFIG_CHANGES = ['orientation', 'keyboardHidden', 'keyboard', 'screenSize', 'smallestScreenSize', 'screenLayout', 'density', 'uiMode', 'locale', 'layoutDirection', 'navigation', 'fontScale'];
export const WINDOW_LIBS = ['androidx.window:window:1.4.0', 'androidx.window:window-java:1.4.0'];

export function manifest(xml) {
  // POST_NOTIFICATIONS: Android 13 and later ask before an app may notify; Teknik asks only when the person turns
  // notifications on in Settings (MainActivity.kt).
  // CAMERA: Teknik's own code scanner (phone link, contracts section 46); asked for only when the person taps Scan.
  for (const p of ['android.permission.RECORD_AUDIO', 'android.permission.MODIFY_AUDIO_SETTINGS', 'android.permission.POST_NOTIFICATIONS', 'android.permission.CAMERA']) {
    if (!xml.includes(p)) xml = xml.replace(/<application/, `<uses-permission android:name="${p}" />\n    <application`);
  }
  const act = xml.match(/<activity\b[^>]*android:name="\.MainActivity"[^>]*>/) || xml.match(/<activity\b[^>]*>/);
  if (!act) throw new Error('AndroidManifest.xml: no activity');
  let tag = act[0];
  const have = (tag.match(/android:configChanges="([^"]*)"/) || [, ''])[1].split('|').filter(Boolean);
  const all = [...new Set([...have, ...CONFIG_CHANGES])].join('|');
  tag = /android:configChanges=/.test(tag) ? tag.replace(/android:configChanges="[^"]*"/, `android:configChanges="${all}"`) : tag.replace(/<activity\b/, `<activity android:configChanges="${all}"`);
  tag = tag.replace(/\s*android:screenOrientation="[^"]*"/, '');
  if (!/android:resizeableActivity=/.test(tag)) tag = tag.replace(/<activity\b/, '<activity android:resizeableActivity="true"');
  xml = xml.replace(act[0], tag);
  if (!/android:resizeableActivity=/.test(xml.match(/<application\b[^>]*>/)[0])) xml = xml.replace(/<application\b/, '<application android:resizeableActivity="true"');
  if (!xml.includes('android.intent.action.SEND')) {
    const share = ['android.intent.action.SEND', 'android.intent.action.SEND_MULTIPLE'].map((a) => `
            <intent-filter>
                <action android:name="${a}" />
                <category android:name="android.intent.category.DEFAULT" />
                <data android:mimeType="text/*" />
                <data android:mimeType="image/*" />
                <data android:mimeType="application/json" />
            </intent-filter>`).join('');
    const start = xml.indexOf(tag);
    const close = xml.indexOf('</activity>', start);
    xml = xml.slice(0, close) + share.trimStart() + '\n        ' + xml.slice(close);
  }
  // A camera is not required to install Teknik (the phone link also works by signing in or pasting a link).
  if (!xml.includes('android.hardware.camera"')) xml = xml.replace(/<application/, '<uses-feature android:name="android.hardware.camera" android:required="false" />\n    <application');
  // teknik://link?... (the code a computer shows, opened from the camera app) opens Teknik.
  if (!xml.includes('android:scheme="teknik"')) {
    const view = `
            <intent-filter>
                <action android:name="android.intent.action.VIEW" />
                <category android:name="android.intent.category.DEFAULT" />
                <category android:name="android.intent.category.BROWSABLE" />
                <data android:scheme="teknik" android:host="link" />
            </intent-filter>`;
    const start = xml.indexOf(tag);
    const close = xml.indexOf('</activity>', start);
    xml = xml.slice(0, close) + view.trimStart() + '\n        ' + xml.slice(close);
  }
  // No EmojiCompat start-up: it binds the app to Google Play Services' font provider, and when that process dies
  // Android ends every app that holds it (seen on the emulator as "DEPENDENCY DIED ... FontsProvider"). The WebView
  // draws emoji itself, so nothing is lost.
  if (!xml.includes('androidx.emoji2.text.EmojiCompatInitializer')) {
    if (!/xmlns:tools=/.test(xml)) xml = xml.replace(/<manifest\b/, '<manifest xmlns:tools="http://schemas.android.com/tools"');
    const provider = `
        <provider android:name="androidx.startup.InitializationProvider" android:authorities="\${applicationId}.androidx-startup" android:exported="false" tools:node="merge">
            <meta-data android:name="androidx.emoji2.text.EmojiCompatInitializer" tools:node="remove" />
        </provider>`;
    xml = xml.replace(/<\/application>/, `${provider.trimStart()}\n    </application>`);
  }
  return xml;
}

export function gradle(kts) {
  const add = WINDOW_LIBS.filter((l) => !kts.includes(l)).map((l) => `    implementation("${l}")`).join('\n');
  if (!add) return kts;
  if (!/dependencies\s*\{/.test(kts)) throw new Error('app/build.gradle.kts: no dependencies block');
  return kts.replace(/dependencies\s*\{/, (m) => `${m}\n${add}`);
}

// ---------- Teknik Core on the phone ----------
export const CORE_PERMISSIONS = ['android.permission.FOREGROUND_SERVICE', 'android.permission.FOREGROUND_SERVICE_SPECIAL_USE'];
export const CORE_SERVICE = `
        <service android:name=".CoreService" android:process=":core" android:exported="false" android:foregroundServiceType="specialUse">
            <property android:name="android.app.PROPERTY_SPECIAL_USE_FGS_SUBTYPE" android:value="Runs the owner's own AI (Teknik Core) on this phone while they ask it to" />
        </service>`;
export const CORE_GRADLE_MARK = '// Teknik Core on the phone (desktop/scripts/android-setup.mjs coreGradle)';
export const CORE_LIBS = ['androidx.core:core-ktx:1.13.1'];

export function coreManifest(xml) {
  for (const p of CORE_PERMISSIONS) {
    if (!xml.includes(`"${p}"`)) xml = xml.replace(/<application/, `<uses-permission android:name="${p}" />\n    <application`);
  }
  const app = xml.match(/<application\b[^>]*>/)[0];
  if (!/android:networkSecurityConfig=/.test(app)) xml = xml.replace(app, app.replace(/<application\b/, '<application android:networkSecurityConfig="@xml/network_security_config"'));
  if (!xml.includes('android:name=".CoreService"')) xml = xml.replace(/<\/application>/, `${CORE_SERVICE.trimStart()}\n    </application>`);
  return xml;
}

// Its own android { } block at the end (Gradle merges it with Tauri's): the JNI shim's CMake build with the shared
// C++ library libnode.so needs, the native libraries extracted at install (Android runs llama-server and llama-swap
// only from there: extractNativeLibs), one copy of libnode.so and libc++_shared.so, and BuildConfig.TEKNIK_SMOKE
// (true only with -PteknikSmoke=true, the emulator smoke test's build).
export function coreGradle(kts) {
  if (kts.includes(CORE_GRADLE_MARK)) return kts;
  const libs = CORE_LIBS.filter((l) => !kts.includes(l)).map((l) => `    implementation("${l}")`).join('\n');
  if (libs) {
    if (!/dependencies\s*\{/.test(kts)) throw new Error('app/build.gradle.kts: no dependencies block');
    kts = kts.replace(/dependencies\s*\{/, (m) => `${m}\n${libs}`);
  }
  return `${kts.replace(/\s*$/, '')}

${CORE_GRADLE_MARK}
android {
    defaultConfig {
        externalNativeBuild { cmake { arguments += listOf("-DANDROID_STL=c++_shared") } }
        buildConfigField("boolean", "TEKNIK_SMOKE", if (project.findProperty("teknikSmoke") == "true") "true" else "false")
    }
    externalNativeBuild { cmake { path = file("src/main/cpp/CMakeLists.txt") } }
    packaging {
        jniLibs {
            useLegacyPackaging = true
            pickFirsts += listOf("**/libnode.so", "**/libc++_shared.so")
        }
    }
    buildFeatures { buildConfig = true }
}
`;
}

// ---------- Gradle's own build (buildSrc) ----------
// Tauri's buildSrc (the Rust plugin) applies `kotlin-dsl` and has no settings of its own, so Gradle fetches that
// plugin AND its Kotlin libraries (kotlin-stdlib, the Kotlin compiler) from the Gradle Plugin Portal alone, which
// passes them on from Maven Central. When that hand-off fails the build stops before anything compiles ("Could not
// resolve org.jetbrains.kotlin:kotlin-stdlib:... Required by: buildscript of project ':buildSrc'"), seen twice in
// one day in CI. With Maven Central and Google first, the libraries come straight from where they live and the portal
// serves only the plugin itself, as everywhere else in the build.
export const BUILDSRC_MARK = '// Teknik (desktop/scripts/android-setup.mjs buildSrcSettings)';
export const BUILDSRC_SETTINGS = `${BUILDSRC_MARK}: Kotlin's libraries straight from Maven Central, the
// kotlin-dsl plugin from the Gradle Plugin Portal.
pluginManagement {
    repositories {
        mavenCentral()
        google()
        gradlePluginPortal()
    }
}
`;
/** buildSrc/settings.gradle.kts as it should be: ours when there is none (or ours already), else unchanged. */
export function buildSrcSettings(existing) {
  if (existing == null || existing.includes(BUILDSRC_MARK) || !existing.trim()) return BUILDSRC_SETTINGS;
  if (/pluginManagement\s*\{/.test(existing)) return existing; // Tauri's own one day: theirs stands
  return `${BUILDSRC_SETTINGS}\n${existing}`;
}

/** The JNI name of CoreService.startNode for the app's package. */
export const jniStart = (pkg) => jniName(pkg.replace(/`/g, ''), 'CoreService', 'startNode');

/** {relative path under app/: text} for the Core's own files, for the app's package. */
export function coreFiles(pkg, javaDir) {
  const src = (f) => readFileSync(join(here, '..', 'mobile', 'android', 'core', f), 'utf8');
  return {
    [join(javaDir, 'CoreService.kt')]: src('CoreService.kt').replace('__PACKAGE__', pkg),
    [join(javaDir, 'CoreBridge.kt')]: src('CoreBridge.kt').replace('__PACKAGE__', pkg),
    [join('src', 'main', 'cpp', 'CMakeLists.txt')]: src('CMakeLists.txt'),
    [join('src', 'main', 'cpp', 'teknik_core.cpp')]: src('teknik_core.cpp').replaceAll('__JNI_START__', jniStart(pkg)),
    [join('src', 'main', 'res', 'xml', 'network_security_config.xml')]: src('network_security_config.xml'),
    ['teknik-core.pro']: src('teknik-core.pro'),
  };
}

function find(dir, name) {
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) { const r = find(p, name); if (r) return r; } else if (e === name) return p;
  }
  return null;
}

export function activity(generated) {
  const pkg = (generated.match(/^package\s+([\w.`]+)/m) || [])[1];
  if (!pkg) throw new Error('MainActivity.kt: no package line');
  return readFileSync(join(here, '..', 'mobile', 'android', 'MainActivity.kt'), 'utf8').replace('__PACKAGE__', pkg);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const mf = join(main, 'AndroidManifest.xml');
  writeFileSync(mf, manifest(readFileSync(mf, 'utf8')));
  const gk = join(at, 'app', 'build.gradle.kts');
  writeFileSync(gk, gradle(readFileSync(gk, 'utf8')));
  const ma = find(join(main, 'java'), 'MainActivity.kt');
  if (!ma) throw new Error('MainActivity.kt not found under app/src/main/java');
  const generated = readFileSync(ma, 'utf8');
  writeFileSync(ma, activity(generated));
  // Teknik Core on the phone
  writeFileSync(mf, coreManifest(readFileSync(mf, 'utf8')));
  writeFileSync(gk, coreGradle(readFileSync(gk, 'utf8')));
  const pkg = (generated.match(/^package\s+([\w.`]+)/m) || [])[1];
  for (const [rel, text] of Object.entries(coreFiles(pkg, dirname(ma).slice(join(at, 'app').length + 1)))) {
    const to = join(at, 'app', rel);
    mkdirSync(dirname(to), { recursive: true });
    writeFileSync(to, text);
  }
  // Gradle's own build: buildSrc's plugins and their libraries (see buildSrcSettings)
  const bs = join(at, 'buildSrc');
  if (existsSync(bs)) {
    const f = join(bs, 'settings.gradle.kts');
    writeFileSync(f, buildSrcSettings(existsSync(f) ? readFileSync(f, 'utf8') : null));
  }
  console.log(`Android project set up: permissions, configChanges, share, WindowManager, ${ma.slice(at.length + 1)}, Teknik Core (service, shim, network), buildSrc repositories`);
}
