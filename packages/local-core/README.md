# @teknik/local-core

Own AI with no Teknik Core: the part of the app's own-AI mode that does not care where things are kept. MIT, no
dependencies and no imports, so the same file runs in the browser and in Node.

- `createLocalBackend({store, config, streamChat, listModels, ApiError?, uuid?, now?})` answers the same `/api/*`
  paths as a Core (conversations, projects, memories, settings, status) and runs a turn against the user's own
  provider with the `remember` and `recall` tools. It returns `request`, `streamMessage`, `exportAll`, `importAll`,
  `runTool`, `buildSystem` and a few helpers.
- `makeSyncAdapter({store, config, sha256Hex, providers})` is what Teknik Cloud sync (`packages/cloud-client`) reads
  and writes.
- Pure helpers: `titleFrom`, `historyFor`, `modelId`, `parseModelId`, `searchMemories`, `runMemoryTool`, ...

Who plugs in what:

| | Store | Settings | Provider layer |
|---|---|---|---|
| The app (`app/js/backend-local.js`) | IndexedDB (`app/js/local/store.js`) | localStorage (`app/js/local/config.js`) | `app/js/providers` |
| `teknik` (`packages/cli/local`) | files (`packages/local-store`) | own-AI profiles + `settings.json` | `packages/providers` |

Keep this file the single source. `bin/sync-providers.sh` copies it to `app/js/local-core/index.js`;
`test/local-core.test.js` fails if the copy drifts and runs one script over both kinds of store.
