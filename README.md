# Teknik

**Start here:** [docs/PLAN.md](docs/PLAN.md) (vision, decisions, current state, roadmap) and [docs/contracts.md](docs/contracts.md) (the API).

Open-source AI tools you run with your own AI. One codebase, MIT licensed. Website: https://teknik.sh

## The pieces

| Name | What it is | Where |
|---|---|---|
| **Teknik** | The app you open: chat, Crew, projects, tools. Web (on your own Core, or any Core you have an account on), desktop and Android. | `app/`, `desktop/` |
| **Teknik Core** | What you install on a computer. It is your brain (history, memory, Crew, tools, model routing, API) and runs your models, or it joins another Teknik Core and runs the models for it. Tray app for your computer, Docker for servers, and a headless install (`teknik-core`) for Linux machines without a desktop. | `core/`, `core-app/`, `node/`, `computer/`, `Dockerfile` |
| **Teknik for Chrome / Firefox** | Browser side panel with page context, screenshots and several tabs, a quick ask shortcut, and (paired with your Core) Teknik working in tabs you share with it. | `extension/` |
| **Teknik Code** | Desktop code editor with an AI panel. | `editor/` |
| **Teknik Code CLI** | Terminal coding agent (OpenCode + our plugin), sessions shared with your Core. | `packages/opencode-plugin/`, `computer/code.sh` |
| **Teknik Cloud** | Free, end-to-end encrypted sync (own-AI mode) and Core backups. Run your own or use any server you trust. Backups can also go to a WebDAV folder or a file. | `cloud/`, `packages/cloud-client/` |

```
 Teknik (web, desktop, phone)   Teknik for Chrome   Teknik Code / CLI   your scripts
                     \                 |                 /
                      Teknik Core  (your computer, or a server)
                                   |  WebSocket, opened BY your computer
                      Teknik Core on your PC (joined) -> llama-swap -> llama.cpp  (your GPU)
```

## Work on other computers
- `teknik code --ssh me@server:/srv/app` runs the coding agent on another computer over your own ssh. The AI key
  stays on this computer; the other end gets a one-off token for a tunnel that closes with ssh.
- The desktop app's Code view can open a remote folder over ssh. Files, git, the terminal and language servers run
  there; the AI panel stays in the app.
- From the app (phone too): open the folders a linked computer shares, run a command there, watch and steer a session
  shared with `teknik code --share`, or start a coding session on that computer (off until it is turned on there).

Details: `docs/code-cli.md` and `docs/security.md` (section 5c). Not tried against a real sshd or on a real desktop
yet; the Windows ssh parts have unit tests only.

## Model roles
| Role id | Default model on the computer | What |
|---|---|---|
| `main` (default) | Qwen3-VL-30B-A3B Q4_K_M + mmproj | everyday brain, reads images |
| `coder` | Qwen3-Coder-30B-A3B Q4_K_M | coding |
| `quick` | gpt-oss-20b MXFP4 (`fast` on the computer) | fast replies |

Roles live in `core/default-models.json` (override with `models.json`). The old ids `teknik`,
`teknik-code` and `teknik-fast` still work as aliases. Any raw model name a computer advertises also works.

## Teknik Core on a Linux machine without a desktop
```bash
curl -fsSL https://YOUR-CORE/install/core.sh | bash -s -- --token tn_...   # --models main,coder,fast  --all
```
Installs Mesa Vulkan, llama.cpp (Vulkan build), llama-swap, the models and two systemd user services
(`teknik-llama-swap`, `teknik-core`; an older `teknik-node` service is replaced). The old address
`/install/node.sh` serves the same script. VRAM tuning: `--n-cpu-moe` in `~/.config/teknik/llama-swap.yaml`.

## API (all need `Authorization: Bearer tk_...` except /health and /install)
- OpenAI compatible: `GET /v1/models`, `POST /v1/chat/completions`, `/v1/completions`, `/v1/embeddings`
- Conversations, files, memory, settings, providers, Crew, projects, schedules, voice: see `docs/contracts.md`.
- `GET /api/status` (computers + model availability), `GET /api/me`, `GET /health`

Use from any OpenAI tool: base URL `https://YOUR-CORE/v1`, key `tk_...`, model `main`.

## Admin (on a server Core)
```bash
node bin/teknik.js key create <name>            # API key (shown once)
node bin/teknik.js engine-token create <name>   # computer token (old name: node-token)
node bin/teknik.js password set                 # web sign-in password
```

## Develop
- `npm test` runs every test file one at a time (real Core + a real joined Teknik Core + mock model servers).
- Self-host: `curl -fsSL https://teknik.sh/install/self-host.sh | bash`, or clone this repo and follow `docs/self-host.md`.
- Contributing: `CONTRIBUTING.md`. Security: `SECURITY.md`, `docs/security.md`.
