
# One app: Teknik on the desktop, `teknik` in the terminal

Status: plan, 2026-12-20. Owner decisions:
1. The Teknik desktop app and the Teknik Code editor become one desktop app called **Teknik**. It opens to chat and has a **Code** view that opens a project folder in the full editor layout. Phone and web stay chat-first. The separate editor release goes away.
2. The terminal command loses nothing and gains everything: it is "both apps and more".
3. "The more we can combine the better": Teknik Core for your computer (the tray app in `core-app/`) folds into the same app as an option the user chooses. Every other piece that can merge is reviewed in section 6.

Names used here: **Teknik** (the app), **Teknik Core** (the brain, wherever it runs), **Hands-on mode**, **Code** (the editor view inside Teknik), **`teknik`** (the terminal command). User-facing text never says Cowork, Engine or Teknik Chat. Internal ids and file names (`node/teknik-engine.js`, `/api/engines`, `tn_`) stay as they are.

Neutrality (unchanged and enforced by `test/no-hosted-defaults.test.js`): nothing defaults to ai/chat/cloud.teknik.sh. Every Core, Cloud, WebDAV, update or download address is chosen by the user, or comes from the release feed that the update override (`TEKNIK_UPDATE_URL` / `updates.url` / `update-source`) can replace.

---

## 1. Where things are today

| Piece | Path | Shape |
|---|---|---|
| Teknik web app | `app/` (`app.js` 739 lines, `js/*.js`) | Static ES modules, no build. Core mode (`backend-core.js`, cookie + CSRF) or own-AI mode (`backend-local.js`, IndexedDB + localStorage, answers the same `/api/*` paths) |
| Desktop shell | `desktop/` (`src-tauri/src/lib.rs` 239 lines) | Tauri 2, identifier `sh.teknik.app`, feed `latest.json`. Opens bundled `connect.html`, then **navigates the window to the Core's own origin**. Remote pages get no IPC (capability covers bundled pages only). `shim/teknik-native.js` sets `window.teknikNative {app, version, platform, changeServer()}`. Also builds Android. Plugins: single-instance, updater, dialog |
| Teknik Code editor | `editor/` (`web/src/*.js`, `src-tauri/src/lib.rs` 595 lines) | Tauri 2, identifier `sh.teknik.code`, feed `latest-code.json`, `withGlobalTauri: true`. esbuild bundle of CodeMirror 6 + xterm.js. Rust commands: `list_dir read_file write_file create_file create_dir rename_path remove_path search git_run pty_spawn pty_write pty_resize pty_kill lsp_start lsp_send lsp_stop check_updates get_auto_updates set_auto_updates`. Crates: portable-pty 0.9, ignore 0.4. Settings in localStorage `teknik.code.settings` (own AI or Core URL + `tk_` key) |
| Teknik Core for your computer | `core-app/` (`src-tauri/src/lib.rs` 405, `runtime/*.js`, `ui/ui.js` 646) | Tauri 2 tray app, identifier `sh.teknik.core`, feed `latest-core.json`. Node 20 sidecar (`externalBin binaries/node`) + `bundle/teknik` resources (about 30 MB, PGlite 27 MB). Modes local (Core on PGlite) and attach (pair with a server Core). Plugins: tray, shell, single-instance, autostart (`--minimized`), updater, dialog. Control API on 127.0.0.1 with per-run token. Signs the web app in through `/api/auth/desktop` |
| Terminal coding agent | `computer/code.sh`, `packages/opencode-plugin` | OpenCode 2.6.4 pinned. `teknik` provider (coder/main/quick) with key from `~/.config/teknik/code.key`. Plugin: session mirror (`/api/conversations/external`, `/import`), subagent tool cards, instructions + memories + continued history in context, tools `teknik_web_search/fetch_url/remember/recall/generate_image`. `teknik-code --continue <id>` uses `--standalone`. **Needs a Core today** (key required) |
| Terminal dashboard | `packages/tui` (595 lines), `node/engine/dashboard*.js` | Dependency-free full-screen UI. Sections Home, Models, Memory, Context, Connections, Logs, Health, Settings. Parity with the desktop Core app is enforced by `test/parity.test.js` |
| Headless Core on a computer | `node/teknik-engine.js` + `node/engine/*` | `teknik-core` (aliases `teknik-engine`, `teknik-node`): run, ui, models, ops, update, status, doctor, logs, bench, bugreport, autostart, start/stop/restart, backend, components, pair, settings, uninstall, version |
| Core admin CLI | `bin/teknik.js` | Run as `node bin/teknik.js` on the server or in the container: migrate, key create/list/revoke, scopes, engine-token create/list/revoke, password set, 2fa status/disable |
| Installers | `computer/install.sh`, `computer/code.sh`, `install/self-host.sh`, served by `core/api/system.js` as `/install/{core,engine,node,code}.sh` | Separate scripts, each with its own flags |
| CI | `.github/workflows/apps.yml` (Teknik 4 OS), `editor.yml` (TeknikCode-*), `core-app.yml` (TeknikCore-*), `opencode-nightly.yml` | One release per tag, with assets from all three |
| Site | `site/src/releases.js` (`PLATFORMS`, `EDITOR_PLATFORMS`, `CORE_PLATFORMS`, `KNOWN_FILES`), `site/src/pages.js` (/download) | Three download sections |

OpenCode 2.6.4 extension points (checked in `/srv/apps/teknik-ai-refs/opencode/packages/plugin/src`):
- Server plugin `ctx`: `event.subscribe`, `session.hook('context')`, `session.synthetic`, `session.get`, `tool.transform`, `command.transform` (slash commands with `execute({sessionID, prompt})`), `websearch.transform` (add a web search provider and set the default), `permission.assert` (ask the user through OpenCode's own approval prompt), `provider/model/agent/mcp/skill/reference/integration.transform`, `storage`, `rpc`.
- TUI plugin: a package exporting `./tui` loads into the terminal UI (`@opencode/plugin/tui`). Its `Context` has `ui` (pages registered as routes `{type:'plugin'}`, `session.panel`, dialogs alert/confirm/prompt/select, toast), `keymap` (commands in the palette and slash completion), `attention.notify` (OS notification + sound), `storage`, and slots `sidebar.content`, `sidebar.footer`, `home.footer.status`, `prompt.footer.status`, `session.composer.top`. Rendering uses `@opentui/solid` (JSX), so a TUI plugin needs a build step.

---

## 2. Feature inventory

Legend for the Terminal column: **has** = works in the terminal today, **gains** = this plan adds it, **n/a** = not sensible in a terminal (reason given). "After the merge" names where the feature lives.

### 2.1 Teknik (the app: `app/`)

| # | Feature | Today | After the merge | Terminal |
|---|---|---|---|---|
| A1 | First-run choice: Teknik Core or your own AI | `app.js` showSetup | Same in web/phone. Desktop: the three-way first run (section 4.6) | gains: `teknik setup` (Core by device link or own AI) |
| A2 | Sign in: password, 2FA codes, passkeys, recovery codes | `app.js`, `security.js` | Same | gains: `teknik login` uses device link (approve in the app), so 2FA happens in the app. Passkeys n/a in a terminal (WebAuthn needs a browser), covered by device link |
| A3 | Conversations: list, search, new, rename, delete | `app.js`, `api.js` | Same | gains: `teknik chats [list|search|show|rename|rm|export]` |
| A4 | Streaming chat with model picker (Main, Coder, Quick, any) | `app.js`, `render.js` | Same | has (inside `teknik code` via OpenCode). gains: `teknik chat` REPL and `teknik ask` one-shot with `--model` |
| A5 | Chat / Hands-on mode switch | `app.js` mode-switch | Same | gains: `teknik chat --hands-on` (Core computer tools in `~/TeknikWork`, approvals prompted in the terminal) |
| A6 | Tool cards, thinking, markdown | `render.js` | Same | has in OpenCode. gains: plain-text renderer in `packages/cli/render.js` for `teknik chat/show` |
| A7 | Approvals in the thread (Refuse / Allow once / Always allow) | `app.js`, `POST /api/conversations/:id/approvals` | Same | gains: inline prompt in `teknik chat`, plus `teknik approvals` inbox (needs new `GET /api/approvals`) |
| A8 | Attachments, images (vision), drag and drop | `app.js`, `/api/files` | Same | gains: `teknik ask -f file.png`, stdin pipes (`cat log | teknik ask "why"`) |
| A9 | Voice input (mic) | `voice.js`, `/api/audio/transcribe` | Same | gains: `teknik listen [file]` (records with sox/arecord/ffmpeg when found, else file only) |
| A10 | Spoken replies | `/api/audio/speech` | Same | gains: `teknik say "text"` and `teknik chat --speak` (plays with afplay/aplay/ffplay/PowerShell when found) |
| A11 | Quick prompts from plugins ("/" in the box) | `prompts.js`, `/api/plugins/prompts` | Same | gains: `/prompt <name>` in `teknik chat`. OpenCode slash commands via the plugin (`command.transform`) |
| A12 | Projects: instructions, files, grouped chats | `projects.js`, `/api/projects` | Same. Code view: "Link this folder to a project" | gains: `teknik projects [list|show|new|edit|add-file|rm]`, `teknik chat --project` |
| A13 | Crew: members, faces, threads, crew room, hand-offs | `crew.js`, `/api/crew*` | Same | gains: `teknik crew [list|ask <member>|room|trigger]`. Faces shown as initials (graphics n/a) |
| A14 | Crew routines and task board with approvals | `crew.js` | Same | gains: `teknik crew routines|tasks|decide` + the `teknik approvals` inbox |
| A15 | Morning brief, watchers | Core crew + connectors | Same | gains: `teknik crew brief` (run now, print) |
| A16 | Image Studio: create, edit, queue, gallery, to-chat | `studio.js`, `/api/images*` | Same | gains: `teknik images [gen|edit|list|get|rm|to-chat]`, saved to a file. Inline preview where the terminal supports kitty/iTerm2/sixel |
| A17 | Settings > General (instructions, default model) | `settings.js` panel_general | Same | gains: `teknik settings [get|set]` |
| A18 | Settings > Providers (BYO keys, test, models) | `settings.js` panel_providers, `/api/providers*` | Same | gains: `teknik providers [list|add|test|models|rm]` |
| A19 | Settings > Permissions (auto-approve rules) | panel_permissions | Same | gains: `teknik settings permissions` |
| A20 | Settings > Computers: models per computer, swap, tune, update, logs, doctor, bench, restart | `engines.js`, `/api/engines*` | Same. Desktop also shows "This computer" when Core runs here | has for the local computer (`teknik-core`). gains: `teknik computers [list|models|assign|update|logs|doctor|bench|restart] <name>` for any computer through Core |
| A21 | Settings > Tools: MCP servers, plugins | `tools-panel.js`, `/api/mcp*`, `/api/plugins*` | Same | gains: `teknik tools [mcp|plugins] [list|add|edit|rm|refresh]` |
| A22 | Settings > Connections: IMAP/SMTP/CalDAV, Google/Microsoft OAuth, watchers, push | `connections.js`, `/api/connectors*`, `/api/push*` | Same | gains: `teknik connectors [list|add-imap|check|edit|rm]`. OAuth start prints the URL to open (browser needed for consent). Web push n/a (browser feature), replaced by `teknik watch` and OS notifications from the terminal |
| A23 | Settings > Memory: view, search, add, edit, forget | `settings.js` panel_memory, `/api/memories*` | Same | has partly (`teknik_remember/recall` in OpenCode, Memory section in `teknik-core ui` for its joined Core). gains: `teknik memory [list|search|add|edit|forget]` |
| A24 | Settings > Schedules | panel_schedules, `/api/schedules*` | Same | gains: `teknik schedules [list|add|edit|run|rm]` |
| A25 | Settings > API keys | panel_keys, `/api/keys*` | Same + "Link a device" approval list (new) | gains: `teknik keys [list|create|revoke]` |
| A26 | Settings > Security: 2FA, passkeys, signed-in devices | `security.js` | Same | gains: `teknik security [status|devices|signout <id>]`. Turning 2FA on needs a QR code: print it as text, else n/a |
| A27 | Settings > Activity: audit log, storage, cleanup | `audit.js`, `/api/audit`, `/api/storage*` | Same | gains: `teknik activity`, `teknik storage [cleanup]` |
| A28 | Settings > Your data (own-AI export/import) | panel_data | Same | gains: `teknik export|import` (own-AI mode store) |
| A29 | Settings > Sync and backup (own AI): Teknik Cloud server, WebDAV, file | `cloud-sync.js`, `cloud-panel.js`, `packages/cloud-client` | Same | gains: `teknik sync [setup|now|status|devices|off]`, `teknik backup [now|list|restore|file]` (cloud-client works in Node) |
| A30 | Settings > Backups (Core) | `cloud-panel.js`, `/api/cloud*` | Same | gains: `teknik backup` against the Core when signed in to one |
| A31 | Settings > Install (installers, code CLI) | panel_install | Same, pointing at the one installer (section 6.6) | n/a (it is the installer itself) |
| A32 | Settings > Account | panel_account | Same | gains: `teknik whoami`, `teknik password` |
| A33 | Own-AI mode (no Core) | `backend-local.js`, `local/*` | Same. Desktop chat-only choice uses it | gains: local mode in `teknik` (section 5.4) |
| A34 | PWA install, service worker, web push | `sw.js`, `manifest.webmanifest` | Web/phone only | n/a (browser features) |
| A35 | "Terminal" badge on CLI conversations | patch pending | Built in WP-D3 | n/a (app UI) |
| A36 | Computer sandbox warning banner | `app.js` | Same | gains: shown in `teknik status` |

### 2.2 Desktop shell (`desktop/`)

| # | Feature | After the merge | Terminal |
|---|---|---|---|
| S1 | Start page: Core address (checks `/health`), or "Your own AI" | First-run with three choices (section 4.6) | gains: `teknik setup` |
| S2 | Change server (menu, Ctrl/Cmd+Shift+S, `teknikNative.changeServer()`) | Same, plus Settings in the app menu | gains: `teknik login --core <url>`, `teknik use <profile>` (several Cores) |
| S3 | Reload, Edit menu | Same | n/a |
| S4 | Auto-update with on/off switch, manual check, feed override | Same switch, one feed (`latest.json`) for the whole app | gains: `teknik update` (updates the CLI files and the pinned OpenCode), `teknik update --check` |
| S5 | Single instance, focus on second launch | Same, and passes `--code <dir>` and `--open <conv>` arguments | gains: `teknik open <conv>` and `teknik code --desktop <dir>` hand off to the desktop app |
| S6 | Android build | Same crate, Code and "run Core here" left out at compile time | n/a |
| S7 | `window.teknikNative` marker | v2: adds `openCode(folder?)`, `openComputer()`, `features` (section 4.3) | n/a |
| S8 | (new) Native OS features: notifications, Quick ask shortcut and window, Open in Teknik from the file manager, approvals badge, jump list and launcher actions | Settings > Desktop (desktop app only; contracts section 37) | n/a (the terminal is already native; `teknik code --desktop` and `teknik open` hand off to the app) |

### 2.3 Teknik Code editor (`editor/`)

| # | Feature | After the merge | Terminal |
|---|---|---|---|
| E1 | Open folder, recent folders, welcome page | Code window(s) in Teknik. Recents shared with the chat sidebar's Code list | has (`teknik code` in the folder). gains: `teknik code --recent` picker |
| E2 | File tree: new file/folder, rename, delete | Code view | has (OpenCode tools, your shell) |
| E3 | Tabs, CodeMirror editor, 14 languages, word wrap, theme, font, tab size, autosave | Code view | n/a for a graphical editor. `teknik code --desktop` opens the Code view, and `$EDITOR` covers editing |
| E4 | Project search (ripgrep libraries, respects .gitignore) | Code view (`search` command) | has (OpenCode grep tools, rg) |
| E5 | Quick open (Ctrl+P), command palette, shortcuts dialog | Code view | has (OpenCode palette) |
| E6 | LSP: completion, hover, diagnostics, definition, rename, format, per-language servers | Code view (`lsp_*` commands) | has (OpenCode's own LSP integration). n/a for interactive hover |
| E7 | Integrated terminal (PTY) | Code view (`pty_*` commands) | has (it is the terminal) |
| E8 | Git: status in tree, diff gutter, stage, stage all, commit, switch branch, file diff | Code view (`git_run`) | has (git, and OpenCode's vcs). gains: `teknik commit` (AI-written message from the staged diff, you confirm) |
| E9 | AI panel: chat about the open file, apply code block | Code view, **conversations saved in Teknik history** (source `editor`, new) | has (OpenCode) |
| E10 | AI project mode: list/read/search tools + `propose_edit`, review per change (accept/reject chunks) | Code view | has (OpenCode edits with its permission prompts). gains: `teknik code --review` sets OpenCode permissions to "ask" for edits |
| E11 | AI with own provider or Teknik Core; Core tools `web_search`, `fetch_url` | Code view. Own-AI mode shares the chat app's provider settings (same bundled origin); Core mode signs in by device link | has (Core). gains: own provider without a Core |
| E12 | Settings dialog (AI, editor, LSP servers, updates) | Code view settings + app updates switch | gains: `teknik settings code` |
| E13 | Update checks every 24 h, switch, feed override | Removed (the app's one updater) | gains: `teknik update` |

### 2.4 Teknik Core for your computer (`core-app/`)

| # | Feature | After the merge | Terminal |
|---|---|---|---|
| K1 | Tray: open Teknik, open dashboard, start/stop/restart AI, status line, updates, quit | Teknik tray, only when "Run Teknik Core on this computer" is on | has (`teknik-core start/stop/restart/status`) |
| K2 | Start at login (`--minimized`) | Settings > This computer > "Start with my computer" (off until chosen) | has (`teknik-core autostart`) |
| K3 | First-run wizard (roles, extras, folder, name, review) | "This computer" setup pages in Teknik | has (`teknik-core models setup`) |
| K4 | Local Core on PGlite, signed in through `/api/auth/desktop` | Same runtime, started from the downloaded Core pack | gains: `teknik core serve` (optional, wave 3) runs the same runtime headless |
| K5 | Attach to a server Core by pairing code | "This computer" > Connections | has (`teknik-core pair`) |
| K6 | Models: catalog, fit, HF search, any HF link, download with resume + sha256, roles, delete, rescan, folders | "This computer" > Models | has (`teknik-core models`, dashboard) |
| K7 | Context per model (ctx, KV cache, flash attention), history policy | "This computer" > Context | has |
| K8 | Memory, Health, Logs | "This computer" | has |
| K9 | GPU detection, live VRAM/temp/load, measured GPU memory per model | "This computer" > Home | has (status, dashboard) |
| K10 | Voice + images extras per OS with reasons | "This computer" > Extras | has (`teknik-core components`) |
| K11 | Local AI endpoint (OpenAI-compatible, optional LAN with key) | "This computer" > Connections | has (headless serves models to its Core). gains: `teknik status` shows the endpoint |
| K12 | Phone access (LAN + password), Away from home (VPN/Tailscale, tunnel, proxy, server, `publicUrl`) | "This computer" > Connections | has (`remote.status`, settings) |
| K13 | Kokoro via fetched + checked npm | Same, inside the Core pack runtime | has |
| K14 | Update checks with switch and feed override | The app's one updater + pack version lock | has (`teknik-core update`) |

### 2.5 Terminal coding agent (OpenCode + plugin)

| # | Feature | After the merge | Terminal |
|---|---|---|---|
| C1 | All of OpenCode (agent, tools, permissions, MCP, subagents, models, TUI) | `teknik code` (OpenCode upstream, pinned) | has, kept unchanged |
| C2 | `teknik` provider: coder/main/quick through Core `/v1` | Same. Own-AI mode writes the user's provider instead | has. gains: own provider |
| C3 | Key from `~/.config/teknik/code.key` so plain `opencode` works | Same file kept. The device link writes it | has, kept |
| C4 | Session mirror into Core (source `cli`), subagents as tool cards | Same | has. gains: persistent retry queue (survives exit), local-mode mirror |
| C5 | Instructions + memories + continued history in context | Same | has |
| C6 | Tools `teknik_web_search/fetch_url/remember/recall/generate_image` | Same, plus `teknik_crew_ask`, `teknik_project_files`, `teknik_schedule` (behind `permission.assert`) | has. gains: more |
| C7 | `--continue <conversation id>` | `teknik code --continue <id>`. `teknik-code --continue` alias | has, kept |
| C8 | Plugin optional (works without it) | Same | has |
| C9 | Overrides `TEKNIK_OPENCODE_VERSION`, `TEKNIK_PLUGIN` | Same | has, kept |
| C10 | Nightly test against latest OpenCode | Same, extended to new hooks | has |
| C11 | (new) Slash commands in OpenCode: `/teknik`, `/memory`, `/remember`, `/chats`, `/crew`, `/image`, `/approvals` | Plugin `command.transform` | gains |
| C12 | (new) OpenCode web search backed by Teknik | Plugin `websearch.transform` (only when the Core has web search) | gains |

### 2.6 Terminal dashboard (`packages/tui`) and headless Core (`teknik-core`)

| # | Feature | After the merge | Terminal |
|---|---|---|---|
| T1 | Dashboard sections Home, Models, Memory, Context, Connections, Logs, Health, Settings | Same screens, reachable from `teknik` home as "This computer" | has |
| T2 | Picker setup (installer) | Same, used by the one installer | has |
| T3 | Lifecycle commands (update, status, doctor, logs, bench, bugreport, autostart, start/stop/restart, backend, components, pair, settings, uninstall) | `teknik-core <cmd>` unchanged. `teknik core <cmd>` passes through | has |
| T4 | `ops` registry for the joined Core | Same | has |
| T5 | `NO_COLOR`, `TERM=dumb`, `TEKNIK_NO_TUI`, `/dev/tty` key reading | Same rules for every `teknik` screen | has |

### 2.7 Core admin CLI (`bin/teknik.js`)

| # | Feature | After the merge | Terminal |
|---|---|---|---|
| M1 | migrate, key create/list/revoke, scopes, engine-token create/list/revoke, password set, 2fa status/disable | Same file (self-host.sh and docs call it). `teknik server <cmd>` runs it when a Core checkout or container is found (`docker compose exec core node bin/teknik.js`) | has. gains: reachable as `teknik server` |

### 2.8 Browser extension (`extension/`)

| # | Feature | After the merge | Terminal |
|---|---|---|---|
| X1 | Side panel chat, page context, screenshots, approvals, Core or own AI | Same extension. Sign-in by device link instead of pasting a key. Shared connect code (section 6.2) | n/a (browser page context). gains: `teknik fetch <url>` and `teknik ask --url <url>` cover "ask about a page" |

---

## 3. Target shape

```
Teknik (one desktop app, Windows/macOS/Linux; same crate builds Android without Code and Core-here)
main window ......... chat: bundled own-AI app, or a Core's own web app (remote origin, no native access)
code-<id> windows ... Code view (bundled, editor commands), one per project folder
computer window ..... "This computer" pages (bundled, Core-pack control), only when Core runs here
tray ................ only when Core runs here

teknik (one terminal command, Node, no dependencies)
teknik                 full-screen home (packages/tui)
teknik code ...        OpenCode + Teknik plugin (teknik-code = alias)
teknik <feature> ...   every app feature, scriptable, --json
teknik core ...        = teknik-core (this computer's models)      [also: teknik-core, teknik-engine]
teknik server ...      = node bin/teknik.js (Core admin)
```

---

## 4. Desktop app architecture

### 4.1 Source layout after the merge

| Path | What | From |
|---|---|---|
| `desktop/src-tauri/` | The one Rust crate (`teknik`, identifier `sh.teknik.app`) | existing |
| `desktop/src-tauri/src/lib.rs` | Builder, windows, menu, navigation interception, plugin setup | existing, grows |
| `desktop/src-tauri/src/code/{mod,fs,search,git,pty,lsp}.rs` | Editor commands, unchanged signatures | `editor/src-tauri/src/lib.rs` split by area (`git mv` then split, to keep history) |
| `desktop/src-tauri/src/{prefs,updates}.rs` | One updater and prefs module | desktop lib.rs (editor/core-app copies removed) |
| `desktop/src-tauri/src/core_here/{mod,pack,runtime,tray,autostart}.rs` | Core pack download + verify, sidecar process, tray, autostart | `core-app/src-tauri/src/lib.rs` |
| `desktop/src-tauri/src/migrate.rs` | Import the editor and Core app hand-off files | new |
| `desktop/src-tauri/capabilities/{default,code,computer}.json` | Per-window permissions | split |
| `desktop/code/` (`src/*.js`, `index.html`, `styles.css`, `assets/`) | Code view web source | `git mv editor/web desktop/code` |
| `desktop/computer/` | "This computer" pages | `git mv core-app/ui desktop/computer` |
| `desktop/connect/` | First-run and server picker | existing, grows the three choices |
| `desktop/shim/teknik-native.js` | v2 marker API | existing |
| `desktop/scripts/{copy-app,build-code,prepare-core-pack,fetch-node,updater-manifest,android-permissions}.mjs` | Build | merged from the three apps |
| `packages/core-runtime/` | Core-here runtime (`main.js`, `control.js`, `proxy.js`, `settings.js`, `engine/*`) | `git mv core-app/runtime packages/core-runtime` (shared with headless, section 6.4) |

`editor/` and `core-app/` keep only what the farewell builds need (section 4.8) for one release, then are deleted.

### 4.2 Build

- `desktop/package.json` takes the editor's dependencies (CodeMirror packages, xterm, dompurify, marked, esbuild) and scripts: `build:code` (esbuild `desktop/code/src/main.js` into `desktop/dist/code/`), `prepare-app` (copy `app/` minus `dev/`, `connect/`, `computer/`, then `build:code`), `prepare-core-pack` (CI only).
- `editor/scripts/sync-providers.mjs` moves to `desktop/scripts/`. The drift test keeps covering the Code view's copy of `packages/providers`. Better still: the Code view imports `../../packages/providers/index.js` directly through esbuild, which removes one copy. Recommended.
- Size: the Code bundle adds about 1.5 to 2 MB. portable-pty and ignore add under 1 MB of native code. Always ship Code on desktop: lazy loading saves little and costs complexity.
- `withGlobalTauri: true` becomes app-wide, because the Code view reads `window.__TAURI__`. Remote Core pages get no capability, so the global object is useless to them: Tauri checks every IPC call against the window's capability and URL. `test/tauri-bridge-guard.test.js` keeps passing.

### 4.3 Routing between chat and Code

The constraint: in Core mode the main window shows the **Core's own origin**, which must keep getting no native access.

- **Code opens in its own window.** Label `code-<8 hex of folder path>`, URL `code/index.html?folder=<path>`, bundled origin. One window per folder (opening the same folder focuses it). Closing it does not affect chat. This matches how editors work and keeps chat streaming untouched.
- **No IPC for remote pages. Navigation interception instead.** The main window is built with `.on_navigation(|url| ...)`. The shim's v2 functions navigate to fixed internal addresses on the bundled origin:
- `teknikNative.openCode(folder?)` -> `<local>/__native/code?folder=...`
- `teknikNative.openComputer(section?)` -> `<local>/__native/computer#models`
- `teknikNative.changeServer()` (unchanged)

Rust matches these addresses, cancels the navigation (returns false) and does the action itself: open or focus a Code window (folder picker when no folder is given), or open the computer window. The Core page cannot read files, cannot get a result back and cannot pass anything except a folder path that the user then sees. Folder paths from a remote page always go through the native folder picker pre-filled with that path. They never open silently.
- **Entry points.**
- Chat sidebar gets a **Code** item when `teknikNative.features.code` is true, listing recent folders (stored by Rust in `<config>/code-recent.json` and exposed to the shim as a read-only list injected into the init script).
- Menu: File > Open folder (Ctrl/Cmd+Shift+O).
- Conversations with source `cli` or `editor` show "Open in Code" when they carry a folder (the plugin and Code view record `meta.folder`).
- Second launch with `--code <dir>` (single-instance args, from `teknik code --desktop`).
- **Code view back to chat.** A "Chat" button focuses the main window. "Continue in chat" on a Code conversation tells Rust to navigate the main window to `<core>/c/<id>` (Core mode) or `index.html#/c/<id>` (own-AI mode).

### 4.4 How the Code view reaches AI

- **Own-AI mode.** The bundled chat app and the Code window share one origin (`tauri://localhost` / `http://tauri.localhost`), so the Code view reads the chat app's own-AI provider settings (`app/js/local/config.js` keys) instead of its own copy. It writes its conversations into the same IndexedDB store through `backend-local.js` (source `editor`), so they show in the chat list. One provider setup covers chat and Code.
- **Core mode.** The Code view needs a key (it is not on the Core origin and has no cookie). It uses the new **device link** (Core contract addition, WP-0):
- `POST /api/device/start {name, scopes}` -> `{device_code, user_code, verify_url, interval, expires_in}` (no auth, rate limited)
- the user approves in the app at Settings > API keys > "Link a device" (or at `verify_url` = `<core>/link?code=XXXX-XXXX`, which Rust can open in the main window for one click)
- `POST /api/device/token {device_code}` -> `{api_key}` once approved
- Keys are normal `tk_` keys with scopes (default `chat, conversations, tools, memories, projects`), named "Teknik Code view (hostname)", revocable in Settings.
- Stored by Rust in `<config>/credentials.json` (mode 600), read by the Code view through commands `code_credentials_get/set/clear`, never in localStorage.
- **History.** Code AI conversations mirror into Core like the CLI: `PUT /api/conversations/external/editor:<id>` + `/import`. `core/api/cli.js` accepts `source: 'editor'` (today it fixes `cli`). The app shows a "Code" badge.
- **Version skew.** The Code view checks `/api/status` `features` and degrades (for example, no Core tools) rather than failing.

### 4.5 Rust merge details

- Commands: all editor commands move unchanged (same names and argument shapes, so `adapter-tauri.js` does not change). Duplicates go: `check_updates`, `get_auto_updates`, `set_auto_updates` point at the one updater and the one `updates.json`. The Code view's Settings > Updates and the menu item both read it.
- Plugins: single-instance, updater, dialog (existing). Added: `tray-icon` feature, `tauri-plugin-autostart` (registered at start, enabled only by the user). `tauri-plugin-shell` is **not** needed: the Core pack's Node is spawned with `std::process::Command` from the data folder, because it is no longer an `externalBin`.
- Cargo: add `serde` (derive), `portable-pty = "0.9.0"`, `ignore = "0.4.35"`, `minisign-verify = "0.2"` (pack signature check), `sha2`, `zip`/`flate2`+`tar` for unpacking. Put desktop-only crates under `[target.'cfg(not(any(target_os = "android", target_os = "ios")))'.dependencies]` and gate their modules with `#[cfg(desktop)]`, so Android builds as today.
- Capabilities:
- `default.json`: window `main`, bundled pages only, `core:default` + `dialog:allow-open` (connect page folder pick not needed; keep minimal).
- `code.json`: windows `code-*`, `core:default`, `dialog:allow-open` and the code commands.
- `computer.json`: window `computer`, `core:default` and `core_here_*` commands (pack status, start/stop/restart, control token, autostart get/set, open Teknik).
- Code and computer windows refuse any navigation off the bundled origin (`on_navigation` returns false for other origins and opens links in the system browser).
- Windows: `main` (chat, created at start unless started `--minimized` by autostart), `code-*` (on demand), `computer` (on demand).
- Closing behaviour: with Core here on, closing all windows keeps the tray (as in the Core app). With it off, the app quits as today.

### 4.6 First run and settings: three equal choices

`desktop/connect/connect.html` becomes the first-run page with three choices, none preselected:
1. **Chat with your own AI** (no Core). Bundled `index.html` in own-AI mode (today's "Your own AI").
2. **Connect to a Teknik Core** (type an address, `/health` check). Today's flow.
3. **Run Teknik Core on this computer**. Explains what downloads (the Core pack, about 55 to 60 MB, then models you pick) and what it does (keeps your chats here, runs models, can start with the computer). Then it downloads the pack, starts it, opens "This computer" setup (models, extras, folder, name, review), and finally opens chat on `http://127.0.0.1:<port>` signed in through `/api/auth/desktop`. It can also be "attach" (this computer runs models for a Core elsewhere): offered inside choice 3 as "Use this computer's GPU for another Teknik Core".

Choice 3 is also available later in the Teknik menu > "This computer..." and in the chat app's Settings > Computers when `teknikNative.features.coreHere` is true (the button calls `teknikNative.openComputer()`). Turning it off stops the runtime, removes autostart, and asks whether to keep the data and models (default keep).

### 4.7 Core pack (bundle size and sidecar)

- Today `core-app` ships Node (about 40 to 90 MB per platform, a macOS universal binary made with lipo) plus `bundle/teknik` (about 30 MB) inside the installer. Folding that into every Teknik install would multiply the download for people who only chat.
- **Call: download on demand.**
- CI builds `TeknikCorePack-<os>-<arch>.tar.gz` (Node 20.20.2 for that target + `bundle/teknik` from `prepare-core-pack.mjs`, same contents as today) and `core-pack.json` `{version, files: {<target>: {url, sha256, size}}}`, signed with the updater minisign key (`core-pack.json.sig`).
- The app reads the manifest next to its update feed (same base URL; `TEKNIK_UPDATE_URL` / `updates.url` override covers forks and mirrors), verifies the signature in Rust (`minisign-verify`), downloads with resume, checks sha256, and unpacks into `<app data>/core-pack/<version>/`.
- llama.cpp, llama-swap, whisper, sd, Kokoro and models are already downloaded on demand by the runtime and stay that way.
- **Version lock.** The pack version must equal the app version. After an app update, the runtime keeps running on the old pack until a new one is downloaded and verified, then restarts it during a quiet moment (or at next start). The last two pack versions are kept for rollback.
- Offline install: a "Teknik with Core" full installer is not built now. If people ask, add one later that carries the pack in `resources/` (the code path is the same: pack found locally, skip the download).

### 4.8 Migration of existing installs

Existing desktop (`sh.teknik.app`) installs update normally through `latest.json`. Nothing special is needed.

**Teknik Code editor (`sh.teknik.code`).** Ship one final editor version (same tag as the first merged Teknik):
- On start it writes a hand-off file `<editor config dir>/handoff.json` (settings, AI config incl. keys, recent folders, LSP servers; mode 600).
- It shows a one-time banner: "Teknik Code is now part of Teknik. Your settings move over when you open Teknik." with buttons Download Teknik (opens the release page from its own feed base, no teknik.sh default) and Not now.
- It stays fully working. `latest-code.json` is published once more for this farewell version and then no longer updated (the file stays in that release, so old clients see "up to date").
- Teknik's `migrate.rs` looks for that folder (resolved from the OS config dir + `sh.teknik.code`) and imports once:
- Own-AI settings go into the chat app's own-AI config only when the chat app has none.
- The Core URL and key go to `credentials.json`.
- Recent folders are merged.

It then writes `imported.json` so it never repeats.

**Teknik Core for your computer (`sh.teknik.core`).** Ship one final Core app version:
- It writes `<data>/handoff.json` (mode, port, data path, autostart state, update prefs).
- It shows "Teknik Core is now part of Teknik" with a "Move to Teknik" button. On confirm it disables its own autostart entry, stops the runtime, quits, and opens the download page.
- Teknik's first run sees the hand-off and offers choice 3 pre-filled as "Keep using the Teknik Core on this computer". The new app **adopts the old data folder where it is** (stores `core.dataDir` in its settings, no copying of the PGlite database or models), downloads the pack, starts it on the same port and data, re-enables autostart only if it was on, and opens chat signed in.
- If the old tray app is still running (its single-instance lock is separate), Teknik detects the runtime on the hand-off port and asks the user to quit it first.

Release order: farewell editor + farewell Core app + merged Teknik in the same tag (v0.8.0). Then `editor/` and `core-app/` are deleted in v0.11.0.

### 4.9 CI, site and docs

- `apps.yml`:
- Linux, Windows and macOS jobs also run `npm run prepare-app` (now building Code).
- New matrix job `core-pack` (linux x64/arm64, windows x64/arm64, macos arm64/x64) builds packs + `core-pack.json` + signature.
- The release job adds them.
- Android is unchanged.
- Paths trigger adds `desktop/code/**`, `packages/core-runtime/**`.
- `editor.yml` and `core-app.yml`: for v0.8.0 only, build the farewell versions. Deleted in v0.11.0. `updater-manifest.mjs` keeps its app-name argument for that release.
- `site/src/releases.js`:
- Remove `EDITOR_PLATFORMS` and `CORE_PLATFORMS` from the page in v0.8.0.
- Keep their file names, `latest-code.json`, `latest-core.json`, `TeknikCode-SHA256SUMS` and `TeknikCore-SHA256SUMS` in `KNOWN_FILES` for two releases so old links still redirect.
- Add `TeknikCorePack-*` and `core-pack.json(.sig)`.
- `site/src/pages.js`:
- /download shows one Teknik section with the line "Includes Code (the editor) and, if you choose, Teknik Core on this computer".
- #teknik-code and #core anchors point there.
- The terminal block shows the one installer (section 6.6).
- `test/site-download.test.js` is updated accordingly.
- `test/no-hosted-defaults.test.js`: `DIRS` gains `desktop/code`, `desktop/computer`, `packages/cli`, `packages/core-runtime`. It drops `editor/web/src`, `editor/src-tauri` and `core-app` when they are deleted.
- `test/tauri-bridge-guard.test.js`: app list becomes `['desktop']` (plus the farewell dirs for one release).
- Docs: `docs/code-editor.md` and `docs/core-app.md` get a "now part of Teknik" header and move under `docs/desktop.md` sections. `desktop/README.md` rewritten. PLAN.md decisions log + section 3.2 updated.

---

## 5. Terminal architecture

### 5.1 One command

New package `packages/cli/` (MIT, Node 20+, no dependencies, CommonJS like `node/engine`):
- `bin/teknik.js`: entry. Note: this is `packages/cli/bin/teknik.js`, not the repo's `bin/teknik.js`.
- `router.js`: subcommand registry; every command gets `--help` and `--json`.
- `config.js`: profiles in `~/.config/teknik/cli.json`, secrets in `~/.config/teknik/credentials.json` (mode 600), reads the old `code.env` / `code.key`.
- `core.js`: Core client, Bearer key, SSE reader.
- `local/`: no-Core mode.
- `render.js`: text rendering of messages and tool cards.
- `commands/*.js`: one file per area, so agents rarely collide.

Install: the installer puts files in `$TEKNIK_HOME/cli/` (default `~/.local/share/teknik/cli`) and a wrapper `~/.local/bin/teknik` that runs them with the system Node, or with `$TEKNIK_HOME/node/bin/node` (the Node the headless installer already fetches, fetched now if missing). Windows: `%LOCALAPPDATA%\Teknik\cli` and a `teknik.cmd` shim.

Commands (each maps to the inventory above):

| Command | Does | Backed by |
|---|---|---|
| `teknik` | Full-screen home: Chats, Code, Crew, Approvals, Projects, Memory, Schedules, Images, Computers, This computer, Settings, Sync and backup | `packages/tui` + the commands below |
| `teknik setup`, `login [--core url]`, `logout`, `use <profile>`, `status`, `whoami` | Pick Core (device link) or own AI. Several profiles | `/api/device/*`, `/api/me`, `/api/status` |
| `teknik code [dir] [--continue id] [--desktop] [--review] [-- opencode args]` | OpenCode + plugin, writing the provider for Core or own AI | OpenCode, `packages/opencode-plugin` |
| `teknik chat [--model] [--project] [--hands-on] [--speak]`, `teknik ask "..." [-f file] [--url u]` | REPL and one-shot, stdin pipes, approvals inline | `/api/conversations*`, SSE |
| `teknik chats ...`, `teknik open <id>` | Browse, search, show, export (md/json), continue in the terminal or desktop | conversations API |
| `teknik approvals [--watch]`, `teknik decide <id> allow|refuse|always` | One inbox for Hands-on and Crew approvals | new `GET /api/approvals` + existing decide routes |
| `teknik memory|projects|schedules|crew|connectors|tools|providers|keys|settings|security|activity|storage ...` | Same as the app's pages and Settings tabs | existing `/api/*` |
| `teknik images ...`, `teknik say`, `teknik listen`, `teknik search`, `teknik fetch` | Images, voice, web tools | `/api/images*`, `/api/audio/*`, `/api/tools/:name/run` |
| `teknik computers ...` | Any computer joined to the Core | `/api/engines*` |
| `teknik sync ...`, `teknik backup ...`, `teknik export|import` | Own-AI sync/backup (Cloud server, WebDAV, file) or Core backups | `packages/cloud-client`, `/api/cloud*` |
| `teknik core <cmd>` | Passes through to `teknik-core` (this computer's models) | `node/teknik-engine.js` |
| `teknik server <cmd>` | Passes through to `node bin/teknik.js` in a Core checkout, or `docker compose exec core ...` when a compose file is found | `bin/teknik.js` |
| `teknik update [--check]`, `teknik completion bash|zsh|fish|pwsh` | Update the CLI files and pinned OpenCode. Shell completion | release feed / Core `/install/files`, user-overridable |
| `teknik watch` | Live feed: new crew-room messages, approvals waiting, schedule runs, finished image jobs. OS notification where available | polling first (5 s), SSE endpoint later |
| `teknik commit` | AI commit message from the staged diff, shown for confirm/edit before `git commit` | provider/Core chat |

Aliases kept: `teknik-code` (wrapper becomes `exec teknik code "$@"`, and `--continue` keeps working), `teknik-core`, `teknik-engine`, `teknik-node`, and plain `opencode` (provider + plugin config stay in `opencode.json`).

### 5.2 Plugin work vs our own code

| Belongs in the OpenCode plugin (`packages/opencode-plugin`) | Belongs in `packages/cli` |
|---|---|
| Things that must happen inside an OpenCode session: mirror, context, `teknik_*` tools, slash commands (`command.transform`), web search provider (`websearch.transform`), approvals for outward Teknik tools (`permission.assert`), persistent mirror queue (`ctx.storage`) | Everything else: account and setup, every app feature page, the home screen, local mode store, installer/updater, passthroughs |
| Optional later: a TUI plugin (`./tui` export) with a sidebar status slot, an approvals panel and a "Teknik chats" page | The parity registry and tests |

Rule: the plugin stays dependency-free JS. Any TUI plugin is a separate built file (section 8, Q11).

### 5.3 How chat-app features reach the terminal

All through the Core HTTP API with a scoped key (the same contract the app uses). No new protocol. New Core endpoints (WP-0, WP-D5):
- `POST /api/device/start`, `POST /api/device/token`, `GET/POST /api/device/pending` (app approval list), `POST /api/device/:id/approve|deny`. Migration `0xx_device_links.sql`.
- `GET /api/approvals`: pending approvals across conversations (Hands-on tool calls waiting) and crew tasks, each with the route to decide it.
- Conversation `meta.folder` and `source: 'editor'` accepted by `/api/conversations/external`.
- Optional later: `GET /api/events` (SSE of user-level events) for `teknik watch` and the desktop.

### 5.4 No-Core (own AI) mode

- `teknik setup` > "Your own AI": provider preset (the same `PRESETS` list as the app, from `packages/providers`), base URL, key (to `credentials.json`), model.
- Store: `packages/local-store/` holds the Node version of what `app/js/backend-local.js` does in the browser: conversations, messages, memories, projects and settings in `~/.local/share/teknik/local/` (one JSON file per conversation + small index files; atomic writes). The pure parts (titles, the request shape, tool definitions `remember`/`recall`, the agent loop over `streamChat`) are extracted from `backend-local.js` into `packages/local-core/` and used by both. The browser keeps IndexedDB; Node uses files. A drift/parity test keeps them aligned.
- `teknik code` in own-AI mode writes an OpenCode provider entry for the user's provider (`@opencode/ai/providers/openai-compatible`, or the Anthropic package) with the key through `{file:~/.config/teknik/provider.key}`. The plugin runs with `mode: 'local'`: it mirrors into the local store, adds instructions and memories from it, and offers only `teknik_remember`/`teknik_recall`. Web search, images, voice, Crew, schedules and connectors say clearly "needs a Teknik Core".
- `teknik sync` uses `packages/cloud-client` in Node exactly as the app's own-AI mode does (Cloud server any address, WebDAV, file). Nothing is preselected.

### 5.5 Feature parity guard

`packages/features/registry.json` (new, WP-0) lists every user-facing feature id from section 2 with the surfaces that have it: `web`, `desktop`, `code`, `cli`, `computer`, `extension`, plus an `n/a` reason. `test/parity-surfaces.test.js` checks:
- Every Settings tab in `app/index.html` and every app page has an id in the registry.
- Every id marked `cli` has a registered `teknik` command (`teknik --features --json`).
- Every editor command in the Code view's `COMMANDS` has an id.
- The existing `test/parity.test.js` (TUI vs Core-here pages) keeps running on the new paths.

This is how "the terminal must not lose features" stays true later.

---

## 6. Other merges reviewed (owner: "the more we can combine the better")

| # | Piece | Recommended call | Why |
|---|---|---|---|
| 6.1 | Android app | **Same app, same crate** (already true). Code view and Core-here compiled out. Device link replaces typing a key where useful | Already one codebase. Phones are chat-first by decision |
| 6.2 | Browser extension | **Stays a separate build** (it cannot be the same binary) but **shares code and sign-in**. It uses the device link instead of pasting a `tk_` key. The connect/setup form logic moves to `packages/connect/` used by `desktop/connect`, the extension's `lib/setup.js` and `teknik setup` wording. The provider layer is already shared. Its own-AI history can join `teknik sync` later via cloud-client | Browser APIs (side panel, page context, screenshots) only exist there |
| 6.3 | `bin/teknik.js` (Core admin) | **Keep the file** (self-host.sh, docs and the container call it). Reachable as `teknik server` | Needs direct DB access, so it runs where the Core runs |
| 6.4 | Headless Core on Linux (`node/teknik-engine.js`) vs the desktop Core runtime | **One runtime package, two front doors.** Move `core-app/runtime` to `packages/core-runtime` (desktop pack uses it). Later (wave 3) let `teknik-core serve` run the same Core-on-PGlite runtime headless for one person without Docker. Converge the duplicated model managers (`core-app/runtime/engine/manager.js` vs `node/engine/*`, both on `packages/hf-models`) into `packages/core-runtime/engine` in a follow-up work package. Keep `teknik-core run` (join mode) unchanged | Removes duplicated model management. Gives Linux users "run Core here" without a desktop |
| 6.5 | `packages/tui` dashboard vs `teknik` home | **One TUI library, one home.** `teknik` home includes "This computer" screens from `node/engine/dashboard*.js` when the headless Core is installed. `teknik-core` with no arguments still opens its dashboard directly | Same screens, no fork |
| 6.6 | Installers (`computer/install.sh`, `computer/code.sh`, `install/self-host.sh`, `/install/{core,engine,node,code}.sh`) | **One installer `install/teknik.sh`** (+ `install/teknik.ps1` for Windows terminal) that asks, nothing preselected: (a) the `teknik` terminal command (and OpenCode for `teknik code`), (b) Teknik Core on this computer without a window (Linux, today's install.sh steps), (c) a Teknik Core server with Docker (runs self-host.sh), (d) the desktop app (prints the download for this OS from the feed). Served by each Core at `/install/teknik.sh` with that Core's address filled in for (a) and (b). The teknik.sh copy has no Core address. Old addresses stay as aliases with preset answers: `code.sh` = (a), `core.sh`/`engine.sh`/`node.sh` = (b) with the same flags, `self-host.sh` stays its own script and is also choice (c) | One entry point. Old commands in docs and blog posts keep working |
| 6.7 | Extension + desktop + web "connect" pages | Merged through `packages/connect` (6.2) | One sign-in flow everywhere |
| 6.8 | iOS | Unchanged (installed web app) | No Apple account |

---

## 7. Work packages

Each runs in its own git worktree and branch. File lists are what the package may touch. Overlap is called out. Every package ends with `npm test` green (one file at a time as today), adds tests, breaks each new check once on purpose, and keeps `test/no-hosted-defaults.test.js` passing.

### Wave 0 (sequential, small, unblocks everything)

**WP-0 Contracts and feature registry**
- Files: `docs/contracts.md` (new sections: device link; `/api/approvals`; `source: editor` + `meta.folder`; `teknikNative` v2; Core pack manifest; CLI config files), `packages/features/registry.json`, `test/parity-surfaces.test.js` (registry shape + app tabs only at first).
- Done: contracts reviewed, registry lists every row of section 2, test passes.

### Wave 1 (parallel)

**WP-D1 Move the editor web UI into desktop**
- Files: `git mv editor/web desktop/code`, `desktop/package.json` (+deps, `build:code`), `desktop/scripts/build-code.mjs` (from `editor/scripts/build.mjs`), `desktop/scripts/copy-app.mjs`, `desktop/code/src/providers.js` (import `packages/providers` directly), `test/editor-e2e.test.js`, `test/editor-git.test.js` (paths), providers drift test path.
- Done: `npm run prepare-app` yields `desktop/dist/code/index.html` and the editor tests pass against the new path with the mock adapter.

**WP-D2 Merge the editor Rust commands into the desktop crate**
- Files: `desktop/src-tauri/src/{lib.rs,code/*.rs,prefs.rs,updates.rs}`, `desktop/src-tauri/Cargo.toml`, `desktop/src-tauri/capabilities/{default,code}.json`, `desktop/src-tauri/tauri.conf.json` (`withGlobalTauri`).
- Contract with D1: window URL `code/index.html?folder=`.
- Tests: a `cargo test` unit for path checks (`check_name`, git arg allowlist, moved as is), `test/tauri-bridge-guard.test.js` update, new `test/desktop-capabilities.test.js` (remote pages have no capability; code commands only in `code-*`).
- Done: `cargo check` for desktop and the android target in CI, and the Code window opens a folder in a local build.

**WP-D5 Device link in Core and the app**
- Files: `core/api/device.js` (new), `core/server.js` (one line), `migrations/0xx_device_links.sql`, `core/auth.js` (create key helper reuse), `app/js/settings.js` panel_keys (approval list), `app/index.html` (link page route), `app/app.js` (route `/link`).
- Tests: `test/device-link-core.test.js` (flow, expiry, rate limit, scopes, deny, single use), `test/device-link-app.test.js` (browser approve).
- Done: a script gets a working scoped key after approval in the app.

**WP-T1 `teknik` skeleton**
- Files: `packages/cli/**` (router, config, core client, render, `commands/{setup,login,status,completion,update}.js`), `test/teknik-cli-core.test.js` (against a test Core), `test/teknik-cli-unit.test.js`.
- Done: `teknik login` (device link), `status`, `--json`, `--help` work. Reads old `code.env`.

**WP-T5 OpenCode plugin gains**
- Files: `packages/opencode-plugin/{index.js,lib.js,README.md}`, `test/cli-plugin.test.js`, `test/cli-subagent.test.js`, `.github/workflows/opencode-nightly.yml`.
- Adds: slash commands, web search provider, `permission.assert` for outward tools, new tools, persistent queue via `ctx.storage`, `mode: 'local'` hook points (store adapter injected).
- Done: verified with real OpenCode 2.6.4 headless run in nightly (commands listed, web search routed, queue resends after restart).

**WP-D6a Core pack build and verify**
- Files: `git mv core-app/runtime packages/core-runtime` (update requires), `desktop/scripts/{prepare-core-pack,fetch-node}.mjs` (from core-app/scripts), `desktop/src-tauri/src/core_here/pack.rs`, `.github/workflows/apps.yml` (core-pack job).
- Overlap: `apps.yml` with WP-D8. D6a owns the new job, D8 edits the rest.
- Tests: `test/core-app-*.test.js` path updates, `test/core-pack-manifest.test.js` (manifest shape, sha256, signature check with a test key).
- Done: CI artifact per target. The app verifies and unpacks a test pack.

### Wave 2 (parallel, after the wave-1 package each one depends on)

**WP-D3 Chat-side entry points** (after D2)
- Files: `desktop/shim/teknik-native.js` (v2), `desktop/src-tauri/src/lib.rs` navigation interception block only, `app/app.js` + `app/index.html` (sidebar Code item when `teknikNative.features.code`, "Open in Code", Terminal/Code badges), `app/styles.css`.
- Tests: `test/desktop-connect.test.js`, new `test/app-native-entry.test.js` (shim present vs absent).
- Done: from a Core-origin chat the Code item opens a folder picker and a Code window. Nothing is exposed to the page.

**WP-D4 Code view AI joins Teknik** (after D1, D5)
- Files: `desktop/code/src/{ai.js,settings.js,project-ai.js}`, `core/api/cli.js` (`source: editor`, `meta.folder`), `desktop/src-tauri/src/code/credentials.rs`.
- Tests: `test/cli-core.test.js` extension, `test/code-ai-history.test.js`.
- Done:
- Own-AI mode uses the chat app's provider settings and history store.
- Core mode signs in by device link and conversations appear in the chat list with the Code badge.

**WP-D6b Core here: runtime, tray, autostart** (after D6a)
- Files: `desktop/src-tauri/src/core_here/{runtime,tray,autostart,mod}.rs`, `desktop/src-tauri/capabilities/computer.json`, `Cargo.toml` (tray-icon, autostart).
- Tests: `test/core-app-runtime.test.js` and `test/core-app-status.test.js` moved to the new paths.
- Done: turning on starts the runtime, the tray appears, autostart is off until ticked, and turning off asks about data.

**WP-D6c Three-choice first run and "This computer" pages** (after D6a)
- Files: `desktop/connect/*`, `git mv core-app/ui desktop/computer` (+ path fixes), `packages/connect/` (shared form logic, also used by WP-X1).
- Tests: `test/core-app-ui.test.js`, `test/core-app-models-ui.test.js`, `test/desktop-connect.test.js`, `test/parity.test.js` (paths).
- Done: all three choices work. Nothing is preselected. Models, extras, HF links, remote access and GPU stats all work as before.

**WP-T2a Chats, ask, chat, approvals** (after T1; Core part of `/api/approvals` here)
- Files: `packages/cli/commands/{chats,ask,chat,approvals,open}.js`, `core/api/approvals.js` (new), `core/server.js` (one line; coordinate with D5 by appending lines only).
- Tests: `test/teknik-cli-chat.test.js` (mock model from `test/cli-mock-model.js`), `test/approvals-core.test.js`.

**WP-T2b Memory, projects, schedules, crew, connectors, tools**
- Files: `packages/cli/commands/{memory,projects,schedules,crew,connectors,tools}.js`.
- Tests: `test/teknik-cli-features.test.js`.

**WP-T2c Images, voice, search, providers, keys, settings, security, activity, backups, computers**
- Files: `packages/cli/commands/{images,voice,web,providers,keys,settings,security,activity,backup,computers}.js`, `packages/cli/image-preview.js`.
- Tests: `test/teknik-cli-admin.test.js`.

**WP-T4 Local (no-Core) mode** (after T1; plugin hook from T5)
- Files: `packages/local-core/` (extracted from `app/js/backend-local.js`), `app/js/backend-local.js` (imports it; copy synced by `bin/sync-providers.sh` like the providers), `packages/local-store/`, `packages/cli/local/*`, `packages/cli/commands/{sync,export}.js`.
- Tests: `test/app-local-e2e.test.js` (unchanged behaviour), `test/teknik-cli-local.test.js`, a drift test.
- Done: `teknik chat`, `teknik code` and `teknik sync` work with only a provider key and no Core.

**WP-T6 `teknik code` launcher** (after T1, T5)
- Files: `packages/cli/commands/code.js` (OpenCode install/update pinned 2.6.4, provider + plugin config merge moved from code.sh's Node snippet, `--continue` with `--standalone`, `--desktop`, `--review`), `computer/code.sh` (thin: installs `teknik` then runs `teknik code --setup`; old flags kept), `teknik-code` wrapper.
- Tests: `test/cli-core.test.js`, `test/teknik-cli-code.test.js` (config merge incl. JSONC and backup), nightly uses `teknik code`.
- Done: every C1 to C10 behaviour still works. `teknik-code --continue <id>` unchanged.

**WP-T7 Passthroughs**
- Files: `packages/cli/commands/{core,server}.js`.
- Tests: `test/teknik-cli-passthrough.test.js`.

**WP-I1 One installer**
- Files: `install/teknik.sh`, `install/teknik.ps1`, `core/api/system.js` (serve `/install/teknik.sh`, keep aliases, add `cli` files to `INSTALL_FILES`), `computer/install.sh` (callable as step b without its own prompts when flags given).
- Tests: `test/installer-teknik.test.js` (flag parsing, aliases map to the right steps, no hosted defaults), `.github/workflows/pc-installer.yml` (also runs `install/teknik.sh --cli --core-here` on clean Ubuntu).
- Done: one command installs any chosen mix. Old addresses still work.

### Wave 3

**WP-T3 `teknik` home TUI and parity** (after T2a/b/c)
- Files: `packages/cli/home.js`, `packages/tui/index.js` (only additions), `test/teknik-home-pty.test.js` (uses `test/tui-pty-helpers.js`), `test/parity-surfaces.test.js` (full checks).
- Done: every `cli` id in the registry is reachable from the home screen and as a command.

**WP-D7 Farewell builds and import** (after D2, D6c)
- Files: `editor/web/src/main.js` + `editor/src-tauri/src/lib.rs` (hand-off writer + banner), `core-app/ui/ui.js` + `core-app/src-tauri/src/lib.rs` (hand-off + "Move to Teknik"), `desktop/src-tauri/src/migrate.rs`.
- Tests: `test/migrate-handoff.test.js` (hand-off JSON shapes, import once, data dir adoption without copying).
- Done: a machine with both old apps ends with one Teknik, same chats, models and settings, autostart as before.

**WP-D8 CI, site and docs** (after D1, D2, D6a)
- Files: `.github/workflows/{apps,editor,core-app}.yml`, `desktop/scripts/updater-manifest.mjs`, `site/src/{releases,pages}.js`, `test/site-download.test.js`, `test/no-hosted-defaults.test.js` (DIRS), `desktop/README.md`, `docs/{desktop,code-cli,code-editor,core-app}.md`, `docs/PLAN.md`.
- Done: a tag builds Teknik (4 OS), packs, and farewell editor/Core builds. /download shows one app.

**WP-X1 Extension shares connect and device link** (after D5, D6c)
- Files: `extension/lib/{setup,api}.js`, `extension/options.js`, `packages/connect/`.
- Tests: `test/extension-e2e.test.js`, `test/extension-firefox.test.js`.

**WP-X2 One runtime for headless and desktop Core** (after D6a)
- Files: `packages/core-runtime/engine/*`, `node/engine/{local,lifecycle}.js`, `node/engine/cli.js` (`serve`).
- Tests: `test/engine-standalone.test.js`, `test/core-app-engine.test.js`, `test/engine-lifecycle-*.test.js`.
- Done: one model manager. `teknik-core serve` runs Core on PGlite.

**WP-T8 OpenCode TUI plugin (spike, optional)** (after T5)
- Files: `packages/opencode-plugin/tui/` (source + built `tui.js` committed, esbuild with `@opentui/*` and `@opencode/plugin` external), `package.json` `exports['./tui']`.
- Done: Teknik status in the sidebar slot and an approvals panel, on 2.6.4 and the nightly latest.

**Cleanup release (v0.11.0)**: delete `editor/`, `core-app/`, `editor.yml`, `core-app.yml`. Drop the old names from site KNOWN_FILES after two releases.

### Dependency order

```
WP-0
 -> D1, D2, D5, T1, T5, D6a            (wave 1, parallel)
 -> D3(D2) D4(D1,D5) D6b(D6a) D6c(D6a) T2a/b/c(T1) T4(T1,T5) T6(T1,T5) T7(T1) I1(T1)   (wave 2)
 -> T3(T2*) D7(D2,D6c) D8(D1,D2,D6a) X1(D5,D6c) X2(D6a) T8(T5)   (wave 3)
 -> v0.8.0 tag (merged app + farewell builds) -> v0.11.0 cleanup
```

Shared files and who owns them: `core/server.js` (D5, T2a: append one line each), `apps.yml` (D6a adds the pack job, D8 the rest), `desktop/src-tauri/src/lib.rs` (D2 owns. D3 and D6b add separate modules and a one-line hook each, rebased in order D2 -> D3 -> D6b), `docs/contracts.md` (WP-0 writes, later packages only fix their own section).

---

## 8. Risks and open questions, each with a call

| # | Question or risk | Call |
|---|---|---|
| Q1 | Code view inside the chat window or in its own window? | **Own window per folder.** The chat window may be a remote Core origin that must not get native access. Separate windows also match editor habits |
| Q2 | Give the chosen Core origin a narrow IPC capability, or intercept navigation? | **Intercept navigation** (`on_navigation`). No native call surface for any remote page. Folder paths from a page always go through the picker |
| Q3 | Ship the Core runtime inside the installer or download it? | **Download on demand**, signed manifest with the updater key, sha256 per file, version-locked to the app, last two kept. Full offline installer only if asked |
| Q4 | Move or adopt the old Core data folder? | **Adopt in place** (no copy of PGlite or models). Store the path in settings |
| Q5 | Replace old editor/Core installs silently through their updaters? | **No.** Farewell versions with a clear banner and an explicit "Move to Teknik". Their feeds stop after that version |
| Q6 | Identifier of the merged app | **`sh.teknik.app`** (the existing Teknik). Existing desktop users update normally |
| Q7 | Version skew between a Core's web app and the bundled Code view | Code view feature-checks `/api/status` and degrades. Device link and `source: editor` ship in the same Core release as the app |
| Q8 | `withGlobalTauri` turned on for the whole app | Accept. Capabilities still deny remote pages. Add `test/desktop-capabilities.test.js` |
| Q9 | Name clash: `bin/teknik.js` (admin) vs the `teknik` command | Keep the admin file. The command lives in `packages/cli`. `teknik server` delegates. Docs say `teknik server key create` from now on, and the old form keeps working |
| Q10 | CLI runtime: Node vs a single compiled binary | **Node**, reusing the Node the installers already fetch. It shares packages (`providers`, `tui`, `cloud-client`, `hf-models`) with no second implementation |
| Q11 | OpenCode TUI plugin needs JSX + `@opentui/solid` | Not required for parity (the `teknik` home covers app features). Spike in WP-T8 with a committed built file and a drift test. Drop it if 2.6.x churn breaks it twice |
| Q12 | Fork OpenCode to get one binary? | **No** (earlier decision stands). Plugin + launcher |
| Q13 | Voice in the terminal depends on recorders/players being installed | Optional: detect sox/arecord/ffmpeg/afplay/PowerShell, else work on files only and say what is missing |
| Q14 | Web push and passkeys in the terminal | n/a. Device link covers sign-in. `teknik watch` + OS notifications replace push |
| Q15 | OAuth connector setup from the terminal | Print the consent URL, poll for completion. Never embed a browser |
| Q16 | Own-AI store format in Node | JSON files per conversation with atomic writes (no native SQLite dependency). Migrate to `node:sqlite` later only if size demands |
| Q17 | Windows terminal support | Yes: `install/teknik.ps1` + `teknik.cmd`. OpenCode supports Windows. Headless Core-here stays Linux-only as today |
| Q18 | Android after the merge | Same crate. Code and Core-here compiled out with `cfg(desktop)` and target-specific crates. CI keeps the Android job green |
| Q19 | Losing the "Teknik Code" product name | Retire it as a separate product. Code is a view of Teknik and `teknik code` is the command. Record in the PLAN decisions log. Old names stay as aliases (`teknik-code`) |
| Q20 | Intel Mac has no llama.cpp build (PLAN G16), so "Run Teknik Core on this computer" can't run models there | The choice stays available but says models need another computer or a provider (attach or provider-only Core), with the reason shown |

---

## 9. Done when

- One Teknik installer per desktop OS. It opens to chat. Code opens any folder in the full editor with LSP, terminal, git, search and AI review. Code conversations appear in chat history.
- "Run Teknik Core on this computer" is a choice in first run and settings, never on by default. It does everything the old tray app did. Old Teknik Code and Teknik Core installs move over with their settings, data and autostart preference.
- `teknik` covers every `cli` id in the feature registry. `teknik code` keeps every Teknik Code CLI behaviour (C1 to C10) and works without a Core. `teknik-code`, `teknik-core` and plain `opencode` still work.
- One installer asks what to set up. The old installer addresses still work.
- `npm test` green, including `parity-surfaces`, `no-hosted-defaults` and the nightly OpenCode run.

