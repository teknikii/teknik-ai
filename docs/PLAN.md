# Teknik AI: master plan

The single place that records what Teknik is, every decision made so far, what exists today, and what comes next.
If you are picking this project up (a person or an AI session), read this file first, then `docs/contracts.md`.

Last updated: 2026-12-20.

---

## 1. Vision

**Teknik is one open-source, non-fragmented AI ecosystem that anyone can use with their own AI.**

Today the open-source answer to "Claude/ChatGPT, but mine" is 30+ separate GitHub projects (a chat UI here, a coding
agent there, a browser extension somewhere else), each solving a slice and none fitting together. Teknik is the
opposite: one repo, one API, one install, one set of apps that share history, memory and tools.

- **Bring your own AI.** Any OpenAI-compatible endpoint (OpenAI, OpenRouter, Groq, Together, DeepSeek, Mistral,
  Ollama, llama.cpp, LM Studio, vLLM) or Anthropic. Local or cloud. Teknik never sells or routes AI by default.
- **Self-host everything.** One command brings up the whole stack on your own server or PC.
- **Every surface.** Web, phone (all OS), desktop (all OS), browser extension, terminal, editor.
- **MIT licensed.** Fork it, ship it, sell it.

### Principles (apply to every change)

1. **One repo, one contract.** New pieces live in `teknikii/teknik-ai` and speak `docs/contracts.md`. No side repos
   that drift.
2. **Share code, never duplicate it.** One provider layer, one UI kit, one tool runtime, used by every app.
3. **BYO AI is the default path.** The owner's GPU and `ai.teknik.sh` are just one user of the platform.
4. **Self-hosting stays one command.** If a feature makes self-hosting harder, it is not done.
5. **Extend, don't fork.** Plugins, MCP servers and providers are the extension points, not new apps.
6. **Safe by default.** Anything that acts on a computer needs approval unless the owner turns it off; sandboxed.
7. **Copy style:** no emojis and no em dashes in UI copy or docs. Teknik look: dark `#0b0e0f`, teal `#4fc3ad`.
8. **Logo:** only the original Teknik logomark from `brand/teknik-logo.svg`, one color via CSS mask (`.logo-mark`, `--logo` to recolor). Original two-tone colors for reference: green `#06cea8`, navy `#2b3659`.

---

## 2. Decisions log (owner)

| Date | Decision |
|---|---|
| 2026-12-18 | Build a personal "Claude-like" fleet on a local AI. Brand it **Teknik** (personal brand), not Luna. |
| 2026-12-18 | Architecture: one Core + thin apps (App, Code, Chrome), engines hidden inside. Cloud server hosts Core, home PC does inference. |
| 2026-12-18 | Wants uncensored models available (abliterated Qwen3, Hermes) and full-computer agents, sandboxed. |
| 2026-12-18 | Platforms: phone (all OS), desktop (all OS), web on desktop and phone. |
| 2026-12-18 | Clone the reference projects to blend the best ideas (see section 9). |
| 2026-12-18 | **teknik.sh becomes the public open-source tools site.** All old pages removed ("ignore everything in the past"). |
| 2026-12-18 | **Exception: Teknik Cloud stays** in the brand as "coming soon"; its backend paths and data are kept. |
| 2026-12-18 | **License: MIT** for all Teknik code. |
| 2026-12-18 | **Public tools use the visitor's own AI**, never the owner's. First wave: web chat, self-host Core, Chrome extension, Teknik Code. |
| 2026-12-18 | Editor is called **Teknik Code** (same name as the terminal agent). Built **from scratch, MIT**. Zed is reference only (GPL, never copy or translate its code); `gpui` (Apache-2.0) may be used as a dependency. |
| 2026-12-18 | teknik.sh gets a **GitHub-style code browser** on the site itself, not just GitHub links. |
| 2026-12-18 | Repo `teknikii/teknik-ai` made **public**. |
| 2026-12-18 | **Direction: BYO AI for everyone, self-hostable, one non-fragmented ecosystem.** |
| 2026-12-18 | **Teknik Code approved:** desktop editor on **Tauri 2 + CodeMirror 6** (docs/code-editor.md), terminal agent = **OpenCode + our MIT plugin** (docs/code-cli.md), not a fork. |
| 2026-12-18 | **Go on Phase 4** (MCP, plugins, Projects), **download page** with real builds, **two-factor login** for Core. Android ships as a signed arm64 release APK. |
| 2026-12-19 | **Naming, round 2 (owner): "Teknik Core" is everything you install on a computer.** The desktop app and the headless install (was "Teknik Engine") are both Teknik Core. A Teknik Core either is your brain or joins another Teknik Core (e.g. the PC lends its GPU to ai.teknik.sh). "Engine" is removed from user-facing names: connected machines are **Computers** (Settings > Computers), status pill "<name> online". CLI `teknik-core` (alias `teknik-engine`), installer `/install/core.sh` (aliases engine.sh, node.sh), service `teknik-core.service` (migrated from teknik-engine.service). Internal protocol/API ids (node, /api/engines, tn_ tokens) unchanged. |
| 2026-12-19 | **Naming cleanup** (owner approved): **Teknik** = the app you open (web, phone, desktop; no more "Teknik Chat"/"Teknik App"); **Teknik Core** = the brain wherever it runs (Core for your computer = tray app, Core for servers = Docker/script); **Teknik Engine** = what runs models (was node / teknik-node / Home PC; the tray app can run Core + Engine or Engine only); model roles **Main / Coder / Quick** (ids `main`, `coder`, `quick`; old `teknik`, `teknik-code`, `teknik-fast` stay as aliases); **Hands-on mode** (was Cowork); **Teknik Code** (editor) + **Teknik Code CLI** (terminal). Old names keep working everywhere as aliases. |
| 2026-12-18 | **teknik.sh is the home; GitHub is backend only.** /code split into per-project sections (site/projects.json), shared code shown once and linked; downloads via teknik.sh/dl/*. |
| 2026-12-18 | **The computer-side app is "Teknik Core"** (owner): an Ollama-like tray app that IS Core (brain: history, Crew, tools) plus the model engine (start/stop/restart, model catalog, GPU monitor, pairing). Server/Docker Core remains for always-on hosting; a desktop Core can also attach to a server Core as its GPU. |
| 2026-12-18 | **Teknik Crew** (owner's name idea): the "Grokbot" is NOT a chat-platform bot; it lives in the Teknik app/desktop as a crew of persistent named AI agents (Luna Crew concepts: names, faces, memory, routines, hand-offs, approvals; but in Teknik style: original geometric faces from the logomark language, teal on dark, no Luna look). **Duet** = what the crew does proactively: daily briefs, watching email + calendar (Gmail + Google Calendar, any IMAP + CalDAV, Microsoft 365), drafting (never sending without OK), push notifications. |
| 2026-12-18 | **Logo = the original Teknik logomark** (two interlocking hooks, from the old site's `teknik.svg`), used as a single-color SVG tinted with CSS (`brand/teknik-logo.svg`, `fill="currentColor"`). No white-circle version. App icons: teal mark on the dark Teknik background. Never invent a new mark. |
| 2026-12-20 | **Teknik Core desktop M2 (Claude, owner said "make executive decisions"):** (1) Away from home without a server = **Tailscale detection, no relay** on Teknik's server; the app shows the tailnet address and the one `tailscale serve --bg <port>` command, never changes Tailscale itself; pairing with a server Core stays the other option. (2) **Kokoro stays on `teknik-tts.js` + kokoro-js** (ONNX Runtime for Node has Windows/macOS/Linux x64+ARM builds) in the app's bundled Node; npm 10.9.2 is fetched on first use and checked against a pinned sha512 (the bundle ships no npm). (3) Image server uses the **Vulkan build for NVIDIA too** (CUDA build needs a 560 MB runtime). (4) No whisper.cpp macOS build exists: macOS uses a Homebrew `whisper-server` if present, else voice is spoken replies only, with the reason shown. (5) Measured GPU memory per model corrects later estimates by at most half the estimate. (6) Code signing out (owner declined paid certificates). |
| 2026-12-20 | **Teknik Cloud = a free sync + backup service** (owner; was a "coming soon" teaser). BYO AI stays the default; Cloud never touches AI. No paid tiers. |
| 2026-12-20 | **One app (owner: "the more we can combine the better"):** the Teknik desktop app absorbs the Teknik Code editor and the Teknik Core desktop app; running Core here is one of three equal first-run choices. One `teknik` terminal command gets every app feature plus the editor's; `teknik-code` keeps working. Plan: docs/plans/one-app.md. |
| 2026-12-20 | Cloud design (executive decisions while the owner was away): **end-to-end encrypted** (sync passphrase separate from the login password, PBKDF2-SHA256 600k + AES-256-GCM per item, server holds only ciphertext, lost passphrase = unrecoverable); a separate small service in this repo (`cloud/`, own db `teknik_cloud`, `127.0.0.1:3430`, `cloud.teknik.sh`); username + password accounts with **no email**; sign-up guarded by a **proof of work** + per-address rate limits; bearer tokens per device with revoke. TOTP for Cloud accounts skipped for now (nothing to protect without the passphrase). |
| 2026-12-20 | Cloud limits sized for the ~12 GB free disk: **100 MB per account** (sync + backups), 50 MB per upload, **4 GB global cap** (then sign-ups close, uploads get 507, reads keep working), newest **7** backups kept; idle accounts deleted after **12 months** (warn mark at 11, by hand with `node cloud/cli.js idle`, no cron). |
| 2026-12-20 | Cloud sync unit = whole items (a conversation with its messages, a project, a memory, settings), **last writer wins** by the client timestamp inside the encrypted payload, tombstones for deletes. Provider API keys sync / back up **only when ticked** (off by default); Core backups leave out uploaded files unless ticked. Core keeps the derived key (not the passphrase) encrypted with `TEKNIK_SECRET_KEY` so daily backups run unattended. The old Teknik Cloud backend on `:3000` is left untouched. |
| 2026-12-20 | **Neutral about our own hosted services** (owner: "If they want to use something else, they can ... Everything is up to the end user."). Nothing in the code people run defaults to ai/chat/cloud.teknik.sh; a guard test (`test/no-hosted-defaults.test.js`) fails if one comes back. The only allowlisted place is `app/js/cloud-servers.js`, the list of public Teknik Cloud servers the picker names as one choice (forks can edit or empty it). Executive decisions while the owner was away, below. |
| 2026-12-20 | **Core's address comes from the request** when `TEKNIK_PUBLIC_URL` is unset (Host header; `X-Forwarded-Proto/Host` only from loopback or `TEKNIK_TRUSTED_PROXIES`), outside a request the last address seen, else `http://<host>:<port>`. Core logs a warning at start without it. Push VAPID subject: `TEKNIK_VAPID_SUBJECT`, else an https public address, else `mailto:teknik-core@localhost`. |
| 2026-12-20 | **Teknik Core on a computer has no default Core.** Not joined = standalone: models run locally, nothing dials out, it polls its config and connects once paired. `pair` needs `--core`. Files and self-updates come from `TEKNIK_UPDATE_SOURCE`, the `update-source` setting, or the joined Core; with none it says so instead of guessing. |
| 2026-12-20 | **Away from home lists every option as equal**: a VPN (Tailscale is one, detected if present), a tunnel, your own reverse proxy, a Teknik Core on a server. The owner can type their own outside address (`publicUrl`); when set it wins over the Tailscale address. |
| 2026-12-20 | **Update checks: on by default, with an off switch** in all three Tauri apps, read before any network call, plus a manual check. Editor checks every 24 h. `TEKNIK_UPDATE_URL` (or `updates.url`) replaces the feed for forks and mirrors. Desktop shell's switch lives in the native Teknik menu (it has no settings page of its own). The desktop connect page and the editor's Core address start empty. |
| 2026-12-20 | **Sync and backup = three equal choices, none preselected**: a Teknik Cloud server (any address), a WebDAV folder (backups only, no live sync: WebDAV has no change feed and a sync merge would need locking), or a file. WebDAV folder layout: `teknik-key.json` (salt + key check, never the key) + `teknik-<kind>-<stamp>-<reason>-<6 hex>.tkc`, newest 7 kept (`TEKNIK_WEBDAV_BACKUPS_KEEP`). Files: plain JSON, or encrypted `.tkbackup` = `TKP1` + salt + iterations + the Cloud blob format (encrypted is ticked by default; plain says it is readable). Core import takes the raw file with the passphrase in a header. WebDAV reuses `cloud_links` (migration 016 adds `kind`); its password is stored encrypted like the Cloud token. Core may reach a LAN WebDAV (owner-typed, admin only); documented in docs/security.md. |
| 2026-12-20 | **Teknik Cloud's own `GET /`** is a short built-in page about that server (CSP `default-src 'none'`), or a redirect to `CLOUD_HOME_URL`; `CLOUD_PUBLIC_URL` is derived from the request when unset. |
| 2026-12-20 | **`home-pc/` renamed `computer/`** (and the site project slug); examples use `my-computer` or the hostname. Served `/install/*` addresses are unchanged. The owner's live engine token named `home-pc` is data and was left alone. |
| 2026-12-21 | **Permission modes**: one picker (Ask, Accept edits, Auto, Plan, Bypass) in Chat, the Code view AI dock and the terminal, Shift+Tab cycles; Auto is the default for new chats and projects (existing ones stay on Ask); the mode is kept per project and per chat; Bypass still asks before passwords, card numbers and payments. Plan: docs/plans/permission-modes.md. |

---

## 3. What exists today

### 3.1 Live services

| URL | What | Runs as |
|---|---|---|
| https://teknik.sh | Public site: home, tools, docs, download, cloud teaser, code browser | `teknik-site.service`, `127.0.0.1:3410`, code in `site/` |
| https://teknik.sh/code | GitHub-style browser of our repos (tree, blob, raw, commits, diffs, ZIP) | same, reads bare mirrors in `site/data/repos/` |
| https://chat.teknik.sh | Teknik on the web (public), browser-only "your own AI" mode | nginx static from `app/`, no backend |
| https://ai.teknik.sh | Owner's private Teknik Core + web app (login) | `teknik-ai.service`, `127.0.0.1:3420`, code in `core/` + `app/` |
| https://cloud.teknik.sh | Teknik Cloud: free E2E sync + backup API | `teknik-cloud.service`, `127.0.0.1:3430`, code in `cloud/`, db `teknik_cloud`, data + settings in `/srv/apps/teknik-cloud/` (outside the checkout) |
| (internal) | SearXNG for the web_search tool | Docker `teknik-searxng`, `127.0.0.1:8888` |

Everything is on the cloud server (aarch64, 4 cores, 23 GB RAM, no GPU). The owner's home PC (RX 6900 XT 16 GB,
Ryzen 5800X3D, 64 GB RAM, Linux) has **not been connected yet**.

### 3.2 Components in the repo

| Path | Component | State |
|---|---|---|
| `core/` | Teknik Core: auth (keys, sessions), model router, node hub, conversations, tool loop with approvals, files, memory, settings, schedules, voice, static app | Live, tested |
| `app/` | Teknik (the app): web/PWA, Core mode + local "own AI" mode | Live (ai.teknik.sh, chat.teknik.sh) |
| `extension/` | Teknik for Chrome and Firefox: side panel, page context, screenshots, several tabs, quick ask shortcut, approvals, Core or own-AI mode, and the browser endpoint (phase 18 B2) | Built, zip at `/install/teknik-chrome.zip` |
| `node/` | Teknik Core (headless) (`teknik-engine.js`; `teknik-node.js` alias): runs on a computer with a GPU, dials out to Core, proxies models, runs computer tools in bubblewrap | Tested here, not yet on the real PC |
| `home-pc/` | `install.sh` (llama.cpp Vulkan, llama-swap, models, voice, images, services), `code.sh` (Teknik Code CLI = OpenCode configured for Teknik), `teknik-tts.js` | Never run on x86_64 yet |
| `desktop/` | Teknik, the one app for Windows, macOS, Linux, Android: chat, the Code view (`desktop/code`), Run Teknik Core on this computer (`desktop/computer`, Core pack) + `.github/workflows/apps.yml`. See docs/desktop.md | One app since 2026-12-20 (one-app plan), CI-built for every OS; tray, autostart and pack download not yet tried on a real desktop |
| `site/` | teknik.sh site + code browser + nginx block + sync cron | Live |
| `migrations/` | Postgres schema 001-003 | Applied |
| `core-app/` | Teknik Core desktop tray app (Tauri 2 + Node 20 sidecar): runs Core on PGlite + the model engine (llama.cpp/llama-swap, catalog, GPU detection, verified downloads), local AI endpoint, pairing with a server Core by code. See docs/core-app.md | M1 built 2026-12-19; runtime tested on real llama.cpp (aarch64 CPU); Rust shell not compiled yet (core-app.yml) |
| `cloud/`, `packages/cloud-client/` | Teknik Cloud: E2E encrypted sync + backup service (Node + Postgres, :3430) and the shared client (encryption, proof of work, sync engine). App: Settings > Teknik Cloud (own-AI mode); Core: Settings > Backups. Contract section 24 | Built + tested 2026-12-20, **not deployed** (Phase 9 deploy steps) |
| `packages/providers/` | The one provider layer (OpenAI-compatible + Anthropic) used by app, extension and core | Live |
| `Dockerfile`, `docker-compose.yml`, `install/self-host.sh` | One-command self-host | Live at teknik.sh/install/self-host.sh |
| `ops/teknik-db-backup.sh` | Backups (db, files, .env, secrets) | Live |
| `docs/contracts.md` | The API and node protocol contract | Source of truth |
| `test/` | 8 test files, 60 tests, run with `npm test` (one file at a time) | All pass |

### 3.3 Models (Teknik Core (headless), via llama-swap)

| Role (old alias) | llama-swap name | Model | Notes |
|---|---|---|---|
| `main` (`teknik`) | `main` | Qwen3-VL-30B-A3B-Instruct Q4_K_M + mmproj F16 | vision, `--n-cpu-moe 18`, 32k ctx, q8 KV |
| `coder` (`teknik-code`) | `coder` | Qwen3-Coder-30B-A3B-Instruct Q4_K_M | `--n-cpu-moe 20`, 64k ctx |
| `quick` (`teknik-fast`) | `fast` | gpt-oss-20b MXFP4 | fully on GPU |
| (service) | `whisper` | whisper.cpp large-v3-turbo q5_0, CPU | speech to text |
| (service) | `tts` | Kokoro-82M via `teknik-tts.js`, CPU | text to speech |
| (service) | `image` | stable-diffusion.cpp, Z-Image Turbo Q4_K, Vulkan | image generation |

GPU models swap one at a time; whisper and tts stay loaded on the CPU.

### 3.4 Infrastructure facts

- **Database:** Postgres 16 db `teknik_ai` (role `teknik_ai`); tests use `teknik_ai_test` (wiped every run).
- **Secrets:** `.env` (DB URL, port) and `secrets/keys.env` (computer token `NODE_TOKEN_HOME_PC`, API key, web password), both gitignored, mode 600.
  Never print or commit them. Create keys with `node bin/teknik.js key create <name>`.
- **nginx:** `/etc/nginx/sites-available/{ai.teknik.sh,chat.teknik.sh,teknik.sh}`; copies in `deploy/` and `site/deploy/`.
  TLS by certbot (ai, chat) and `/srv/teknik/server/ssl` (teknik.sh, behind Cloudflare).
- **teknik.sh switch:** old nginx block backed up at `/srv/backups/nginx-teknik.sh-20261218-213855`. Backend paths
  that Luna, lunako.app, OAuth, Teknik Cloud and Minecraft depend on are still proxied to the old backend on `:3000`
  (see `site/deploy/nginx-teknik.sh.proposed` comments). Old page paths 301 to `/`; `/privacy` and `/terms` 301 to lunako.app.
- **Ports:** Core 3420 (NOT 3400: the old backend's `KO_RUNNER_URL` points at 3400), site 3410, SearXNG 8888.
- **Cron:** `*/10 * * * * site/bin/sync-repos.sh` refreshes the code browser mirrors.
- **Backups:** `/etc/cron.d/teknik-ai-backup` runs `/usr/local/sbin/teknik-db-backup.sh` (copy of `ops/teknik-db-backup.sh`) every 6 h:
  `pg_dump teknik_ai` + `data/files` tarball into `/srv/backups/teknik-ai/` (root only, 7 days, daily after day 1).
  Restore: `zcat db-<stamp>.sql.gz | sudo -u postgres psql teknik_ai` (into an emptied db) and untar files into `data/`.
- **Reference clones:** `/srv/apps/teknik-ai-refs/` (15 projects, licenses in its README). Not part of the product.
- **Gotcha:** never `pkill -f <pattern>` when the pattern appears in the same shell command; it kills the shell.

---

## 4. Known gaps, risks and untested pieces

| # | Item | Impact | Plan |
|---|---|---|---|
| G1 | Home PC installer never run on a real Radeon | Core has no models until it works | 2026-12-20: CI job `pc-installer.yml` runs the real installer on clean x86_64 Ubuntu 24.04 (CPU): installs, joins a Docker Core, chats, CLI, re-run. Passed; 3 of 5 runs failed: GitHub's anonymous API limit (60/hour per address) returned 403 for the llama.cpp lookup. Fixed 2026-12-20: installer, `teknik-core update` and the desktop app fall back to github.com's releases feed + release pages (with sha256) when the API refuses (`packages/hf-models/gh-releases.js`), and a re-run keeps the installed llama.cpp/llama-swap if GitHub is unreachable. Also found: llama.cpp b-builds are now marked pre-release and 'latest' is a v1.x tag without binaries, so never use /releases/latest for llama.cpp. GPU part still needs the owner's PC (phase 0) |
| G2 | VRAM tuning (`--n-cpu-moe`, ctx) is calculated, not measured | OOM or slow | Measure on the PC, update defaults |
| G3 | Image generation never executed (no GPU here) | tool may fail | Test on the PC |
| G4 | bwrap on Ubuntu 24.04 needs an AppArmor profile (installer adds it) | PC tools run unsandboxed if it fails; node reports `sandbox:'none'` | App warns (banner + Settings > Computers) when sandbox is `none`; verify on the real PC |
| G5 | ~~Native apps never compiled~~ First run 2026-12-18 built Windows, macOS, Linux, Android (run 50394924705). Unsigned (macOS Gatekeeper, Windows SmartScreen), Android debug-signed | not yet installed on a real device | owner tests; add retries for bundler downloads; signing in Phase 7 |
| G6 | ~~Provider code duplicated~~ DONE 2026-12-18: one `packages/providers`, synced into app/extension by `bin/sync-providers.sh` (test fails on drift) | | |
| G7 | ~~Core cannot use cloud providers~~ DONE 2026-12-18: `/api/providers`, keys AES-256-GCM with `TEKNIK_SECRET_KEY` (in `.env`, backed up), Anthropic via the shared layer | losing `.env` = provider keys unreadable | backups include `.env` |
| G8 | ~~Self-hosting takes manual steps~~ DONE 2026-12-18: `curl -fsSL https://teknik.sh/install/self-host.sh \| bash` (Docker Compose: core, postgres, searxng, optional caddy) + CI | Caddy/HTTPS profile: CI now runs it with TEKNIK_DOMAIN=localhost (local CA), checks health, login and SSE streaming over HTTPS | a real public domain (Let's Encrypt) still untested |
| G9 | ~~Installers bake in ai.teknik.sh~~ DONE: each Core serves installers with its own `TEKNIK_PUBLIC_URL` | | |
| G10 | Owner web password is short | 2FA BUILT 2026-12-18 (TOTP, passkeys, recovery codes; Settings > Security) but OFF until the owner enables it | owner turns it on |
| G11 | ~~Revoke does not drop live connections~~ DONE: Postgres NOTIFY drops nodes and API-key streams within a second | | |
| G12 | ~~No backups~~ DONE 2026-12-18: 6-hourly pg_dump + files, 7 days | offsite copy still paused with the rest | resume with the offsite backup |
| G13 | ~~Chrome local network prompt confuses first run~~ DONE: setup note in the app + teknik.sh/help/local-ai (linked from the provider form) | | |
| G14 | ~~CLI history not shared~~ DONE: plugin mirrors sessions, subagent sessions as tool cards, Terminal badge in the chat list, nightly CI vs latest OpenCode | | |
| G15 | iOS native needs an Apple Developer account ($99/yr) | iPhone = installed web app for now | Phase 7 |
| G16 | llama.cpp stopped publishing an Intel macOS build (only macos-arm64, seen 2026-12-20) | Teknik Core for your computer cannot set up models on Intel Macs | Options: build llama.cpp for x86_64-apple-darwin in our CI, or tell Intel Mac users to join another Core / use a provider. Undecided |

---

## 5. Roadmap

Each phase lists tasks and the "done when" check. Phases 1 to 3 are the "one ecosystem" foundation and come first.

### Phase 0: Bring up the owner's home PC (owner + Claude)
- Owner installs Teknik Core for your computer (join-only mode, paired with a code) or runs `curl -fsSL https://ai.teknik.sh/install/core.sh | bash -s -- --all --token <engine token>`.
- Fix installer issues found on the real machine; record measured VRAM and tokens/sec per model in this file.
- Owner installs Teknik Code CLI: `curl -fsSL https://ai.teknik.sh/install/code.sh | bash`.
- **Done when:** ai.teknik.sh shows "computer online: home-pc", chat, vision, Hands-on mode, voice and image all work end to end.

### Phase 1: One shared provider layer (fixes G6) [DONE 2026-12-18]
- New `packages/providers/`: a dependency-free ES module that streams chat from OpenAI-compatible and Anthropic
  APIs, normalizes events (text, reasoning, tool calls, usage, errors), lists models, and handles the
  tools-unsupported fallback. Works in browsers, the extension and Node 18+.
- `app/`, `extension/` and `core/` import it; delete the duplicated code.
- Shared tests with the mock providers in `app/dev/mock-providers.js`.
- **Done when:** one provider implementation, all 60+ tests pass, app and extension behave the same.

### Phase 2: BYO providers in Core (fixes G7) [DONE 2026-12-18]
- Core settings gain a Providers list (same presets as chat.teknik.sh), keys stored encrypted at rest
  (key from `.env`), never returned to clients after saving.
- Router order: connected nodes, then configured providers; aliases (`teknik`, `teknik-code`, `teknik-fast`) can map to
  any provider's model. Anthropic supported through the shared layer (tool calls translated both ways).
- App Settings UI for providers in Core mode.
- **Done when:** a Core with no PC and only an OpenRouter or Anthropic key runs chat, tools, schedules and flows without Hands-on mode.

### Phase 3: One-command self-host (fixes G8, G9) [DONE 2026-12-18]
- `docker-compose.yml` at the repo root: core, postgres, searxng, optional caddy for TLS; volumes for data and files.
- `install/self-host.sh`: asks domain + admin password, writes `.env`, starts compose, prints the node token and API key.
- Installers take the Core URL from where they are downloaded (no baked-in ai.teknik.sh for other people).
- teknik.sh `/docs/self-host` rewritten around it; a "Deploy" section for a $5 VPS and for a home server.
- **Done when:** a fresh Ubuntu VPS goes from zero to a working Core with one command, tested in CI.

### Phase 4: Extensions instead of forks [DONE 2026-12-18: MCP (HTTP + stdio on the PC), plugins (docs/plugins.md), Projects]
- MCP client in Core: owner adds MCP servers (stdio on the PC through teknik-node, or HTTP); their tools appear in the
  tool loop with the same approval rules.
- Simple Teknik plugins: a manifest (tools, prompts, settings) loaded by Core; same contract for every app.
- Projects: group chats with shared instructions and files (the feature Claude/ChatGPT have).
- **Done when:** a third-party MCP server and one example plugin work in App, Chrome and Code without app changes.

### Phase 5: Teknik Code, terminal (fixes G14) [DONE 2026-12-18: packages/opencode-plugin, Core /api/conversations/external, /import, /api/tools/:name/run; verified with OpenCode 2.6.4]
- Decide: keep OpenCode (MIT) as a dependency with a Teknik provider + Core session sync, or fork it into
  `packages/code-cli/`. Study `opencode`, `aider`, `cline` in the refs.
- Conversations created from the terminal appear in the app (source `cli`), same memory and tools.
- **Done when:** start a task in the terminal, continue it in the app.

### Phase 6: Teknik Code, desktop editor (from scratch, MIT) [M1+M2 DONE 2026-12-18 in editor/; first native build GREEN on Windows, macOS, Linux (run 50406748057, artifacts only, not yet in releases or on /download)]
- Design doc first (`docs/code-editor.md`): stack choice between (a) Rust + `gpui` (Apache-2.0, very fast, steep) and
  (b) Tauri + CodeMirror 6 / Monaco (reuses the app's web stack and providers, faster to ship). Reference: Zed's
  design only, never its code.
- MVP: file tree, tabs, editor with LSP, terminal panel, AI panel using the shared provider layer and Core tools,
  inline edits with diff review, project search.
- **Done when:** the editor opens a repo, edits with AI, and runs on Windows, macOS and Linux from CI.

### Phase 7: Platforms and releases (G5, G15) [v0.3.0 PUBLISHED 2026-12-18: all 4 apps + Chrome zip + SHA256SUMS at releases/latest/download/*, teknik.sh/download live; v0.5.0 2026-12-20 adds the Teknik Code editor (TeknikCode-* on /download). Auto-update: app + Core since v0.4, editor from the next tag (latest-code.json). Signing and store listings: owner declined 2026-12-20 (no paid accounts); installers stay unsigned]
- Make the native CI green; publish releases on tags (draft first); auto-update for desktop.
- Android: signed release APK, then Play Store if wanted. iOS: TestFlight once there is an Apple Developer account.
- Chrome Web Store listing for the extension; Firefox port.
- Versioning: one version for the whole repo (semver), changelog on teknik.sh.
- **Done when:** teknik.sh/download offers real installers for every platform.

### Phase 8: Security and operations (G10, G11, G12) [mostly DONE 2026-12-19: key scopes, instant revoke, sandbox warning, health cron + /api/admin/health, docs/security.md threat model, S8 safe-fetch ranges, S10 audit log (Settings > Activity), S11 file quotas; S2 MCP sandbox on the PC fixed 2026-12-20; open: S6 encrypted offsite backups (offsite paused by owner)]
- Passkeys or TOTP for web login; per-key scopes; drop live node sockets on revoke.
- Backups of `teknik_ai` and `data/files` into the existing pg_dump/offsite routine.
- Health monitoring of teknik-ai, teknik-site, searxng; error reporting.
- Security review of the tool loop, fetch_url SSRF guard, sandbox, and the code browser.
- **Done when:** a written threat model and all items closed.

### Phase 11: Teknik Crew + Duet [LIVE 2026-12-18: Crew (8 original faces, crew room, hand-offs, routines, task board, Morning brief), connectors (IMAP/SMTP/CalDAV, Google + Microsoft OAuth pending owner app registration), watchers, Web Push]
- Crew members in Core: name, face, job/personality, model (any provider), own notes + shared memory, allowed tools, routines, hand-offs, group chat with the crew. Same in app, desktop and phone.
- Task board with approvals (Refuse / Allow once / Always allow), every outward action (sending email, accepting invites) needs approval unless always-allowed.
- Connectors: Gmail + Google Calendar (OAuth), any IMAP/SMTP + CalDAV (app passwords), Microsoft 365 (Graph OAuth). Each self-hoster registers their own OAuth apps (docs).
- Watchers: new mail / upcoming events / schedule triggers wake a crew member. Daily brief (calendar, important mail, news, open tasks).
- Push notifications: Web Push to the installed app (iPhone/Android/desktop) and native notifications in the desktop app.
- **Done when:** a crew member sends a morning brief to the owner's phone, drafts replies to new mail for approval, and answers in a group chat with hand-offs.

### Phase 12: Teknik Core desktop app [M1 BUILT 2026-12-19, M2 BUILT 2026-12-20, see docs/core-app.md]
- M1: tray app, embedded Core on PGlite (`TEKNIK_DB=pglite`), engine with catalog + fit + downloads, local endpoint, pairing (`/api/nodes/pair-codes`, `/api/nodes/pair`, migration 011), dashboard, `core-app.yml` (TeknikCore-* + latest-core.json).
- M2: BUILT 2026-12-20 (docs/core-app.md M2): voice + image servers per OS with reasons where there is no build, Kokoro via fetched+checked npm, any Hugging Face link (`models.link`), measured GPU memory per model (NVIDIA, Linux DRM fdinfo, Windows counters, macOS memory), GPU live stats on Windows/macOS, Away from home (Tailscale, `remote.status`). Not run on real GPUs or Windows/macOS yet. Signing out (owner declined).
- **Done when:** a new user installs one app on Windows, macOS or Linux, picks a model, and chats, with no terminal.

### Phase 13: Teknik Core (headless) as a full installer + manager (owner 2026-12-19) [DONE: models + lifecycle live; real-PC run pending (Phase 0)]
- Models: Hugging Face search for any GGUF as Main/Coder/Quick (uncensored searchable, 18+ badges, never filtered), fit + auto-tuning from the GGUF header, manager to swap/edit/replace/delete/rescan with safe restart + rollback. DONE 2026-12-19 (packages/hf-models, node/engine/*, /api/engines, Settings > Computers, desktop Models page).
- Lifecycle: BUILT 2026-12-19, LIVE since v0.4.x (v0.5.0 on 2026-12-20) (contracts section 22; tests engine-lifecycle-{update,remote,cli,app}). `teknik-core update` (engine + llama.cpp/llama-swap/whisper/sd) with rollback, start/stop/restart/status, autostart, `doctor` (diagnose + offer fixes), logs + redacted bug-report bundle, `bench` (measure tok/s, tune), backend switch (Vulkan/ROCm/CUDA/CPU), add/remove components (voice, images, sandbox, MCP), pair/re-pair by code, settings (workspace, ports, local endpoint, HF token, move models dir), clean uninstall (ask what to keep).
- Everywhere: same ops in the terminal (`teknik-engine ...`), Teknik Core for your computer, and the Teknik app (Settings > Computers) via Core; destructive ops confirm and are audit-logged.
- **Done when:** a new user installs, picks models from HF, updates, diagnoses and uninstalls the computer without touching config files.

### Phase 14: Image Studio (owner 2026-12-19) [DONE 2026-12-19]
- Images page in the app (sidebar next to Crew): Create and Edit with the computer's image model directly, prompt never rewritten or filtered; negative prompt, sizes, steps, guidance, seed, batch of 1-4, strength for edits; queue + cancel; gallery with viewer (download, reuse settings, edit this, send to chat, delete). API in docs/contracts.md section 21; computer op `image.info`; computer allows /sdapi/v1/txt2img + img2img.

### Phase 15: Teknik Core manages everything; CLI and app are one (owner 2026-12-19) [BUILT in dev 2026-12-19: packages/tui, packages/core-ops (shared actions + setup steps), full-screen picker + `teknik-core` dashboard, Memory/Context/Health in the desktop app, history policy + summaries (migration 014), model reuse across folders, parity test; LIVE 2026-12-20 as v0.5.0]
- One shared operations layer for everything a Teknik Core does: models (search/download/assign/tune/delete), memory (view/search/add/edit/forget; project + crew memory), context (per-model context length, KV-cache type, history trimming/summarizing policy), runtime (start/stop, GPU/VRAM, speed, logs, health, update, backup), connections (join another Core, pairing, phone access, providers, tools). New features land here once and appear in both front ends.
- CLI = a real full-screen TUI (dependency-free): arrow keys, Space to toggle, Enter, Esc, / to search with live filtering, progress bars, live status; `teknik-core` with no arguments opens the dashboard with the same sections as the app; the installer uses the same screens; every action also scriptable (`--json`).
- **Done when:** anything doable in the desktop app is doable in the TUI and vice versa, tested side by side.

### Phase 16: One app: Teknik on the desktop, teknik in the terminal [in progress 2026-12-20, docs/plans/one-app.md]
- Status 2026-12-20: merged on main and built in CI: the Code view (was the Teknik Code editor) and Run Teknik Core on this computer (was the Teknik Core app, now a signed Core pack downloaded on demand) inside Teknik, the three-choice first run, device link, the `teknik` command with `teknik code`, and the one installer (`install/teknik.sh`, `teknik.ps1`). A v* tag builds Teknik for 4 OS, the Core pack for 6 targets (published next to latest.json), and farewell builds of the old editor and Core app in the same release; teknik.sh/download shows one app (docs/desktop.md). Also merged: farewell hand-off and import (WP-D7), `teknik-core serve` and one model manager (WP-X2, X2b), extension choices and device link (WP-X1), and the `teknik` home screen (WP-T3). Still open: the v0.8.0 tag and a first run of the tray, autostart and pack download on a real Windows, macOS and Linux desktop (so far only CI-built). v0.11.0 deletes `editor/`, `core-app/`, editor.yml and core-app.yml.
- Status 2026-12-21: v0.10.x shipped the redesign, phones (Android APK with a foldable smoke test on an emulator that gates every release, unsigned iOS IPA), web parity (/code/) and models that fit (WP-U5: one fit rule with a gap for the OS, Cancel and Start over). After WP-U5: Hugging Face quant lists, the context saved for a model and `teknik-core models list` follow the same fit rule; Android Back closes overlays; Remove no longer fails when the model server does not restart; quitting during a Core start no longer leaves it running. The release smoke test runs a second full pass when the CI emulator stalls. Open: Android notifications for approvals (needs a decision: while the app runs only, or Firebase push with an owner-registered project); G16.
- **Done when:** one installer per desktop OS opens to chat, Code opens any folder, Run Teknik Core on this computer does everything the tray app did, old installs move over, and `teknik` covers every `cli` feature in the registry.

- Teknik Core on Android (owner 2026-12-21, "Full Teknik Core", docs/plans/android-core.md, contracts section 47): AC1 to AC3 built on wp/android-core: Node (nodejs-mobile 18.20.4), llama.cpp and llama-swap in the APK, a `:core` foreground service, "On this phone" in setup and This phone pages, a `core-ready` emulator smoke scenario. Needs the first CI build on main and the owner's phone (AC4). iPhone stays link-to-a-computer. Round 2 (wp/android-core-2): plain http only to the home network (the app enforces it), a switch to let other devices use the phone's AI (off by default). Round 3 (wp/android-core-3, after the first CI run): opening Teknik Core on the phone waits for its chats, survives a page reload and says each step in logcat and the smoke report; Gradle's buildSrc gets Kotlin from Maven Central, Android builds cache Gradle downloads and retry once after a failed download.

### Phase 17: Editor agents, MLX, teams and reach (owner 2026-12-21, after the Code view workspace) [PLANNED]
From the competitor check (Jan, Open WebUI, LM Studio, AnythingLLM, Zed, LibreChat, Msty; 2026-12-21). Owner picked these four; free signing and store listings were offered and not picked; "Crew" keeps its name (Msty also uses it).
- **17a Outside coding agents in Code:** run Claude Code, Codex and other agents inside the Code view through the Agent Client Protocol (ACP), beside our own AI, with the same approvals.
- **17b Suggestions as you type:** inline completions in the editor from any provider or Teknik Core (fill-in-the-middle models), off by default, one key to accept.
- **17c MLX on Apple Silicon:** a second engine next to llama.cpp for M-series Macs (mlx-lm server behind llama-swap), the fit rule taught about MLX quants.
- **17d Teams:** shared spaces on a self-hosted Core (members, roles, shared projects and chats), on top of the per-user scoping that WP-R1 added.
- **17e Beta group:** a small real-device tester group (Windows, macOS, Linux, Android, iPhone) with a short checklist per release.
- **17f Docs site and pitch:** a public docs site on teknik.sh and a one-line pitch: your own AI on all your devices, one app for chatting, coding and running models, no lock-in.
- **Done when:** an ACP agent edits a file in Code with an approval; suggestions work offline with a Core model; an M-series Mac runs an MLX model picked by the fit rule; two users share a project on one Core; one release has gone through the beta checklist; teknik.sh/docs is live.

### Phase 18: Browser and computer control (owner 2026-12-21) [IN PROGRESS, docs/plans/browser-control.md]
Hands-on browser on a linked computer (B1), the extension driving the owner's own Chrome and Firefox (B2), desktop computer use (B3) and extension upgrades: quick-ask shortcut, ask across tabs, local Core, Open in Teknik (B4). One browser tool contract (B0). No store listings (owner). Built in parallel with the Code view workspace on wp/browser-hands-on and wp/extension-v3.
- Status 2026-12-21: B4 and B2 built on wp/extension-v3 (extension 0.3.0, `core/browser-endpoint.js`, contracts section 43, security.md 5d). Tested in Chromium; Firefox by static checks and unit tests only. Waiting on B0/B1 for the chat's "your browser" choice and the routing.

### Phase 19: Phone to computer without addresses (owner 2026-12-21) [BUILT on wp/phone-link, not deployed; docs/plans/phone-link.md, contracts section 46, security.md 5f]
Owner: linking the phone to the computer is "horrible, nobody knows what to do"; "asking for url is stupid"; wants to do things remotely from the app. The phone never asks for an address. Two ways in: scan a QR code the computer shows (it carries a one-time pairing secret and how to reach the computer), or sign in with the same account and the computer appears by itself. Reachability without typing anything: same network first, else a relay (Teknik Cloud, end-to-end encrypted, free) for computers that are not reachable directly. Once linked, from the phone: chat with the computer's models, approve actions, open and work in its folders (Code view on the phone), see what is running. Done when a fresh phone reaches a fresh Mac and a Windows PC with one scan and no typing, on the same Wi-Fi and from mobile data.
- Status 2026-12-21: built on wp/phone-link. Computer: Settings > Computers > Link a phone (and This computer > Connections) shows a one-time QR code, the relay choice for away from home (Teknik Cloud preselected since round 2) and the linked phones with Unlink. Phone: first run opens on "Link to your computer": Scan the code, Sign in instead (Teknik Cloud account, six digits on both screens, Allow on the computer) or Paste a link; typing an address is under Advanced only. Reach: the computer's own addresses first (desktop runtime listener on port 47325), then the relay (stateless mailbox in the Teknik Cloud server, `/v1/relay`, end to end encrypted). Once linked, the whole app (chat, approvals, live sessions, folders, models) runs through the link with a per-phone key that stays on the computer.
- Tests: `phone-link-protocol` (5), `phone-link-core` (11), `phone-link-app` (1, Chromium: computer and phone pages, link through the relay, reload, unlink). Mutation-checked: single use, expiry, wrong secret, ciphertext only, same network first, no address field by default.
- Needs a real device: the camera scanner in the Android WebView, the `teknik://` intent filter, Windows firewall prompt, iPhone (no in-app scanner: camera app or paste), a Mac and a Windows PC from mobile data.
- Round 2 2026-12-21 (wp/phone-link-2, owner answers): Teknik Cloud preselected as the relay (owner exception, `TEKNIK_LINK_RELAY` for self-hosters, contracts 46.5); pictures and downloads in chats over the link (46.6); the Code view on the phone over the link: folders, files, edit, terminal (46.7); the phone's link key in the Android Keystore or iPhone Keychain, app storage elsewhere (46.8). Gateway no longer guesses Core's port. Tests: `phone-link-core` (12), `phone-link-app` (pictures, downloads, default relay, Keystore channel), `phone-link-code` (Code view over the relay at phone size), `desktop-capabilities` (vault). Service worker `teknik-shell-v27`.
- Deploy (lead): Core picks up migration 022 on start; the Cloud server's relay is on by default (`CLOUD_RELAY`), restart it to serve `/v1/relay` and `/link` (nginx already has buffering off and a 900 s read timeout); new desktop and Android builds for the listener, the camera permission and the intent filter; service worker `teknik-shell-v26`.

### Phase 9: Teknik Cloud: free, end-to-end encrypted sync + backup [LIVE 2026-12-20 09:50 UTC at https://cloud.teknik.sh, v0.6.0; server-wide cap set to 2 GB in /srv/apps/teknik-cloud/cloud.env because the disk is at 95%]
Owner decision 2026-12-20: free sync + backup, never AI. Built (contracts section 24, `cloud/README.md`):
- `cloud/server.js` + `cloud/migrations/001_init.sql` + `cloud/cli.js` (migrate, stats, idle, quota, delete): accounts (username + password, scrypt), per-device bearer tokens with revoke, sign-up proof of work + per-address rate limits, `/v1/changes` + `PUT /v1/items` (optimistic `base_rev`, 409 with the server copy), streamed backups with retention, per-account quota + global cap (507), usage endpoint, idle-account CLI.
- `packages/cloud-client` (browser + Node): PBKDF2 + AES-256-GCM, key check, proof-of-work solver, HTTP client, two-way sync engine (last writer wins, tombstones, conflict retry). Copied into `app/js/cloud/` by `bin/sync-providers.sh` (drift test).
- App (own-AI mode, chat.teknik.sh): Settings > Teknik Cloud: create account / sign in / passphrase, Sync now, auto-sync (open + every 5 min), "Sync API keys" (off by default), usage, devices, disconnect, delete account (`app/js/cloud-sync.js`, `app/js/cloud-panel.js`).
- Core: Settings > Backups: connect, back up now, daily schedule, include API keys / files toggles, list, restore (merge or replace, asks first), delete (`core/cloud-backup.js`, `core/api/cloud.js`, migration 015). Also started by the desktop Core app.
- teknik.sh/cloud is the real page (what, free, E2E, limits, how to use, self-host); privacy + terms have Cloud sections; `docker compose --profile cloud` for self-hosters.
- Tests: `cloud-client` (7), `cloud-server` (14), `cloud-core-backup` (8), `cloud-app-ui` (5, Chromium: two browsers sync, wrong passphrase, Core Backups tab).

**Deploy steps (lead):**
1. Database: `sudo -u postgres createdb -O teknik_ai teknik_cloud` (migrations run on start, or `node cloud/cli.js migrate`).
2. Settings + data outside the live checkout: `mkdir -p /srv/apps/teknik-cloud/data && chmod 700 /srv/apps/teknik-cloud`; write `/srv/apps/teknik-cloud/cloud.env` (mode 600) with `CLOUD_DATABASE_URL=postgres://teknik_ai:<pw>@127.0.0.1:5432/teknik_cloud`, `CLOUD_DATA_DIR=/srv/apps/teknik-cloud/data`, `CLOUD_SECRET=$(openssl rand -hex 32)`.
3. Deploy the commit to `/srv/apps/teknik-ai-live` as usual (`ops/deploy.sh`; it also applies Core migration 015 on the Core restart).
4. systemd: copy `cloud/deploy/teknik-cloud.service` to `/etc/systemd/system/`, `systemctl daemon-reload && systemctl enable --now teknik-cloud`; check `curl -s 127.0.0.1:3430/health`.
5. nginx: copy `cloud/deploy/nginx-cloud.teknik.sh` to `/etc/nginx/sites-available/cloud.teknik.sh`, link into sites-enabled, `nginx -t && systemctl reload nginx`, then `certbot --nginx -d cloud.teknik.sh`. DNS: `cloud.teknik.sh` already resolves to this server (138.2.231.201, not proxied), so no DNS change is needed.
6. `ops/deploy.sh` restarts teknik-ai and teknik-site (new /cloud page + legal). chat.teknik.sh serves `/srv/apps/teknik-ai/app` directly, so the new Settings > Teknik Cloud tab appears there as soon as this is merged into the main checkout: bring cloud.teknik.sh up (steps 1-5) first or at the same time. Service worker bumped to v14.
7. Optional: add `pg_dump teknik_cloud` to `ops/teknik-db-backup.sh` (small; the blobs are already backups of users' data). Offsite stays paused.

**Left:** TOTP for Cloud accounts; passphrase change that re-encrypts instead of starting over (`replace:true` wipes today); sync for the desktop/extension local modes (the extension's own-AI history); incremental sync of very long conversations (each conversation is one item, max 8 MB); a Cloud status line on the HQ health card; a periodic `idle` run if the owner wants one.

### Phase 10: Community [DONE 2026-12-18: CONTRIBUTING, CoC, SECURITY.md + private vulnerability reporting, issue/PR templates, /roadmap, /changelog, /plugins pages; Firefox extension]
- CONTRIBUTING.md, issue templates, code of conduct, a roadmap page on teknik.sh generated from this file.
- Plugin/MCP directory on teknik.sh.

---

## 6. How to resume work

1. Read this file, then `docs/contracts.md`, then `README.md`.
2. `cd /srv/apps/teknik-ai && npm test` (runs each test file on its own; all must pass before and after changes).
3. Change code; keep the contract in sync; add tests; break the new check on purpose once to prove the test can fail.
4. Deploy: commit, then `ops/deploy.sh` (live runs from the worktree `/srv/apps/teknik-ai-live`, never from this folder; the script backs up, checks out the commit, restarts and prints a rollback command).
5. Commit with the Teknik identity and push to `teknikii/teknik-ai` (public; no secrets, check `git status` for `.env`, `secrets/`, `data/`).
6. Update this file: decisions log, section 3 state, section 4 gaps, roadmap checkboxes.

## 7. Owner checklist (full list: docs/OWNER-TODO.md)

- [ ] Run the PC installer (phase 0 command above). Paste any error to Claude.
- [ ] Open https://ai.teknik.sh and confirm "computer online: home-pc".
- [ ] Install Teknik Code CLI and try `teknik-code`.
- [ ] Load the Chrome extension from `/install/teknik-chrome.zip` (Developer mode, Load unpacked).
- [ ] Install the web app on the phone (Share, Add to Home Screen).
- [ ] Decide: Phase 1 to 3 order OK? Editor stack (gpui or Tauri + CodeMirror)?

## 8. Glossary

- **Teknik Core:** the brain every Teknik app talks to (history, Crew, tools, routing), wherever it runs: Teknik Core for your computer (tray app) or Teknik Core for servers (Docker/script).
- **Teknik:** the app you open (web at chat.teknik.sh or a Core's address, desktop, Android).
- **Teknik Core (headless):** a computer with models connected to a Core (`node/teknik-engine.js`; "node" in the protocol, old name teknik-node). Built into Teknik Core for your computer.
- **Model roles:** Main, Coder, Quick (ids `main`, `coder`, `quick`; old ids `teknik`, `teknik-code`, `teknik-fast` still work).
- **Local mode / own AI:** an app talking straight to a provider with no Core (chat.teknik.sh).
- **Hands-on mode** (API value `cowork`): the AI can use computer tools inside `~/TeknikWork` on the computer's computer, with approval. Compact UI says just "Hands-on".

## 9. Reference projects (in `/srv/apps/teknik-ai-refs/`)

opencode (MIT), cline (Apache-2.0), aider (Apache-2.0), goose (Apache-2.0), openwork (check), open-webui (branding
clause, ideas only), LibreChat (MIT), page-assist (MIT), open-interpreter (Apache-2.0), browser-use (MIT),
continue (Apache-2.0), jan (Apache-2.0, Tauri desktop+mobile reference), llama-swap (MIT, used as is),
searxng (AGPL, used as is in Docker), zed (GPL, reference only; gpui Apache-2.0).
Rule: copy only from MIT/Apache code and keep notices; GPL/AGPL and Open WebUI are for ideas only.
