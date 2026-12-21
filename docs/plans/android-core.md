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
- **The page** reaches the runtime's control API at 127.0.0.1 with the token, both handed over on the `teknikAndroid`
  channel (`{core: {state, control, token}}`), and the local Teknik Core the runtime starts, exactly as the desktop
  app's "This computer" pages do.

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
