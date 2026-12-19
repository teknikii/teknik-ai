# Teknik

**Start here:** [docs/PLAN.md](docs/PLAN.md) (vision, decisions, current state, roadmap) and [docs/contracts.md](docs/contracts.md) (the API).

Open-source AI tools you run with your own AI. One codebase, MIT licensed. Website: https://teknik.sh

## The pieces

| Name | What it is | Where |
|---|---|---|
| **Teknik** | The app you open: chat, Crew, projects, tools. Web (chat.teknik.sh or your own Core), desktop and Android. | `app/`, `desktop/` |
| **Teknik Core** | The brain: history, memory, Crew, tools, model routing, API. Runs on your computer (tray app) or on a server (Docker). | `core/`, `core-app/`, `Dockerfile` |
| **Teknik Engine** | Runs the models on a computer with a GPU and connects out to a Core. Built into Teknik Core for your computer; a Linux installer exists for headless machines. | `node/teknik-engine.js`, `home-pc/` |
| **Teknik for Chrome / Firefox** | Browser side panel with page context and screenshots. | `extension/` |
| **Teknik Code** | Desktop code editor with an AI panel. | `editor/` |
| **Teknik Code CLI** | Terminal coding agent (OpenCode + our plugin), sessions shared with your Core. | `packages/opencode-plugin/`, `home-pc/code.sh` |

```
 Teknik (web, desktop, phone)   Teknik for Chrome   Teknik Code / CLI   your scripts
                     \                 |                 /
                      Teknik Core  (your computer, or a server)
                                   |  WebSocket, opened BY the Engine
                      Teknik Engine -> llama-swap -> llama.cpp  (your GPU)
```

## Model roles
| Role id | Default model on the Engine | What |
|---|---|---|
| `main` (default) | Qwen3-VL-30B-A3B Q4_K_M + mmproj | everyday brain, reads images |
| `coder` | Qwen3-Coder-30B-A3B Q4_K_M | coding |
| `quick` | gpt-oss-20b MXFP4 (`fast` on the Engine) | fast replies |

Roles live in `core/default-models.json` (override with `models.json`). The old ids `teknik`,
`teknik-code` and `teknik-fast` still work as aliases. Any raw model name an Engine advertises also works.

## Teknik Engine on a headless Linux machine
```bash
curl -fsSL https://YOUR-CORE/install/engine.sh | bash -s -- --token tn_...   # --models main,coder,fast  --all
```
Installs Mesa Vulkan, llama.cpp (Vulkan build), llama-swap, the models and two systemd user services
(`teknik-llama-swap`, `teknik-engine`; an older `teknik-node` service is replaced). The old address
`/install/node.sh` serves the same script. VRAM tuning: `--n-cpu-moe` in `~/.config/teknik/llama-swap.yaml`.

## API (all need `Authorization: Bearer tk_...` except /health and /install)
- OpenAI compatible: `GET /v1/models`, `POST /v1/chat/completions`, `/v1/completions`, `/v1/embeddings`
- Conversations, files, memory, settings, providers, Crew, projects, schedules, voice: see `docs/contracts.md`.
- `GET /api/status` (Engines + model availability), `GET /api/me`, `GET /health`

Use from any OpenAI tool: base URL `https://YOUR-CORE/v1`, key `tk_...`, model `main`.

## Admin (on a server Core)
```bash
node bin/teknik.js key create <name>            # API key (shown once)
node bin/teknik.js engine-token create <name>   # Teknik Engine token (old name: node-token)
node bin/teknik.js password set                 # web sign-in password
```

## Develop
- `npm test` runs every test file one at a time (real Core + real Engine + mock model servers).
- Self-host: `curl -fsSL https://teknik.sh/install/self-host.sh | bash` (see `docs/self-host.md`).
- Contributing: `CONTRIBUTING.md`. Security: `SECURITY.md`, `docs/security.md`.
