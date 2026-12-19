# Google Play listing: Teknik (draft)

Needs: a Google Play Console developer account (owner, one-time fee) and an Android App Bundle (AAB).

## Store listing
**App name** (max 30): Teknik
**Short description** (max 80): Your own AI: chat with your Teknik Core, your API key or a local model.
**Full description** (max 4,000):

Teknik is an open-source AI chat app that works with the AI you choose. Connect it to your own Teknik Core, use an API key from a provider like OpenAI, Anthropic, OpenRouter or Groq, or talk to a model running on a computer you own.

- Fast, streaming answers with formatting and code highlighting
- Send photos and screenshots to vision models
- With a Teknik Core: your chat history, memory, projects, tools and your Teknik Crew on every device
- Anything that acts on your computer or accounts waits for your Allow or Deny
- No ads, no tracking, no account with us. Your chats go to the AI you choose.

Open source under the MIT license: https://teknik.sh/code/app

**App category**: Productivity. **Tags**: AI assistant, Chat.
**Contact**: website https://teknik.sh, support via https://github.com/teknikii/teknik-ai/issues (Play requires an email address too; the owner must supply one in the console).
**Privacy policy**: https://teknik.sh/legal/privacy
**Graphics**: icon 512x512 (`app/icons/icon-512.png`), feature graphic 1024x500 (render from `store/tools/compose.js` with the marquee layout at that size), phone screenshots (portrait, at least 2; take them from the app's phone layout).

## Data safety form (matches the privacy policy)
- Data collected by the developer: none. Data shared: none.
- Data the app sends at the user's direction to the service they configure (their Core or AI provider): messages, photos they attach. Declare as "not collected" only if the console accepts user-directed transfers to a user-chosen server; otherwise declare "Messages" and "Photos" as collected for "App functionality", not shared, encrypted in transit, user can delete.
- Encryption in transit: yes (HTTPS), except when the user points the app at a plain http address on their own network.

## CI changes needed before the first upload
1. Build an AAB as well as the APK: `tauri android build --aab --target aarch64` (add `armv7` and `x86_64` targets for wider device support; Play serves per-device splits, so size is not a concern for the AAB).
2. Play App Signing: upload the AAB signed with an upload key. The existing release keystore (`ANDROID_KEYSTORE_*` secrets) can be the upload key, or create a separate one; enroll in Play App Signing when creating the app.
3. Increase `versionCode` on every release (derive it from the tag, e.g. 0.3.0 -> 300) in `desktop/src-tauri/tauri.conf.json` / the generated Gradle config.
4. Target API level: meet Play's current target SDK requirement (check the console; Tauri's generated project sets it, raise it in `build.gradle.kts` if needed).
5. Optional: upload from CI with the Play Developer API (a service account JSON as a GitHub secret) to the internal testing track.
