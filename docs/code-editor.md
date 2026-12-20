# Code: the editor inside Teknik (was Teknik Code, Phase 6)

**Now part of Teknik (2026-12-20, one-app plan).** The Teknik Code editor is the **Code** view of the Teknik desktop
app. Open a folder with File > Open folder... (Ctrl/Cmd+Shift+O), from Code in the chat sidebar, or with
`teknik code --desktop <dir>`; each folder gets its own window. User guide: [desktop.md](desktop.md).

| Then (`editor/`) | Now |
|---|---|
| `editor/web/` | `desktop/code/` (bundled into `desktop/dist/code/` by `desktop/scripts/build-code.mjs`) |
| `editor/src-tauri/src/lib.rs` commands | `desktop/src-tauri/src/code/{fs,search,git,pty,lsp,credentials}.rs`, same names and arguments, only in `code-*` windows (`capabilities/code.json`) |
| Own AI settings in localStorage | Own-AI mode shares the chat app's provider settings and history; Core mode signs in by device link, key in `<config>/credentials.json` |
| Own update check, `latest-code.json` | Teknik's one updater (`latest.json`) |
| `TeknikCode-*` downloads | One last farewell version (built by `.github/workflows/editor.yml` on the v0.8.0 tag) that hands its settings to Teknik; `editor/` and that workflow are deleted in v0.10.0 |

Code conversations are saved in Teknik history with `source: "editor"` and the folder in `meta.folder` (contracts
section 27), shown with a Code badge. Not yet tried on a real desktop since the merge: the PTY and language servers
on Windows and macOS (CI builds and unit-tests them).

The rest of this file is the original design (2026-12-18), kept for the reasoning. Paths in it refer to the old
`editor/` layout.

---

Design for the Teknik Code desktop editor: written from scratch, MIT licensed, for Windows, macOS and Linux, with the
same AI, memory and tools as every other Teknik app.

Status at the time: design, 2026-12-18; option (b) was chosen and built. Versions below were checked on npm and
crates.io on 2026-12-18.

**License rule:** Zed (`/srv/apps/teknik-ai-refs/zed`, GPL-3.0) is reference for product ideas only. Never copy,
translate or paraphrase its code. Everything we depend on must be MIT, Apache-2.0 or similar permissive.

## 1. Requirements

From `docs/PLAN.md` (phase 6, principles 1 to 6):

| # | Requirement | Notes |
|---|---|---|
| R1 | From scratch, MIT | Permissive dependencies only |
| R2 | Windows, macOS, Linux; built in our CI | Same pipeline as `.github/workflows/apps.yml` |
| R3 | AI panel on the **shared provider layer** (`packages/providers`, phase 1) | Works with a Teknik Core *or* the user's own AI (any OpenAI-compatible endpoint, Anthropic, local models) |
| R4 | Uses Core tools, memory and history when connected | Conversations with `source: "editor"` show in Teknik (the app) |
| R5 | AI edits shown as **inline diffs** the user accepts or rejects per change | Never write silently |
| R6 | Language intelligence via **LSP**: completion, hover, diagnostics, go to definition, rename, format | Any language server the user has installed |
| R7 | Integrated **terminal** (real PTY) | Shell, test runs |
| R8 | **Search** across the project (files and text, respects .gitignore) | ripgrep-class speed |
| R9 | **Git**: status in the tree, diff gutter, stage, commit, branch | Enough for daily work; not a full git GUI |
| R10 | Big files stay smooth | Logs and generated files of 100k+ lines |
| R11 | One ecosystem | Reuse the app's UI pieces, providers and look; no second design system |

## 2. The two candidate stacks

### (a) Rust + gpui

- **gpui** 0.3.0 (crates.io, updated 2026-12-09), Apache-2.0, repo `zed-industries/gpui`. GPU-drawn (Metal, DirectX 11,
  wgpu), runs on macOS, Windows, Linux, FreeBSD and the web; iOS experimental. **Pre-1.0 with breaking changes**, no MSRV
  promise, tracks latest stable Rust; the README lists dependency patches apps must copy (calloop, khronos-egl).
- gpui itself has **no code editor**: its examples are `input.rs`, `text.rs`, `uniform_list.rs`, `tree.rs` and similar.
  Zed's editor is GPL, so it is off limits.
- **gpui-component** ("GPUI Kit") 1.0.0, Apache-2.0, repo `longbridge/gpui-kit`: 60+ components and a **code editor**
  with tree-sitter highlighting and LSP diagnostics, completion and hover, "stable performance at 200K lines". It builds
  on snapshot crates (`gpui-pre-*`) of gpui. This makes (a) realistic.
- Terminal: `alacritty_terminal` 0.26.0 (Apache-2.0) for the emulator, `portable-pty` 0.9.0 (MIT) for the PTY.
- Text and syntax: `tree-sitter` 0.27.3 (MIT), `ropey` (MIT/Apache; 2.0 still beta), LSP types `lsp-types` 0.97.0 (MIT).
- Git: `gix` 0.91.0 (MIT/Apache) or `git2` (MIT/Apache, links libgit2).
- AI: would need a **Rust port of `packages/providers`** or an embedded JS runtime. Neither reuses `app/` UI code.

### (b) Tauri 2 + CodeMirror 6 (Monaco as the alternative editor)

- **Tauri** 2.13.x (Apache-2.0 OR MIT; we already ship it in `desktop/`, CLI 2.13.1). Uses the OS webview: WebView2 on
  Windows, WKWebView on macOS, **WebKitGTK on Linux** (the weakest of the three). Tauri 3 is in alpha (3.0.0-alpha.7),
  so plan one migration later.
- **CodeMirror 6** (MIT): `@codemirror/view` 6.44.3, `state` 6.7.6, `language` 6.13.1, and official add-ons:
  - `@codemirror/lsp-client` 6.3.2: completion, hover, diagnostics, definition, implementation, type definition,
    references, rename, signature help, format. Transport is pluggable (we bridge to language-server processes run by
    the Rust side).
  - `@codemirror/merge` 6.13.0: `unifiedMergeView` with per-chunk `acceptChunk` / `rejectChunk`. That is R5 out of the
    box (proven in the spike, section 7).
  - Viewport-based rendering keeps big documents usable; syntax via Lezer grammars, or tree-sitter through
    `web-tree-sitter` 0.27.3 (MIT) where Lezer is missing.
- **Monaco** 0.58.0 (MIT) is the alternative: richer out of the box (VS Code's editor), much heavier, harder to theme
  to our look, and its LSP story needs third-party glue. CodeMirror fits our size and style better.
- Terminal: `@xterm/xterm` 6.0.0 (MIT) + `@xterm/addon-fit`, PTY from `tauri-plugin-pty` 0.3.1 (MIT) or our own small
  Rust command using `portable-pty` (MIT).
- Files and processes: `@tauri-apps/plugin-fs` 2.8.0, `@tauri-apps/plugin-shell` 2.6.0 (MIT/Apache); search with the
  `ignore` + `grep-searcher` crates (ripgrep's libraries, MIT/Unlicense) behind a Tauri command.
- AI: `packages/providers` and the app's rendering (`app/js/render.js`: markdown, code blocks, tool cards, approvals)
  are reused **as is**. The editor talks to Core with the same client as the app.

## 3. Comparison

| | (a) Rust + gpui + gpui-component | (b) Tauri 2 + CodeMirror 6 |
|---|---|---|
| Dev speed for us | Slow: new language and framework, pre-1.0 churn, no reuse of our JS | Fast: same JS stack as app, extension and site; editor features are official packages |
| Raw performance | Best: GPU rendering, native text, 120 fps; editor proven at 200k lines | Good: viewport rendering handles large files; webview overhead; Linux WebKitGTK is the slow spot |
| LSP | In gpui-component (diagnostics, completion, hover); more features to build | Official `@codemirror/lsp-client` covers the full common set |
| Terminal | `alacritty_terminal` (Apache-2.0), excellent | xterm.js 6, very good; PTY via Rust command |
| Tree-sitter | Native, first class | Lezer by default; `web-tree-sitter` WASM where needed |
| Inline AI diffs | Build ourselves on the editor component | `@codemirror/merge` accept/reject per chunk, done |
| Reuse of `app/` and `packages/providers` | None (needs a Rust provider layer, a second implementation: fragmentation) | Full: one provider layer, one renderer, one look |
| Binary size | Native binary, no webview; to be measured in M1 | Small bundle (system webview), to be measured in M1 |
| Windows / macOS / Linux maturity | gpui runs on all three; pre-1.0 breakage | Tauri 2 stable on all three; we already build it in CI |
| Contributor accessibility | Rust + GPU UI framework: small pool | Web developers: very large pool |
| License of key deps | gpui, gpui-component, alacritty_terminal: Apache-2.0; tree-sitter, portable-pty, lsp-types: MIT; gix: MIT/Apache | Tauri: Apache/MIT; CodeMirror, lsp-client, merge, xterm.js, web-tree-sitter, Monaco: MIT; tauri-plugin-pty: MIT |
| Fit with Teknik principles | Breaks principle 2 (second provider layer, second UI kit) | Matches principles 1, 2, 3 and 4 |

## 4. Recommendation

**Build Teknik Code desktop on Tauri 2 + CodeMirror 6.** It ships in weeks rather than months, reuses the shared
provider layer and the app's AI UI (so there is one implementation of chat, tools and approvals), gets inline diff
review and LSP from official MIT packages, and runs through the Tauri pipeline we already have. Keep gpui +
gpui-component as the documented plan B if Linux webview performance or very large files prove to be a real problem
in M5. Move to it only for the editor surface, and only after `packages/providers` has a stable API worth porting.

**Owner decision:** approve (b) Tauri 2 + CodeMirror 6 (recommended), or choose (a) Rust + gpui.

## 5. Architecture (option b)

```
 Teknik Code (Tauri 2 window)
 +-----------------------------------------------------------------------------+
 |  Web UI (JS)                                                                 |
 |   workbench: layout, tabs, command palette, settings, keymap                 |
 |   editor:   CodeMirror 6 + lsp-client + merge (inline AI diffs)              |
 |   tree:     files + git status        search panel        git panel          |
 |   terminal: xterm.js                                                         |
 |   ai panel: app/js/render.js (shared)  ->  packages/providers (shared)       |
 |                                         \-> Teknik Core API (when connected) |
 +---------------------------- Tauri IPC (commands + channels) ----------------+
 |  Rust side                                                                   |
 |   fs: read/write/watch (plugin-fs + notify)     search: ignore + grep crates |
 |   pty: portable-pty sessions                    lsp: spawn servers, stdio <-> channel
 |   git: gix (status, diff, stage, commit)        ai-tools: workspace tools for the AI,
 |                                                 behind the same approval rules as Core
 +-----------------------------------------------------------------------------+
```

Modules (new folders in the one repo):

| Path | Contents |
|---|---|
| `packages/providers/` | Shared provider layer (phase 1); used here unchanged |
| `packages/ui/` | Pieces extracted from `app/` so app and editor share them: markdown renderer, tool cards, approval cards, logo mark, theme tokens |
| `editor/web/` | Workbench, editor setup, tree, search, git, terminal and AI panels |
| `editor/src-tauri/` | Rust commands: fs, watch, search, pty, lsp bridge, git, workspace tools |
| `editor/lsp/` | Default language-server registry (detect installed servers, start per workspace) |
| `.github/workflows/apps.yml` | Adds the editor bundles next to the app bundles |

AI tools in the editor run **locally** against the open workspace (read, write as a proposed diff, search, run in
terminal with approval). When connected to a Core, conversations sync there (`source: "editor"`) and Core tools
(web search, memory, image) are available too.

## 6. MVP scope and milestones

MVP = open a folder, edit with LSP, run a terminal, search, commit, and use AI to propose edits you review inline.

| Milestone | Scope | Done when |
|---|---|---|
| **M1 Shell** | Tauri app `editor/`, workbench layout, file tree, tabs, CodeMirror with Lezer languages, open/save, file watching, theme and logo from `packages/ui` | Opens this repo on all three OSes from CI, edits and saves; startup and bundle size measured and recorded |
| **M2 Language** | LSP bridge (spawn, stdio over Tauri channel), lsp-client wired, diagnostics list, go to definition, rename, format; project search panel | TypeScript and Rust servers work on this repo; search across 10k files returns in under a second |
| **M3 AI** | AI panel from `packages/ui` + `packages/providers`; own-AI and Core modes; context = open file, selection, diagnostics; edit proposals as `unifiedMergeView` with accept/reject per chunk; workspace tools with approval | Ask for a change across two files, review both inline, accept one chunk, reject another |
| **M4 Terminal + Git** | xterm.js + PTY sessions, run-tests button; git status in tree, diff gutter, stage, commit, branch switch | Run `npm test` in the panel; make a commit without leaving the editor |
| **M5 Polish + release** | Command palette, keymaps (default + VS Code-like), settings, crash reporting off by default, large-file mode, signed builds where possible, teknik.sh download page | Public beta on teknik.sh/download; 100k-line file scrolls and edits smoothly on Linux, or plan B is triggered |

Rough effort with AI-assisted development: M1 1 week, M2 1 to 2 weeks, M3 1 to 2 weeks, M4 1 week, M5 1 to 2 weeks.
Phase 1 (`packages/providers`) must land before M3.

## 7. Spike (proof of concept)

A Tauri-free browser prototype (not in the repo; `scratchpad/code-spikes/`): file tree, CodeMirror 6 editor
(bundled with esbuild, 640 KB minified including JS and Markdown languages and the merge add-on), a terminal panel
placeholder and an AI panel that streams from an OpenAI-compatible endpoint (`app/dev/mock-providers.js`) with the
same streaming shape `packages/providers` will expose. "Apply to cursor" turns the AI's code block into a proposed
change shown inline with **Accept / Reject** buttons from `@codemirror/merge`; accepting writes it into the file.
Verified in headless Chromium with no page errors. Screenshots: `editor-1-open.png`, `editor-2-diff.png`.

Not covered by the spike: Tauri IPC, real PTY, LSP processes, git. These are M1 to M4.
