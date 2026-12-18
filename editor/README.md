# Teknik Code (desktop editor)

The Teknik editor: Tauri 2 + CodeMirror 6, MIT licensed, written from scratch (see `docs/code-editor.md`).

- **Workbench:** open folder, file tree (create, rename, delete), tabs, syntax highlighting for 15 languages,
  search in files (respects `.gitignore`), integrated terminal (real PTY), status bar, dark and light themes.
- **AI panel:** your own provider (any OpenAI-compatible endpoint or Anthropic, through `packages/providers`) or a
  Teknik Core. *Edit file* proposes the whole updated file and shows each change inline with Accept / Reject;
  nothing is written until you save. *Ask* answers about the open file.
- **Language servers (M2):** starts servers already installed on the machine (typescript-language-server,
  rust-analyzer, pyright-langserver, gopls, clangd) through `@codemirror/lsp-client`: completion, hover,
  diagnostics, go to definition, rename, format.

## Layout
| Path | What |
|---|---|
| `web/src/` | UI (bundled by esbuild into `web/dist/`): `main.js` workbench, `editor.js` tabs + inline review, `tree.js` files + search, `terminal.js`, `ai.js`, `lsp.js`, `settings.js` |
| `web/src/adapter-tauri.js` | Calls the Rust commands; `adapter-mock.js` is the same interface in memory (browser demo and tests) |
| `src-tauri/src/lib.rs` | Rust commands: files, search (`ignore` crate), PTY (`portable-pty`), language-server stdio bridge |
| `scripts/sync-providers.mjs` | Copies `packages/providers/index.js` into `web/src/providers.js` (never edit the copy) |

## Build
```bash
cd editor && npm ci
npm run dev:web          # browser demo with the in-memory project: http://127.0.0.1:4477
npm run icons && npm run build   # native app for this OS (needs Rust + the Tauri prerequisites)
```
CI: `.github/workflows/editor.yml` (manual run) builds Linux, Windows and macOS. Tests: `node --test test/editor-e2e.test.js`.
