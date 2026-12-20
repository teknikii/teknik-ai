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
- **Git (M4):** Git tab with the branch picker, changed files (staged and not), stage / unstage, commit (Ctrl+Enter),
  recent commits; changed files are marked in the tree; clicking a change shows the diff against the last commit
  inline. The native side runs `git` with an argument list and an allow-list of subcommands (`git_run` in `lib.rs`),
  never a shell string; paths always come after `--`.
- **Project AI (M3):** *Project* mode lets the model look around with read-only tools (`list_dir`, `read_file`,
  `search`, plus the Core's `web_search` / `fetch_url` when connected to a Teknik Core) and propose edits to several
  files with `propose_edit`. Nothing is written until you act: review a file change by change, or accept / reject
  whole files (Accept all / Reject all). Paths outside the project are refused.
- **Workbench polish (M5):** command palette (Ctrl+Shift+P), go to file (Ctrl+P, fuzzy), keyboard shortcuts list
  (Ctrl+K), settings for tab size, tabs vs spaces, font, save automatically (after a pause or on focus loss).
- **Large files:** over 30,000 lines or 2 MB, the per-keystroke extras (bracket matching, match highlighting,
  autocomplete, folding, language server) turn off; over 2 MB syntax highlighting turns off too. The status bar
  says so. Measured in `test/editor-e2e.test.js` (headless Chromium, 4-core ARM server, software rendering):
  50,000 lines / 4.4 MB opens in about 40 ms, scrolls to the end in about 40 ms, about 4 to 5 ms per keystroke
  (the same as a 15-line file). With highlighting kept on, the same file cost about 13 ms per keystroke.

## Layout
The web UI moved into Teknik: it is now the Code view at `desktop/code/` (built by `desktop/scripts/build-code.mjs`
into `desktop/dist/code/` with `npm run prepare-app` in `desktop/`). This folder keeps only what the last builds of
the separate Teknik Code app need, and goes away after that release.

| Path | What |
|---|---|
| `../desktop/code/src/` | UI: `main.js` workbench + command registry, `editor.js` tabs + inline review + diff, `tree.js` files + search, `git.js` + `git-panel.js`, `project-ai.js` (tool loop), `palette.js`, `terminal.js`, `ai.js`, `lsp.js`, `settings.js`. `providers.js` re-exports `packages/providers` (no copy) |
| `../desktop/code/src/adapter-tauri.js` | Calls the Rust commands; `adapter-mock.js` is the same interface in memory (browser demo and tests) |
| `src-tauri/src/lib.rs` | Rust commands: files, search (`ignore` crate), PTY (`portable-pty`), language-server stdio bridge, `git_run` |
| `scripts/build.mjs` | Bundles `desktop/code` into `web/dist/` (what this app's `tauri.conf.json` ships), with this folder's packages |

## Build
```bash
cd editor && npm ci
npm run dev:web          # browser demo with the in-memory project: http://127.0.0.1:4477
npm run icons && npm run build   # native app for this OS (needs Rust + the Tauri prerequisites)
```
CI: `.github/workflows/editor.yml` (manual run) builds Linux, Windows and macOS. Tests: `node --test test/editor-e2e.test.js`
(builds and serves the Code view from `desktop/`).
