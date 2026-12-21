# Teknik Core on your computer (was the Teknik Core desktop app)

**Now part of Teknik (2026-12-20, one-app plan).** The separate tray app is folded into the Teknik desktop app as
the first-run choice **Run Teknik Core on this computer** (never on by default). User guide: [desktop.md](desktop.md).

| Then (`core-app/`) | Now |
|---|---|
| Node 20 sidecar + `bundle/teknik` inside the installer | The **Core pack**: `TeknikCorePack-<target>.tar.gz` (Node + the runtime), downloaded only when the owner picks the choice, from next to the update feed (`core-pack.json` + `.sig`, signed with the updater key, sha256 per pack, version-locked to the app). Contracts section 29 |
| `core-app/runtime/` | `packages/core-runtime/` (started from the pack: `node teknik/packages/core-runtime/main.js`) |
| `core-app/ui/` | `desktop/computer/` (the "This computer" window) |
| `core-app/src-tauri/` tray, autostart, sidecar | `desktop/src-tauri/src/core_here/{pack,runtime,tray,autostart}.rs` |
| `latest-core.json`, `TeknikCore-*` downloads | Teknik's one updater (`latest.json`). One last farewell version (built by `.github/workflows/core-app.yml` on the v0.8.0 tag) offers "Move to Teknik"; Teknik adopts its data folder in place. `core-app/` and that workflow are deleted in v0.11.0 |

Without a desktop: `teknik-core` (alias `teknik core`) keeps running Teknik Core on a Linux computer headless: it
joins a Core and runs its models, with the same model, context and lifecycle commands. `teknik-core serve`
(also `teknik core serve`) runs the same Core-on-PGlite runtime headless for one person without Docker. It listens
on 127.0.0.1 unless you pass `--lan`, and prints a one-time sign-in link. When Core runs inside Teknik or under
`serve`, the Core's model admin pages act on that runtime's own models and model server.

Built and checked in CI (the `core-pack` job verifies, unpacks and starts a real pack on Linux x64). Not yet tried on a
real desktop: the tray, "Start with my computer", the pack download on Windows and macOS, and the move from the old
app.

The rest of this file describes the runtime as built for the tray app (M1, M2). The runtime, engine, GPU and
extras details still hold; paths under `core-app/` are now the ones in the table above.

---

An Ollama-like tray app that runs **Teknik Core on your own computer**: the brain (chats, Crew, tools, the web app)
and the engine that runs your models. Server/Docker Core stays for always-on hosting; the desktop app can
instead **attach** to a server Core and lend it this computer's GPU.

## Pieces

| Path | What |
|---|---|
| `core-app/src-tauri/` | Tauri 2 shell: tray (Open Teknik, dashboard, Start/Stop/Restart AI, status line, updates, Quit), dashboard window, second window for the Teknik web app, single instance, start at login, auto-update (`latest-core.json`). Closing windows keeps it running in the tray. |
| `packages/core-runtime/` | Node runtime, started by the shell as a sidecar (Node 20.20.2, bundled per platform, checksum verified). JSON lines on stdout (`ready`, `status`, `open`), commands on stdin (`start`, `stop`, `restart`, `open`, `quit`). |
| `packages/core-runtime/engine/` | `hardware.js` (GPU: AMD/Intel Vulkan, NVIDIA CUDA, Apple Metal, CPU; live VRAM/temp/load), `catalog.js` (models, "does it fit", llama.cpp tuning incl. `--n-cpu-moe`), `releases.js` (llama.cpp + llama-swap builds with sha256 digests, Hugging Face sizes + sha256), `download.js` (resume + verify), `manager.js` (install, model store, llama-swap config, start/stop/restart, logs). |
| `packages/core-runtime/proxy.js` | Local AI endpoint (OpenAI-compatible, role names, speed from llama-server timings, optional LAN with key). |
| `packages/core-runtime/control.js` | Control API for the dashboard (127.0.0.1, per-run token): state, models, download/cancel/delete/default, engine, logs, settings, setup, pairing, events (SSE). |
| `desktop/computer/` (was `core-app/ui/`) | Dashboard: first-run wizard, Home (status, speed, GPU/RAM), Models, Connections (phone access, local endpoint, server), Logs, Settings (autostart, engine build, tuning). |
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

## Status (M1, 2026-12-19)

Tested here (aarch64 Linux, CPU): real llama.cpp + llama-swap downloaded, verified and run by the engine with Qwen3 0.6B
(19 to 25 tokens/s), chat through the embedded Core and the local endpoint, persistence across restarts, the bundled
Node 20 sidecar. Not yet built: the Rust shell on any OS (first run of `core-app.yml`), real GPUs.

## M2 (built 2026-12-20)

### Voice and images in the app

Same servers as `computer/install.sh --voice --images`, registered in llama-swap the same way (`whisper`, `tts`,
`image`), so voice and Image Studio work with the app. Every download is checked: the server builds against GitHub's
sha256 digest, model files against Hugging Face's sha256, npm against a pinned sha512. A part with no build for this
computer is shown as not available with the reason and skipped; the rest still installs (`GET /extras` ->
`available`, `skipped`). Release assets per platform (`packages/hf-models/extras.js`, checked against the real
release listings):

| | Windows x64 | Windows ARM | macOS Apple Silicon | macOS Intel | Linux x64 | Linux ARM |
|---|---|---|---|---|---|---|
| Speech to text (whisper.cpp) | `whisper-bin-x64.zip` | `whisper-bin-win-cpu-arm64.zip` | no build: uses a Homebrew `whisper-server` if found | same | `whisper-bin-ubuntu-x64.tar.gz` | `whisper-bin-ubuntu-arm64.tar.gz` |
| Images (stable-diffusion.cpp) | Vulkan (ROCm/CPU when chosen) | no build | Metal (`Darwin-macOS-*-arm64.zip`) | no build | Vulkan (ROCm/CPU when chosen) | no build |
| Spoken replies (Kokoro) | yes | yes | yes | yes | yes | yes |

NVIDIA uses the Vulkan image build too (the CUDA build needs a separate 560 MB runtime). Linux needs
`LD_LIBRARY_PATH`, macOS `DYLD_LIBRARY_PATH`, Windows nothing (DLLs sit next to the exe).

**Kokoro decision:** keep `computer/teknik-tts.js` with `kokoro-js` (ONNX Runtime for Node ships builds for Windows,
macOS and Linux on x64 and ARM), run by the app's own bundled Node. The bundle has no npm, so on first use the app
uses the npm next to Node if there is one, else downloads npm 10.9.2 from the npm registry, checks it against the
pinned sha512 and keeps it in `<data>/engine/npm`. `prepare-bundle.mjs` now ships `teknik-tts.js` +
`tts-package.json`. Kokoro downloads its own ~330 MB of weights the first time it speaks.

### Download from any Hugging Face link

Paste a link on the Models page (or `l` in the `teknik-core` Models section): a repo page, a `/blob/main/`,
`/resolve/main/` or `/tree/main` link, `owner/repo`, `owner/repo:Q4_K_M`, `owner/repo:file.gguf` or
`hf.co/owner/repo:Q4_K_M`. Other hosts, other branches, `..` paths and mmproj files are refused with a reason.
Teknik lists the repo, reads the GGUF header for fit, preselects the linked file (or quant, or the recommended one),
then downloads with resume + sha256 and assigns Main/Coder/Quick. Shared action `models.link` (`POST /hf/link`,
engine op `models.link`; `download:true` + `confirm` downloads).

### Measured GPU memory per model

While the model server runs, every 20 s the app looks at the llama-server processes under its llama-swap and reads
how much GPU memory each loaded model really uses (`packages/hf-models/gpumem.js`):

- NVIDIA: `nvidia-smi --query-compute-apps` per process.
- AMD/Intel on Linux: the kernel's per-client DRM accounting in `/proc/<pid>/fdinfo` (`drm-resident-vram`,
  `drm-memory-vram`, `local` regions), counted once per client.
- Windows, any GPU: the `GPU Process Memory(pid_*)\Dedicated Usage` performance counters via `typeperf` (no native code).
- macOS: the process's resident memory (Apple GPUs share memory with the CPU).

The model store keeps it per model (`measured: {bytes, method, at, ctx, kvCache, ...}`, the largest reading for the
same settings). The Context page then shows "Uses X GB of Y GB GPU memory (measured)"; other settings get the
estimate corrected by measured minus estimated (capped at half the estimate), and automatic tuning plans with the
corrected number. The Models pages show the measured number too.

### GPU numbers beyond NVIDIA

Linux AMD keeps sysfs; NVIDIA keeps nvidia-smi. Windows (any maker): `GPU Adapter Memory` and `GPU Engine (3D)`
counters. macOS: `ioreg` IOAccelerator statistics (in-use memory, utilization). They are sampled in the background
every 4 s. Anything a computer cannot report (temperature on Windows and macOS, Intel use on Linux) shows "not
available", never 0 (`live.unknown`).

### Away from home, without a server (decision 2026-12-20)

No relay on Teknik's server. Two options, on Connections ("Away from home", shared action `remote.status`,
`GET /remote`):

1. **Tailscale** (free private network between your own devices; nothing is opened to the internet). The app finds
   the Tailscale command line (PATH, the macOS app, `C:\Program Files\Tailscale`), reads `tailscale status --json`
   and `tailscale serve status --json`, and shows the address: `https://<name>.ts.net` once `tailscale serve --bg
   <Core port>` is set up (needed for installing Teknik as an app on the phone), or `http://<name>.ts.net:<port>`
   with "Allow devices on my network" on. Teknik never changes Tailscale settings; it shows the one command.
2. **Pair with a Teknik Core on a server** (always reachable; this computer lends it the GPU).

The headless Core's `remote.status` reports the Core it joined (the phone uses that) and Tailscale on the computer.

### Not verified here (needs real hardware)

This server is ARM Linux without a GPU and the Rust shell is built by CI only. Not run for real: the voice and image
servers on any OS (asset names checked against the release listings; downloads, extraction, checksums, npm and the
llama-swap entries tested with local stand-ins), Kokoro's real `npm install` (onnxruntime-node, sharp), the GPU
probes on real NVIDIA/AMD/Intel/Apple/Windows machines (parsers tested on recorded output shapes), and Tailscale.

## Next

Code signing is out (owner declined paid certificates 2026-12-20). Open: try M2 on the owner's PC (Radeon, Linux)
and on Windows/macOS machines; record measured VRAM per model in PLAN.md (G2).
