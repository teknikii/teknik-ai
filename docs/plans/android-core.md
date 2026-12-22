# Teknik Core on Android

Owner, 2026-12-21: "I'd like to be able to run it on Android as well", and picked the full Teknik Core (not chat
models only, not lending the phone to another Core). The phone becomes a Teknik Core like a computer: conversations,
Crew, tools, memory and the models, all on the phone, chosen in setup as "On this phone".

## What it is built from

| Piece | Source | How it gets on the phone |
|---|---|---|
| Node.js | nodejs-mobile v18.20.4 (`nodejs-mobile-v18.20.4-android.zip`, libnode.so for arm64-v8a and x86_64), pinned by sha256 | `jniLibs/<abi>/libnode.so` in the APK, started from a small JNI shim (`node::Start`) |
| Teknik Core runtime | the same bundle as the desktop Core pack (`desktop/scripts/prepare-core-pack.mjs`: core, app, packages, migrations, production node_modules: PGlite, pg, ws) | APK assets, unpacked to the app's files folder when the app version changes |
| Model server | llama.cpp's own `llama-bXXXX-bin-android-arm64.tar.gz` (CPU; the `-snapdragon` build later) | its programs and libraries as `jniLibs/arm64-v8a/lib*.so` (Android only runs programs from the app's native library folder) |
| Model switcher | llama-swap, built in CI for `GOOS=android GOARCH=arm64` | `jniLibs/arm64-v8a/libllama-swap.so` |

Node 18 is enough: the whole test suite already runs on Node 18.20.8 on this server.

## How it runs

- **A service in its own process** (`android:process=":core"`), started only when the owner picks "On this phone" or
  turns it on later. It is a foreground service with an ongoing notification ("Teknik Core is running", with Stop),
  so Android neither freezes it in the background nor ends it mid-answer. Node can start only once per process;
  Stop and Restart end the `:core` process and start a new one. A crash in Node never takes the app's window with it.
- **Same runtime as the desktop.** `packages/core-runtime/main.js --data <files>/core --resources <files>/teknik
  --bin <native library dir>`: the engine takes llama-server and llama-swap from `--bin` (`binDir`, the `lib*.so`
  names on Android) instead of downloading them.
- **The page** reaches the runtime's control API at 127.0.0.1 with the token, both handed over on a channel of its own,
  `teknikCore` (`{do: status}` -> `{state, control, token}`; offered to the app's own page only, so a Core page or a
  remote page never sees the token), and the local Teknik Core the runtime starts, exactly as the desktop app's
  "This computer" pages do. Contracts section 47 has the messages and files.

## Phone specifics

- Memory: total from `/proc/meminfo`, shared memory (no separate GPU). Android ends apps that take too much, so the
  fit rule keeps more free on a phone: max(4 GB, 40 percent). A 12 GB phone gets about 7 GB for the AI.
- Defaults: the fit rule's list (Qwen3 4B on 12 GB and up, 1.7B or 0.6B below). CPU first; GPU (Vulkan, OpenCL on
  Snapdragon) is a later step after measuring on the owner's phone.
- Battery and heat: generation runs only while asked; the service says when it is working.
- Storage: models go to the app's own storage (removed with the app); the size is checked before a download.
- Voice and images: not in the first version (no Android builds of whisper.cpp / stable-diffusion.cpp server yet);
  the screens say so, like on platforms without a build today.

## Work packages

1. **AC1 build.** CI fetches and checks nodejs-mobile, llama.cpp android-arm64 and builds llama-swap; `android-setup.mjs`
   adds the JNI shim (CMake), `extractNativeLibs`, the `:core` service, FOREGROUND_SERVICE permissions; the Core
   bundle goes into the APK assets. Test: the APK holds every piece; size noted.
2. **AC2 runtime.** `CoreService.kt` (unpack, start Node, supervise, Stop, notification), the bridge messages, `--bin`
   in core-runtime. Test: the emulator smoke starts Teknik Core on the phone and gets `ready` and a signed-in page
   (x86_64 emulator: Node and Core only, no model server).
3. **AC3 setup and pages.** "On this phone" in setup and This phone pages (models, memory, Start over), fit rule phone
   reserve. Tests: the phone layout tests with a fake bridge.
4. **AC4 on the owner's phone.** A real model end to end on arm64, speed measured, defaults tuned.

Release when AC1 to AC3 pass the smoke test; AC4 needs the owner's phone.

## Status

2026-12-21, built on `wp/android-core` (AC1 to AC3; AC4 waits for the owner's phone). No Android SDK, Kotlin or Gradle
on the server: the Kotlin and C++ are checked by static tests here, and compiled and run for the first time by CI.

- **AC1 build.** `desktop/scripts/android-core.mjs` pins nodejs-mobile v18.20.4 (sha256 bd7321ea...), llama.cpp
  b13584 android-arm64 (sha256 4eb6bf2d...) and llama-swap v285 (commit 8b453f32...); `fetch` checks each download,
  copies libnode.so and its headers, renames llama-server and its libraries to `lib*.so` (checking every program's
  DT_NEEDED closure), strips them with the NDK, and zips the Core bundle (`prepare-core-pack.mjs buildBundle`) into
  `assets/teknik-core.zip` + `teknik-core.json`. `check-apk` fails a build that misses a piece. `android-setup.mjs`
  adds the service, permissions, the 127.0.0.1-only cleartext config, CMake (`desktop/mobile/android/core/`:
  `teknik_core.cpp` calls `node::Start`), `useLegacyPackaging` and `BuildConfig.TEKNIK_SMOKE`. CI (`apps.yml`):
  the release job builds llama-swap with Go for android/arm64 and checks the APK; the smoke job builds x86_64 with
  Node and Core only.
- **Size.** Measured pieces (stripped): llama.cpp set 32 MB (14.6 MB packed), libnode arm64 49.5 MB (about 15 MB
  packed), Core bundle zip 10.5 MB, llama-swap about 10 MB. The arm64 APK grows by about 41 MB to roughly 55 to
  60 MB. `check-apk` prints the real numbers in CI.
- **AC2 runtime.** `CoreService.kt` (process `:core`, foreground service `specialUse`, notification with Stop,
  unpack on sha256 change with a zip-slip check, Node on a 16 MB-stack thread, state file, Stop by `POST /quit`),
  `CoreBridge.kt` (the `teknikCore` channel and `window.teknikAndroidCore`), runtime `--bin`, `--ready-file`,
  `--no-stdin`, `POST /quit`, the phone in hardware detection. Smoke: scenario `core-ready` in `android-smoke.sh`
  starts the smoke build with `sh.teknik.app.SMOKE=core`; the page starts Teknik Core, sets it up and opens its
  chats; the report needs `state: ready` and the page on `http://127.0.0.1:<port>/` with `/api/me` 200 (read through
  DevTools, which only the smoke build turns on). The six theme and fold scenarios are unchanged.
- **AC3 pages.** Setup offers "On this phone" (no lending, name only, no autostart, no keys); the models step shows
  "This phone: X memory, Y for the AI, Z kept free for Android and your apps"; phone defaults are Qwen3 4B (12 GB+),
  Qwen3 1.7B (8 GB, new in the curated list), Qwen3 0.6B (6 GB), nothing on 4 GB. This phone pages reuse This
  computer's in a phone's words. iPhone: "On this phone" is shown as unavailable with the reason and a link to
  linking a computer. Tests: `android-core-runtime` (6), `android-core-build` (11), `android-core-pages` (5,
  Chromium with a fake bridge at 390 wide and a foldable's inner screen).
- **Open, needs CI:** the first Gradle build (CMake against libnode, Kotlin, R8 keeping `startNode`, no duplicate
  `libc++_shared.so`), the Go build of llama-swap for Android, `check-apk`, the emulator reaching `core-ready`. The
  Android jobs skip `wp/` branches, so this is proven on the first push to main.
- **Open, needs the owner's phone (AC4):** a real model end to end on arm64, tokens per second, the notification and
  Stop, Android ending the service under memory pressure, whether the defaults feel right.

### Round 2 (2026-12-21, wp/android-core-2, owner's answers)

- Plain http to the home network: allowed, so a linked phone reaches its computer directly on the same Wi-Fi. The XML
  permits plain http; the app allows it only to private addresses (contracts 47.6).
- "Let other devices use this phone's AI": a switch in This phone, Connections, off by default, only on the phone
  itself; battery and heat said plainly; off or Stop ends every link (contracts 47.5).
- Autostart stays off (only when the owner starts it). Qwen3 1.7B stays in the shared list. Voice and images on the
  phone come later.

### Round 3 (2026-12-22, wp/android-core-3, the first CI run on main bd08006, run 50928646465)

- **Smoke `core-ready` broken: the page stayed on `http://tauri.localhost/`.** What the run shows: the smoke start
  reached the page (the page asked for `CORE_START`), the runtime said ready in 5 s, and the page never got as far as
  starting Teknik Core's chats (no Core lines in its log in the next 2 minutes). Which step stopped it could not be
  read: the page sent its error to the console only, the runtime kept control errors in its own log, and neither
  reaches logcat. The same steps pass under Node 18 with `process.platform = 'android'` (set-up 4 s, `/open` gives
  an address). So this round makes every step say where it stopped, and removes each cause that fits:
  - the smoke answer was given once per app start: a page that loaded again while Teknik Core started never went
    on. It now lasts until the page says `smoke-done`, and a reloaded page continues (finds it set up, waits for
    its chats).
  - one try per control call and no wait for the chats: `GET /open` gave no address while the chats were still
    starting. Calls now have time limits and retry a refused connection, and `/open` is asked until it has one.
  - the control API did not answer Chromium's Private Network Access preflight; it does now.
  - `os.networkInterfaces()` throwing (some Android versions) took down `GET /state` and the set-up; guarded.
  - "Start my AI" on a phone no longer stops at a model server error: the chats open anyway. The model server
    (stopped, or not in the x86_64 build) never blocks opening.
  - Observability: page steps to logcat (`TeknikCore: page: ...`) and `window.__teknikCoreSteps`; runtime log lines
    to stdout as `teknik: ...` on Android; the probe reads the steps and checks the page can reach the control
    address; the report annotates the last step, reachability, the steps, runtime errors and console lines.
- **Release build broken: `Could not resolve org.jetbrains.kotlin:kotlin-stdlib:2.4.21 ... buildscript of project
  ':buildSrc' > kotlin-dsl 6.7.13`** (also once on the x86_64 build that day). Cause: Tauri's `buildSrc` has no
  settings, so `kotlin-dsl` and all its Kotlin libraries come from the Gradle Plugin Portal alone, which forwards
  them from Maven Central; that hand-off failed. Checked with Gradle 9.2.1 here: without settings `kotlin-stdlib`
  is downloaded from `plugins.gradle.org/m2`, with the new `buildSrc/settings.gradle.kts` from
  `repo.maven.apache.org`. Plus a Gradle cache in both Android jobs, Gradle's own download retries (6), and
  `android-build-retry.sh`: one more try only after a resolution or download failure, each failure an annotation.
- **The next CI run must show:** the Android release job passes (or, if a download fails, a warning annotation
  "a download failed, trying once more" and a pass on the second try); smoke `core-ready: draws` with page
  `http://127.0.0.1:<port>/` and `me 200`. If `core-ready` still fails, the annotations "page steps" and the
  BROKEN line name the step (`failed while ...`) and whether the page reached the control address; that is the
  next fix.
- Tests: `android-core-pages` (+3: slow set-up and reload with no model server, a failed set-up says where, saved
  On this phone opens once Core is ready), `android-core-build` (+5: buildSrc settings, CI cache and retry, the
  retry script on a fake flaky build, the report's step lines, CoreBridge's smoke and note), `android-core-runtime`
  (+2 and more checks: `teknik:` lines, the preflight, cut tokens, no network interfaces). Each was broken once on
  purpose and failed.

