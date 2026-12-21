# Teknik on iPhone and iPad

There are two ways. Neither needs a paid Apple account, and neither is in the App Store.

## 1. The web app (the easy way)

Open your own Teknik Core's address (for example `https://core.example.com`) in **Safari**, tap **Share**, then
**Add to Home Screen**. It opens full screen with its own icon, keeps you signed in and can use the microphone. It
never expires and updates itself with your Teknik Core.

## 2. Sideload the app

Every `v*` release has `Teknik-ios-unsigned.ipa`, the Teknik app for iPhone and iPad (iOS 15 or later, arm64)
without a signature. Apple only runs signed apps, so a sideloading tool signs it for your own device with your own
Apple ID while it installs it. Nothing is signed by us and nothing goes through us.

1. On your computer, download `Teknik-ios-unsigned.ipa` (teknik.sh/download, iPhone and iPad card, or the release
   page).
2. Install a sideloading tool, for example AltStore, SideStore or Sideloadly, and follow its own setup. Any tool that
   signs an `.ipa` with your Apple ID works; none of them is required.
3. Connect the iPhone or iPad, open the `.ipa` in the tool and sign in with your Apple ID when it asks. A free Apple
   ID is enough.
4. On the device: Settings, General, VPN and Device Management, trust your Apple ID. On iOS 16 and later, turn on
   Developer Mode (Settings, Privacy and Security) when iOS asks.
5. Open Teknik and connect it to your own Teknik Core or your own AI, as on any other device.

**The 7-day catch.** An app signed with a free Apple ID stops opening after 7 days. Refresh it in the tool before
then (some tools can refresh from the phone itself); your settings stay. A free Apple ID can also keep only a few
sideloaded apps at a time. A paid Apple Developer account signs for a year, but Teknik does not need one.

**Updates.** The app has no updater: install a newer `.ipa` the same way.

## What the app is

The same app as on Android: the bundled pages from `app/`, the phone layout (`app/mobile.css`, `app/js/mobile.js`:
the sidebar as a drawer in a compact window, beside the conversation on an iPad), chat, Waiting for you, Computers
and models, Settings and your linked computers' folders. The desktop-only parts (Code view on this computer, Teknik
Core on this computer, notifications, Quick ask, tray, updater) are compiled out (`#[cfg(desktop)]` in
`src-tauri`) and their capabilities are desktop only.

## How it is built

`.github/workflows/apps.yml`, job `ios`, on a macOS runner, with no Apple account and no secrets:

```
rustup target add aarch64-apple-ios
brew install xcodegen          # tauri ios init writes the Xcode project with it
npm run icons
npm run ios:init               # tauri ios init --ci, then the icons again for the Xcode project
npm run ios:unsigned           # prepare-app, then tauri ios build --target aarch64 --no-sign --ci
```

`tauri ios build --no-sign` archives the app without code signing and zips `Payload/Teknik.app` into the `.ipa`
(under `src-tauri/gen/apple/build/`). The job then checks the package before it goes anywhere: `Payload/Teknik.app`
with an `Info.plist`, bundle id `sh.teknik.app`, an arm64 executable, the microphone text from
`src-tauri/Info.ios.plist`, and no signing certificate. It writes the result as a notice on the run (readable
without signing in to GitHub), uploads `Teknik-<branch or tag>-ios-unsigned.ipa` as the `teknik-ios` artifact on
every run, and on a `v*` tag the release job publishes it as `Teknik-ios-unsigned.ipa` (a stable name, so
`releases/latest/download/Teknik-ios-unsigned.ipa` and teknik.sh/dl always point at the newest one).

On a Mac with Xcode the same commands build it locally.

## If an App Store or TestFlight build is ever wanted

That needs an Apple Developer Program membership (US$99 a year) and is not planned. It would be a second job that
signs with `--export-method app-store-connect` and the account's API key from repository secrets. App Review can
reject an app that only wraps a website (guideline 4.2).
