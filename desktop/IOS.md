# Teknik on iPhone and iPad

## Today: the installed web app (free, works now)
Open your Teknik Core (for example `https://core.example.com`) in **Safari**, tap **Share**, then **Add to Home Screen**.
It opens full screen with its own icon, keeps you signed in, and supports the microphone. This is the
supported iOS path until there is an Apple Developer account.

## Later: a real App Store / TestFlight app
Apple only installs signed apps, and signing needs an **Apple Developer Program** membership
(US$99 per year, https://developer.apple.com/programs/). Sideloading an unsigned build is not possible
on a normal iPhone.

Once the account exists:
1. In App Store Connect create the app with bundle id `sh.teknik.app`.
2. Create an App Store Connect API key (Users and Access > Integrations > Keys, role App Manager).
3. Add these GitHub repository secrets:
   - `APPLE_API_ISSUER`: the key's Issuer ID
   - `APPLE_API_KEY`: the key ID
   - `APPLE_API_KEY_P8`: the contents of the downloaded `AuthKey_<id>.p8`
   - `APPLE_DEVELOPMENT_TEAM`: your 10-character Team ID
4. Uncomment the `ios` job in `.github/workflows/apps.yml`, add a step before the build that writes
   `APPLE_API_KEY_P8` to `${{ runner.temp }}/AuthKey.p8`, and upload the resulting `.ipa` to TestFlight
   (`xcrun altool --upload-app` or the `apple-actions/upload-testflight-build` action).
5. Add `NSMicrophoneUsageDescription` to the generated iOS Info.plist (same text as `src-tauri/Info.plist`).

App Review note: an app that only wraps a website can be rejected (guideline 4.2). The native shell should
gain native value first (share sheet, notifications, offline local mode) before submitting.
