# @teknik/local-store

Own-AI history, memories, projects and settings in files, for the `teknik` command and the OpenCode plugin in local
mode. The Node twin of the app's IndexedDB store: same methods and records, so `packages/local-core` runs on either.
MIT, no dependencies, Node 18+, CommonJS.

The folder is `$TEKNIK_HOME/local` (`~/.local/share/teknik/local`, `%LOCALAPPDATA%\Teknik\local` on Windows). File
layout: `docs/contracts.md` section 30. Writes are atomic and several processes can write at once (a short lock).

- `openStore(dir?)` returns a `FileStore` with the app store's methods (`listConversations`, `addMessage`,
  `memories`, ...), `settings()` / `updateSettingsFile(fn)`, and the terminal-session methods `linkConversation`,
  `getConversationByExternal` and `importMessages` (same rules as Core's `/api/conversations/external` and `/import`).
- `createStore(options)` is the OpenCode plugin's store adapter (`packages/opencode-plugin/README.md`, "Own AI, no
  Core"). Plugin options: `{"mode": "local", "store": "<path to this index.js>", "dir": "<store folder>"}`.
  `teknik code` writes these for an own-AI profile (`packages/cli/local/opencode.js`).
