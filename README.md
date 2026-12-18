# Teknik AI

**Start here:** [docs/PLAN.md](docs/PLAN.md) (vision, decisions, current state, roadmap) and [docs/contracts.md](docs/contracts.md) (the API).

One core, many apps. Teknik Core runs on the cloud server (`https://ai.teknik.sh`) and owns
history, model routing and (later) tools, memory and permissions. The home PC (RX 6900 XT)
does the thinking: `teknik-node` on the PC dials OUT to the core, so the PC needs no open ports.

```
 Teknik App   Teknik Code   Teknik for Chrome     (apps: later steps)
        \          |          /
         Teknik Core  (this repo, cloud server, 127.0.0.1:3420 behind nginx)
                   |  WebSocket, PC dials out
         teknik-node -> llama-swap -> llama.cpp (Vulkan)   (home PC)
```

## Models (aliases)
| Name | Runs on the PC as | What |
|---|---|---|
| `teknik` (default) | `main`: Qwen3-VL-30B-A3B Q4_K_M + mmproj | text + images |
| `teknik-code` | `coder`: Qwen3-Coder-30B-A3B Q4_K_M | coding agent |
| `teknik-fast` | `fast`: gpt-oss-20b MXFP4 | quick replies |

Aliases live in `core/default-models.json` (override with `models.json`). Any raw model name a
node advertises also works.

## Home PC install
```bash
curl -fsSL https://ai.teknik.sh/install/node.sh | bash -s -- --token tn_...   # --models main,coder,fast
```
Installs Mesa Vulkan, llama.cpp (Vulkan build), llama-swap, the models, teknik-node, and two
systemd user services (`teknik-llama-swap`, `teknik-node`). VRAM tuning: `--n-cpu-moe` in
`~/.config/teknik/llama-swap.yaml`.

## API (all need `Authorization: Bearer tk_...` except /health and /install)
- OpenAI compatible: `GET /v1/models`, `POST /v1/chat/completions`, `/v1/completions`, `/v1/embeddings`
- Conversations: `GET/POST /api/conversations`, `GET/PATCH/DELETE /api/conversations/:id`,
  `POST /api/conversations/:id/messages` `{content, model?, stream?, options?}`
  streams SSE events `start`, `reasoning`, `delta`, `done` | `error`. Cancelling the request stops
  generation on the PC and saves the partial reply.
- `GET /api/status` (nodes + model availability), `GET /api/me`, `GET /health`

Use from any OpenAI tool: base URL `https://ai.teknik.sh/v1`, key `tk_...`, model `teknik`.

## Admin (on the server)
```bash
node bin/teknik.js key create <name>          # app/CLI key (shown once)
node bin/teknik.js node-token create <name>   # for a PC
node bin/teknik.js key list | key revoke <id> | node-token list | node-token revoke <id>
```
Current keys: `secrets/keys.env` (gitignored, 600).

## Ops
- Service: `teknik-ai.service` (`deploy/`), logs `journalctl -u teknik-ai -f`
- nginx: `/etc/nginx/sites-available/ai.teknik.sh` (certbot TLS)
- DB: Postgres `teknik_ai` (tests use `teknik_ai_test`, wiped each run)
- Tests: `npm test` (real core + real teknik-node + mock model server)

## Roadmap
1. Core v1 (done)  2. Teknik App (web/desktop/phone)  3. Tools + permissions  4. Teknik Code (OpenCode fork)
5. Cowork mode  6. Chrome extension  7. Voice, images, scheduler, memory
