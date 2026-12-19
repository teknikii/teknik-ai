# Owner to-do: everything that needs you, in one go

Claude keeps building; this list collects every step only the owner can do. Do them in any order.
Each item says where and what. Secrets go into `/srv/apps/teknik-ai/.env` on the server (or hand them to Claude).

## At home (your computer)
- [ ] **Teknik Core (headless) on your computer.** Easiest: install Teknik Core for your computer from https://teknik.sh/download, choose "Only run the computer for my Core" and pair it with a code from ai.teknik.sh > Settings > Install. Or on Linux, the command-line installer:
  `curl -fsSL https://ai.teknik.sh/install/core.sh | bash -s -- --token <engine token from secrets/keys.env (NODE_TOKEN_HOME_PC)>` (it shows your GPU, RAM and disk and asks which models to install)
  Paste any error to Claude. Then check https://ai.teknik.sh shows "computer online".
- [ ] **Teknik Code CLI:** `curl -fsSL https://ai.teknik.sh/install/code.sh | bash`, then `teknik-code`.
- [ ] **Try the apps on real devices:** Windows/Mac/Linux from https://teknik.sh/download, Android APK, the Teknik Code editor build, the Chrome and Firefox extensions. Note anything that looks off.

## Accounts and keys
- [ ] **Two-factor login:** ai.teknik.sh > Settings > Security: add an authenticator app and/or a passkey, save the recovery codes.
- [ ] **Google (Gmail + Calendar):** console.cloud.google.com > new project > enable Gmail API + Google Calendar API >
  OAuth consent screen (External, add yourself as test user, scopes `gmail.modify` + `calendar.events`) >
  Credentials > OAuth client "Web application", redirect `https://ai.teknik.sh/api/connectors/oauth/google/callback`.
  Give Claude `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`.
- [ ] **Microsoft 365 / Outlook:** entra.microsoft.com > App registrations > New (accounts in any org + personal) >
  Web redirect `https://ai.teknik.sh/api/connectors/oauth/microsoft/callback` > Certificates & secrets: new client secret >
  API permissions (delegated Graph): `offline_access openid email User.Read Mail.ReadWrite Mail.Send Calendars.ReadWrite`.
  Give Claude `MS_CLIENT_ID` and `MS_CLIENT_SECRET`.
- [ ] **Push notifications on iPhone:** add ai.teknik.sh to the Home Screen (Share > Add to Home Screen), open it from there, Settings > Connections > enable notifications.

## Decisions (no rush)
- [ ] **iPhone native app:** Apple Developer account ($99/year) for TestFlight/App Store, or stay with the installed web app.
- [ ] **Code signing:** Windows certificate and Apple notarization, so installers stop showing "unknown publisher" warnings.
- [ ] **Store listings** (everything is prepared; step-by-step in `docs/store-listings.md`, review the legal drafts at teknik.sh/legal first):
  - [ ] Chrome Web Store: developer account ($5 once), upload + paste from `store/chrome/listing.md`.
  - [ ] Firefox Add-ons: free account, upload + paste from `store/firefox/listing.md`.
  - [ ] winget (Windows): validate + `wingetcreate submit` the manifests in `store/winget/`.
  - [ ] Microsoft Store (optional): Partner Center account, Win32 listing.
  - [ ] Flathub (Linux): say go and Claude prepares the manifest (`store/flathub/NOTES.md`).
  - [ ] Google Play: Play Console account, then Claude switches CI to AAB (`store/google-play/listing.md`).
- [ ] **Teknik Cloud:** what it should be (hosted storage/sync, hosted Core) and whether it is paid.
- [ ] **Offsite backups:** the server's offsite backup is paused (disk space); Teknik backups are local only until it resumes.

## Done (for reference)
- Web password set (Waddles2017), API key and computer token (NODE_TOKEN_HOME_PC) in `secrets/keys.env`.
