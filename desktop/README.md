# Teknik native apps (Tauri 2)

One small native shell for **Windows, macOS, Linux and Android**. iPhone/iPad: see [IOS.md](IOS.md).

## How it works
- The window opens a bundled start page (`connect/connect.html`) with three equal choices, none preselected:
  **Just chat** (the bundled app with your own provider key or local model server), **Connect to a Teknik Core**
  (no default: type yours, e.g. `https://core.example.com`; it checks `/health` says `teknik-core`, remembers it,
  and loads **that core's own web app** in the window) and **Run Teknik Core on this computer** (hands over to
  Rust at `__native/core-here?use=local|attach`; the "This computer" pages in `computer/` open in their own
  window). Later launches go straight to the saved choice. The address check and choice texts are shared with the
  Code view and the browser extension in `packages/connect/`.
- Running the app from the core's own origin means the login cookie, `/api/files` images, streaming and the
  microphone all work exactly like in a browser, with no CORS problems and no app changes. The app updates
  when the core updates: no reinstall needed.
- Change server: menu **Teknik > Change server...** (desktop), **Ctrl/Cmd+Shift+S**, or from the web app
  call `window.teknikNative.changeServer()` (the only way on Android; the app track can add a button for it).
- `shim/teknik-native.js` is injected into every page. It only sets `window.teknikNative`
  (`{app, version, platform, changeServer()}`) so the web app can tell it is running natively. Remote pages
  get no native (IPC) access: the capability in `src-tauri/capabilities/default.json` covers only the
  bundled start page.
- The whole `app/` folder (minus `app/dev/`) is also bundled into `dist/`, ready for a future offline
  "local mode". It is not used yet.

## Build in GitHub Actions (recommended)
Actions tab > **Teknik apps** > **Run workflow**. Or push a tag: `git tag v0.2.0 && git push origin v0.2.0`,
which also makes a **draft** release with every file attached. Outputs:
| Platform | File | Notes |
|---|---|---|
| Linux | `.AppImage`, `.deb` | built on Ubuntu 22.04 |
| Windows | `.msi`, `-setup.exe` | unsigned: SmartScreen shows "More info > Run anyway" |
| macOS | universal `.dmg` | unsigned: right-click the app > Open the first time |
| Android | `Teknik-...-android.apk` | debug-signed, sideload it |

## Auto-update (desktop)

Windows, macOS and Linux check for a new version 20 seconds after start and then once a day, and
the Teknik menu has "Check for updates...". The app always asks before downloading or installing.

- Endpoint: `https://github.com/teknikii/teknik-ai/releases/latest/download/latest.json`, written by the
  release job (`scripts/updater-manifest.mjs`) for every `v*` tag. Entries cover the NSIS and MSI
  installers, the AppImage and the .deb, and the universal macOS app.
- Every update file is signed with the Teknik updater key; the public key is in
  `src-tauri/tauri.conf.json` (`plugins.updater.pubkey`). The build jobs sign with the GitHub secrets
  `TAURI_SIGNING_PRIVATE_KEY` and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`. On the server the key lives in
  `secrets/tauri-updater.key` (password in `secrets/keys.env`). If the key is lost, installed apps can no
  longer update themselves and need one manual reinstall with a new key.
- The updater runs from Rust only; Core pages loaded in the window get no updater or dialog access.
- Android has no updater: new APKs come from teknik.sh/download and install over the old one (same signing key).
- Versions 0.3.0 and older have no updater; install 0.3.1 or newer once by hand.

## Build on your own machine
Common: Node 20+, Rust stable (`rustup`), then in `desktop/`: `npm install`, `npm run icons`, `npm run build`.
Installers land in `src-tauri/target/release/bundle/`.
- **Linux (Debian/Ubuntu):** `sudo apt install libwebkit2gtk-4.1-dev libappindicator3-dev librsvg2-dev patchelf libssl-dev build-essential file`
  (Fedora: `webkit2gtk4.1-devel openssl-devel libappindicator-gtk3-devel librsvg2-devel`; Arch: `webkit2gtk-4.1 base-devel openssl appmenu-gtk-module libappindicator-gtk3 librsvg`).
- **Windows:** Visual Studio Build Tools with "Desktop development with C++", WebView2 (preinstalled on Windows 10/11).
- **macOS:** Xcode Command Line Tools (`xcode-select --install`). Universal build:
  `rustup target add aarch64-apple-darwin x86_64-apple-darwin && npm run prepare-app && npx tauri build --target universal-apple-darwin`.
- **Android:** Android Studio (SDK + NDK), Java 17, `export NDK_HOME=$ANDROID_HOME/ndk/<version>`,
  `rustup target add aarch64-linux-android armv7-linux-androideabi i686-linux-android x86_64-linux-android`,
  then `npm run android:init` (once) and `npm run android:build`.
- Dev run with hot reload of the start page: `npm run dev`.

## Versions
Tauri CLI 2.13.1 (npm), tauri 2.13.1, tauri-build 2.8.1, tauri-plugin-single-instance 2.5.5 (crates.io),
all checked to exist on 2026-12-18. `tauri.conf.json` validates against schema.tauri.app/config/2.13.1.
