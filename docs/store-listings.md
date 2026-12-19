# Publishing Teknik in stores: owner checklist

Everything is prepared in `store/`; each section below is what to click, in order, once the account exists.
Review the two legal pages first, they are drafts written by Claude.

## 0. Review the legal drafts (once, before any store)
- [ ] Read https://teknik.sh/legal/privacy and https://teknik.sh/legal/terms (source: `site/src/legal.js`). They are
      DRAFTS: check that every statement is true for how you run things, and that you are happy with the contact route
      (GitHub issues + private vulnerability reporting, no email). Tell Claude any change.
- [ ] Every store below uses https://teknik.sh/legal/privacy as the privacy policy URL.
      (teknik.sh/privacy keeps redirecting to lunako.app for Luna; do not reuse it for Teknik.)

## 1. Chrome Web Store
Account: Chrome Web Store developer account (one-time $5) at https://chrome.google.com/webstore/devconsole
- [ ] Optional but recommended first: remove the fixed `https://(done 2026-12-19: the extension no longer has a built-in Core; it asks for access to the Core address each person enters)
- [ ] Build: `bash bin/build-extension.sh` and upload `dist/teknik-chrome.zip` (or take `teknik-chrome.zip` from the latest release).
- [ ] Store listing tab: paste Name, Summary, Description, Category (Productivity > Tools), Language from `store/chrome/listing.md`.
- [ ] Graphics: icon `extension/icons/icon128.png`; screenshots `store/chrome/screenshot-1..5-*.png`; small tile `store/chrome/promo-small-440x280.png`; marquee `store/chrome/marquee-1400x560.png`.
- [ ] Homepage https://teknik.sh/tools/chrome, support https://github.com/teknikii/teknik-ai/issues.
- [ ] Privacy practices tab: single purpose, each permission justification, remote code "No", data usage boxes and the three certifications, exactly as in `store/chrome/listing.md`; privacy policy URL https://teknik.sh/legal/privacy.
- [ ] Distribution: Public, all regions. Submit for review.

## 2. Firefox Add-ons (AMO)
Account: free Firefox account at https://addons.mozilla.org/developers/
- [ ] Upload `dist/teknik-firefox.zip` (or from the latest release) as a listed add-on.
- [ ] Source code question: "contains minified third-party libraries" (marked, DOMPurify; versions in `extension/vendor/`).
- [ ] Paste Name, slug, Summary, Description, Categories, Tags, Homepage, Support site, License (MIT), Privacy policy from `store/firefox/listing.md`; screenshots from `store/firefox/`.
- [ ] Paste the "Notes to reviewer". Submit.

## 3. Windows: winget (free) and Microsoft Store (optional)
- [ ] On a Windows PC with winget and wingetcreate: `winget validate --manifest store\winget\manifests\t\Teknik\Teknik\0.3.0`, test-install it, then `wingetcreate submit ...` (needs a GitHub login; it opens a PR to microsoft/winget-pkgs).
- [ ] Decide URL style first (read `store/winget/README.md`): every release needs a new manifest, or switch to versioned download URLs. Claude can automate manifest updates in CI.
- [ ] Teknik Code and Teknik Core: fill version + SHA256 after their first release, then submit the same way.
- [ ] Microsoft Store (optional): Partner Center account, then a Win32 app listing using the MSI; reuse the Chrome description adapted for the desktop app.

## 4. Linux: Flathub (later)
- [ ] Nothing to click yet. `store/flathub/NOTES.md` lists what Claude needs to build (manifest with vendored sources, AppStream metadata, domain verification file). Say go when you want it.

## 5. Android: Google Play
Account: Google Play Console developer account (one-time fee) at https://play.google.com/console
- [ ] Tell Claude when the account exists: CI must first build an AAB and bump versionCode per release (`store/google-play/listing.md`, "CI changes").
- [ ] Create the app "Teknik", Productivity; paste short and full description; upload icon, feature graphic and phone screenshots (Claude can render the feature graphic and screenshots).
- [ ] Data safety form: answers in `store/google-play/listing.md`. Privacy policy https://teknik.sh/legal/privacy. Add a contact email (Play requires one).
- [ ] Upload the AAB to Internal testing first, then promote to Production.

## 6. iPhone (decision, see OWNER-TODO)
- Needs an Apple Developer account ($99/year). Until then the installed web app (Share > Add to Home Screen) is the iPhone version.
