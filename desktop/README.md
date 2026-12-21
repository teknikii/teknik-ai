# Teknik, the desktop and phone app (Tauri 2)

One app for **Windows, macOS, Linux, Android and iOS** (identifier `sh.teknik.app`). iPhone and iPad: see [IOS.md](IOS.md).
On the desktop it holds what used to be three apps: chat, the **Code** view (was the Teknik Code editor) and, only
when its owner chooses it, **Teknik Core on this computer** (was the Teknik Core tray app). Android is chat only: the
Code view and Core here are compiled out. User guide: [docs/desktop.md](../docs/desktop.md). Plan:
[docs/plans/one-app.md](../docs/plans/one-app.md).

## Source layout

| Path | What |
|---|---|
| `connect/` | First-run page with three equal choices, none preselected: **Just chat**, **Connect to a Teknik Core**, **Run Teknik Core on this computer**. Shares its texts and address check with the browser extension through `packages/connect/` |
| `code/` | The Code view (CodeMirror 6, xterm.js, git, search, LSP, AI panel), bundled by `scripts/build-code.mjs` into `dist/code/` |
| `computer/` | The "This computer" pages (models, extras, context, connections, logs, health) for Teknik Core on this computer |
| `shim/teknik-native.js` | `window.teknikNative` v2 (contracts section 28): `openCode()`, `openComputer()`, `changeServer()`, `features`; `frame` and `window()` for the page's own title bar, plus `__teknikNativeTheme` and `__teknikNativeCommand` (section 39) |
| `shell/` | `frame.js` + `frame.css` (title bar controls and dragging on the start page, This computer and the Code view), `rail.js` + `rail.css` (the sidebar on those pages). Colours and type come from `app/tokens.css` |
| `src-tauri/src/lib.rs` | Builder, windows, the app menu (Teknik, File, Edit, View, Conversation, Go, Window, Help; item ids are the page's command ids), single instance |
| `src-tauri/src/frame.rs` | The main window's frame: no system title bar on Windows and Linux (the page draws it), an overlay title bar on macOS, Mica or vibrancy where the system has it, the menu popup, menu commands sent to the page |
| `src-tauri/src/os_theme.rs` | The OS accent colour, light or dark, UI font, text size, reduced motion and high contrast, read on a background thread and given to bundled pages only |
| `src-tauri/src/native.rs` | Navigation interception: pages ask for native actions by navigating to `__native/...`, never by IPC |
| `src-tauri/src/code/` | The Code view's commands (files, search, git, PTY, LSP, Core sign-in by device link) |
| `src-tauri/src/core_here/` | Core pack download and check (`pack.rs`), the runtime process (`runtime.rs`), tray, autostart |
| `src-tauri/src/{prefs,updates}.rs` | The one updater and its settings (`updates.json`) |
| `src-tauri/capabilities/` | `default.json` (bundled main window pages), `code.json` (`code-*` windows), `computer.json` (This computer in the main window), `quick.json` (Quick ask window), `notify.json` (download notice from This computer). Remote Core pages get none |
| `scripts/` | `copy-app.mjs` + `build-code.mjs` (`npm run prepare-app`), `prepare-core-pack.mjs` + `fetch-node.mjs` (the Core pack, CI), `updater-manifest.mjs` (latest.json), `android-setup.mjs` (+ `mobile/android/MainActivity.kt`) |

## How it works

- **Chat.** "Just chat" opens the bundled app (`dist/`, a copy of `app/`) with your own provider key or a local model
  server. "Connect to a Teknik Core" asks for an address (there is no default), checks `/health` and then loads
  **that Core's own web app** in the window, so sign-in, files, streaming and the microphone work as in a browser.
  Remote Core pages get no native access: Tauri checks every IPC call against the window's capability.
- **Code.** File > Open folder... (Ctrl/Cmd+Shift+O), the Code item in the chat sidebar, or `teknik code --desktop
  <dir>` opens a folder in its own window (`code-<id>`, one per folder). A folder path that comes from a remote page
  always goes through the folder picker. With a Core, the Code view signs in by device link (approve it in Teknik
  under Settings, API keys); its key is kept in `<config>/credentials.json`, never in localStorage.
- **Chat | Code.** A project window has two views, switched in the title bar or with Ctrl+E (Cmd+E on macOS). Chat
  is the conversation with the project's files beside it. Code is the editor with three docks: files on the left
  (Ctrl+B), the terminal, AI terminal and Problems at the bottom (Ctrl+`), and the AI on the right (Ctrl+L; with
  text selected Ctrl+L quotes it). The dock buttons sit at the left of the status bar; docks are dragged (or moved
  with the arrow keys on their edge) to size. The view, the docks and their sizes are remembered per project
  (`localStorage` key `teknik.code.layout:<kind>:<computer>:<folder>`, `code/src/workspace.js`). The editor splits
  into two groups (the arrow in the path bar, "Split the editor right", or drag a tab to the right edge); each group
  has its own tabs, an unsaved file moves with its changes. Under 700px wide Code shows one thing at a time (files
  as a drawer, the terminal in the editor's place) and the AI is the Chat view.
- **History.** "Git: History", the branch chip, the branch in the status bar or the Changes tab open a History tab
  (`code/src/history-view.js`): every branch with its lane and colour (`git log --all --topo-order`, 2000 commits at
  most, read 400 at a time while you scroll), search by message, author, hash or file name, and a picked commit's
  strip with its files, Show changes, Ask AI about it and Check out (asked first; a branch tip switches to that
  branch, any other commit is checked out detached). Lane colours are `--lane-0` to `--lane-5` in
  `code/styles.css`. A folder without git, or the browser-only folder, shows a calm note instead.
- **Teknik Core on this computer.** Choice 3 downloads the Core pack for this OS from next to the update feed (see
  below), checks its signature and sha256, unpacks it into `<app data>/core-pack/<version>/` and runs
  `node teknik/packages/core-runtime/main.js` from it. Chat then opens on `http://127.0.0.1:<port>`, signed in.
  While it runs there is a tray icon; "Start with my computer" stays off until ticked. The same choice can attach
  this computer's GPU to a Teknik Core elsewhere.
- **Old apps.** The last versions of Teknik Code and the Teknik Core app write a hand-off file; `src-tauri/src/migrate.rs`
  (WP-D7) imports it once. The Core app's data folder is adopted where it is, not copied.
- **Change server:** Settings > General > Server, or "Change server" in Search everything (Ctrl+K), or
  `window.teknikNative.changeServer()` (Ctrl+Shift+S works on any page). It is not in the app menu any more.
- **The window (RD1).** Pages draw their own title bar. On Windows and Linux the menu button (or a lone Alt) opens the
  app menu; on macOS it is the menu bar. Menu items run the page's commands, the same ones as Search everything and
  the keyboard shortcuts (`app/js/commands.js`). A page without its own title bar gets the system one back.

## Native OS features (Settings > Desktop)

Built in `src-tauri/src/os` (docs/contracts.md section 37): notifications (off until turned on), waiting approvals on
the app icon, a Quick ask shortcut and window (off until a combination is set; `quick/`), "Open in Teknik" in the
file manager (off until turned on; per user, removed again when turned off), the Windows jump list and the Linux
launcher actions (`src-tauri/linux/teknik.desktop`). Command line: `--code <dir>`, `--attach <file>`, `--new-chat`,
`--quick-ask`, `--open-code`, `--computer`. On Wayland, global shortcuts cannot be taken by apps: bind
`teknik --quick-ask` in the desktop's keyboard settings instead.

## Releases (GitHub Actions)

`.github/workflows/apps.yml` builds on a `v*` tag, by hand (Actions tab > "Teknik (desktop and phone apps)" > Run
workflow), and as a build-only check on `main` and `wp/**` when the app's sources change. A tag publishes one
GitHub release with stable file names:

| Platform | Files | Notes |
|---|---|---|
| Windows | `Teknik-windows-x64-setup.exe`, `Teknik-windows-x64.msi` | unsigned: SmartScreen, More info, Run anyway |
| macOS | `Teknik-macos-universal.dmg` (+ `.app.tar.gz` for the updater) | universal, not notarized: right-click the app, Open, the first time |
| Linux | `Teknik-linux-x86_64.AppImage`, `Teknik-linux-amd64.deb` | built on Ubuntu 22.04 |
| Android | `Teknik-android-arm64.apk` | release build signed with the Teknik key |
| iOS | `Teknik-ios-unsigned.ipa` | not signed: sideload it with your own Apple ID ([IOS.md](IOS.md)) |
| Core pack | `TeknikCorePack-<target>.tar.gz` for linux-x86_64, linux-aarch64, windows-x86_64, windows-aarch64, darwin-aarch64, darwin-x86_64, plus `core-pack.json` and `core-pack.json.sig` | downloaded by the app itself, never by hand (contracts section 29) |
| Updater | `latest.json` and a `.sig` per desktop file | |

The release job waits for every build and the `core-pack` job, checks that the tag equals the version in
`src-tauri/tauri.conf.json` (the app refuses a pack for any other version), copies the pack files next to
`latest.json`, then runs `scripts/updater-manifest.mjs out <tag> --core-pack` (refuses a manifest that is for
another version, misses a target, or names a pack that is not in the release) and `prepare-core-pack.mjs verify`
with the app's public key.

`editor.yml` and `core-app.yml` build the **farewell** versions of the old Teknik Code and Teknik Core apps on the
same tag and add `TeknikCode-*`, `TeknikCore-*`, `latest-code.json` and `latest-core.json` to the same release.
They and `editor/`, `core-app/` are deleted in v0.11.0. The site keeps their file names redirecting for two releases.

## Auto-update (desktop)

Windows, macOS and Linux check for a new version 20 seconds after start and then once a day while "Check for
updates automatically" (Teknik menu) is on, and Teknik > Check for updates... checks by hand. The app always asks
before downloading or installing. The Code view's Settings > Updates uses the same switch.

- Feed: `https://github.com/teknikii/teknik-ai/releases/latest/download/latest.json` (`tauri.conf.json`), or
  `TEKNIK_UPDATE_URL`, or `"url"` in `updates.json`, for forks and mirrors.
- The Core pack is read from the same folder as the feed: `core-pack.json`, `core-pack.json.sig`, and each pack at
  the relative address inside the manifest. A fork that changes the feed serves its own packs with no other setting.
- Every update file and `core-pack.json` is signed with the Teknik updater key; the public key is in
  `src-tauri/tauri.conf.json` (`plugins.updater.pubkey`). CI signs with the GitHub secrets `TAURI_SIGNING_PRIVATE_KEY`
  and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`; on the server the key is `secrets/tauri-updater.key` (password in
  `secrets/keys.env`). If the key is lost, installed apps can no longer update themselves and need one manual
  reinstall with a new key.
- Android has no updater: new APKs come from teknik.sh/download and install over the old one (same signing key).
- Versions 0.3.0 and older have no updater; install 0.3.1 or newer once by hand.

## Build on your own machine

Common: Node 20+, Rust stable (`rustup`), then in `desktop/`: `npm install`, `npm run icons`, `npm run build`
(runs `prepare-app`, which copies `app/` and builds the Code view). Installers land in `src-tauri/target/release/bundle/`.
- **Linux (Debian/Ubuntu):** `sudo apt install libwebkit2gtk-4.1-dev libappindicator3-dev librsvg2-dev patchelf libssl-dev build-essential file`
  (Fedora: `webkit2gtk4.1-devel openssl-devel libappindicator-gtk3-devel librsvg2-devel`; Arch: `webkit2gtk-4.1 base-devel openssl appmenu-gtk-module libappindicator-gtk3 librsvg`).
- **Windows:** Visual Studio Build Tools with "Desktop development with C++", WebView2 (preinstalled on Windows 10/11).
- **macOS:** Xcode Command Line Tools (`xcode-select --install`). Universal build:
  `rustup target add aarch64-apple-darwin x86_64-apple-darwin && npm run prepare-app && npx tauri build --target universal-apple-darwin`.
- **Android:** Android Studio (SDK + NDK), Java 17, `export NDK_HOME=$ANDROID_HOME/ndk/<version>`,
  `rustup target add aarch64-linux-android armv7-linux-androideabi i686-linux-android x86_64-linux-android`,
  then `npm run android:init` (once) and `npm run android:build`. `android:init` runs `scripts/android-setup.mjs`, which
  makes the generated project Teknik's: microphone and notification permissions, no restart on fold, unfold, split
  screen or rotation, Share to Teknik, and `mobile/android/MainActivity.kt` (safe areas, the hinge for the page, shared
  items, notifications). Notifications (Settings, Notifications; off until turned on, Android asks once) come from the
  app itself while it runs in the background: there is no push service, so after Android pauses Teknik nothing
  arrives until it is opened again. A tap opens the conversation or page that waits.
- **iOS (a Mac with Xcode):** `rustup target add aarch64-apple-ios`, `brew install xcodegen`, then `npm run ios:init`
  (once) and `npm run ios:unsigned` for an unsigned `.ipa` (see [IOS.md](IOS.md)).
- **Core pack** (to test "Run Teknik Core on this computer" against your own feed):
  `node scripts/prepare-core-pack.mjs build --out ../core-pack`, sign `core-pack.json` with `npx tauri signer sign`,
  serve the folder next to a `latest.json` and point `TEKNIK_UPDATE_URL` at it.
- Rust unit tests: `cargo test --manifest-path src-tauri/Cargo.toml --lib`.
- Dev run with hot reload of the start page: `npm run dev`.

## What has and has not been tried

There is no Rust toolchain on the development server, so the native side is compiled and unit-tested only in CI
(apps.yml: Linux, Windows, macOS, Android, iOS, and the `core-pack` job, which verifies, unpacks and starts a real pack on
Linux x64). Not yet tried on a real desktop: the tray and "Start with my computer", the Code view's PTY and language
servers on Windows and macOS, the hand-off from the old apps, and the Core pack download on Windows and macOS.

## Versions

Tauri CLI 2.13.1 (npm), tauri 2.13.1, tauri-build 2.8.1, tauri-plugin-single-instance 2.5.5 (crates.io),
all checked to exist on 2026-12-18. `tauri.conf.json` validates against schema.tauri.app/config/2.13.1.
