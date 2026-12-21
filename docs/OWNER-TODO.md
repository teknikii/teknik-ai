# Owner to-do: everything that needs you, in one go

Claude keeps building; this list collects every step only the owner can do. Do them in any order.
Each item says where and what. Secrets go into `/srv/apps/teknik-ai/.env` on the server (or hand them to Claude).

## First: security
- [ ] **Change the ai.teknik.sh web password.** The old one was written in this file and published in the public repo (git history keeps it). Pick a new one (Settings > Security, or ask Claude to set it), and don't reuse the old one anywhere. Then turn on two-factor (below).

## At home (your computer)
- [ ] **Teknik Core (headless) on your computer.** Easiest: install Teknik Core for your computer from https://teknik.sh/download, choose "Only run the computer for my Core" and pair it with a code from ai.teknik.sh > Settings > Install. Or on Linux, the command-line installer:
  `curl -fsSL https://ai.teknik.sh/install/core.sh | bash -s -- --token <engine token from secrets/keys.env (NODE_TOKEN_HOME_PC)>` (it shows your GPU, RAM and disk and asks which models to install)
  Paste any error to Claude. Then check https://ai.teknik.sh shows "computer online".
- [ ] **Teknik Code CLI:** `curl -fsSL https://ai.teknik.sh/install/code.sh | bash`, then `teknik-code`.
- [ ] **Try the apps on real devices:** Windows/Mac/Linux from https://teknik.sh/download, Android APK, the Teknik Code editor build, the Chrome and Firefox extensions. Note anything that looks off.
- [ ] **Try browser and computer use (phase 18) on a real computer**, once it is merged and your computer runs the new
  Teknik Core: in a Hands-on chat ask it to open a site and fill a form (Settings > Computers may offer to download the
  browser first). Computer use is off until you switch it on at that computer: This computer > Desktop control. On Linux
  X11 it installs xdotool, ImageMagick and xinput (enter your password when Linux asks); on a Mac it opens System
  Settings, switch on Teknik under Accessibility and Screen Recording. Check the stop key (Ctrl+Alt+Shift+Esc, Mac Control+Option+Shift+Esc)
  and the top-left corner both stop it. Windows and Mac computer use have not been run by Claude. See
  `docs/browser-and-computer-use.md`.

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

## Decisions
Answered 2026-12-20: no paid accounts or store sign-ups for now (no Apple Developer, no Windows signing, no Chrome/Firefox/Play stores);
iPhone stays the installed web app, installers stay unsigned, downloads only from teknik.sh/download.
Teknik Cloud = **free sync + backup** (Claude builds it). Offsite backups stay **paused**.
Prepared store material stays in `store/` and `docs/store-listings.md` if you change your mind.

## Done (for reference)
- Web password set (stored only in `secrets/keys.env`), API key and computer token (NODE_TOKEN_HOME_PC) in `secrets/keys.env`.
