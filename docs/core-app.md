# Teknik Core for your computer (desktop app)

An Ollama-like tray app that runs **Teknik Core on your own computer**: the brain (chats, Crew, tools, the web app)
and the engine that runs your models. Server/Docker Core stays for always-on hosting; the desktop app can
instead **attach** to a server Core and lend it this computer's GPU.

## Pieces

| Path | What |
|---|---|
| `core-app/src-tauri/` | Tauri 2 shell: tray (Open Teknik, dashboard, Start/Stop/Restart AI, status line, updates, Quit), dashboard window, second window for the Teknik web app, single instance, start at login, auto-update (`latest-core.json`). Closing windows keeps it running in the tray. |
| `core-app/runtime/` | Node runtime, started by the shell as a sidecar (Node 20.20.2, bundled per platform, checksum verified). JSON lines on stdout (`ready`, `status`, `open`), commands on stdin (`start`, `stop`, `restart`, `open`, `quit`). |
| `core-app/runtime/engine/` | `hardware.js` (GPU: AMD/Intel Vulkan, NVIDIA CUDA, Apple Metal, CPU; live VRAM/temp/load), `catalog.js` (models, "does it fit", llama.cpp tuning incl. `--n-cpu-moe`), `releases.js` (llama.cpp + llama-swap builds with sha256 digests, Hugging Face sizes + sha256), `download.js` (resume + verify), `manager.js` (install, model store, llama-swap config, start/stop/restart, logs). |
| `core-app/runtime/proxy.js` | Local AI endpoint (OpenAI-compatible, role names, speed from llama-server timings, optional LAN with key). |
| `core-app/runtime/control.js` | Control API for the dashboard (127.0.0.1, per-run token): state, models, download/cancel/delete/default, engine, logs, settings, setup, pairing, events (SSE). |
| `core-app/ui/` | Dashboard: first-run wizard, Home (status, speed, GPU/RAM), Models, Connections (phone access, local endpoint, server), Logs, Settings (autostart, engine build, tuning). |
| `core-app/scripts/` | `fetch-node.mjs` (sidecar per target triple), `prepare-bundle.mjs` (core, app, packages, migrations, node link, runtime + production node_modules into `bundle/teknik`, about 30 MB). |
| `.github/workflows/core-app.yml` | Builds Linux (deb, AppImage), Windows (msi, nsis), macOS (universal dmg, universal Node via lipo); on `v*` tags adds `TeknikCore-*` + `latest-core.json` to the release. |

## Modes

- **local**: Core runs in-process on **PGlite** (`TEKNIK_DB=pglite`, data in the app data folder). This computer's Teknik Core (headless) is linked to it (`startNode` from `node/teknik-engine.js`, used as a library). The tray's "Open Teknik" opens the web app signed in via a one-time loopback link (`/api/auth/desktop`). Phone access: turn on "Allow devices on my network" and set a password.
- **attach**: no local Core. The app pairs with a server Core by code (`POST /api/nodes/pair`) and runs only the engine + node link.

## Database decision: PGlite

PGlite 0.6.3 (Apache-2.0, PostgreSQL 19 compiled to WebAssembly, 27 MB, no native binaries) over bundling Postgres binaries
(embedded-postgres: native per-platform builds, a second process to manage, larger). Checked: full-text search
(tsvector, websearch_to_tsquery), gen_random_uuid, generated columns, triggers with pg_notify and LISTEN. `core/db.js`
adapts it to the node-postgres interface: int8/numeric returned as strings like node-postgres, `rowCount` counts returned
rows, multi-statement simple queries, and a mutex so transactions (`connect()` ... `release()`) run alone on its single
connection. All migrations apply; `test/core-app-db.test.js` runs 10 Core suites on it.

Known gaps:
- One process per database: the `bin/teknik.js` CLI cannot open the app's database while the app runs (the 2FA CLI test is excluded for this reason). Use the app instead.
- Performance is single-connection; fine for one person, not meant for a shared server.

## Status (M1)

Tested here (aarch64 Linux, CPU): real llama.cpp + llama-swap downloaded, verified and run by the engine with Qwen3 0.6B
(19 to 25 tokens/s), chat through the embedded Core and the local endpoint, persistence across restarts, the bundled
Node 20 sidecar. Not yet built: the Rust shell on any OS (first run of `core-app.yml`), real GPUs.

## Next (M2)

Voice and image models in the engine (whisper, Kokoro, sd.cpp like `home-pc/install.sh --voice --images`), a remote
access option that does not need a server (relay or Tailscale), model download from any Hugging Face GGUF URL, per-model
GPU memory measurement after load (replace the estimate), Windows/macOS GPU live stats beyond NVIDIA, code signing.
