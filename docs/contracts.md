# Teknik AI contracts (v0.3)

The single source of truth that the core, the app, the Chrome extension and teknik-node all build against.
Base URL in production: `https://ai.teknik.sh`. All JSON. Errors are `{error:{message,type,code}}`.

## 1. Auth

Two ways to authenticate, both accepted on every non-public route:

- **API key**: `Authorization: Bearer tk_...` (CLI, Chrome extension, scripts). CORS is open for these.
- **Session cookie** (the web app): `tk_session`, httpOnly, Secure, SameSite=Lax, 30 days.
  Every non-GET request made with the cookie MUST send header `x-teknik-app: 1` (CSRF guard), or it gets 403.

| Method | Path | Body | Result |
|---|---|---|---|
| POST | `/api/auth/login` | `{password}` | sets cookie, `{user:{name}}` ; 401 on bad password; 429 after 10 fails / 15 min per IP |
| POST | `/api/auth/logout` | | clears cookie, `{ok:true}` |
| GET | `/api/me` | | `{user, via:'session'|'key'}` |
| GET | `/api/keys` | | `{data:[{id,name,prefix,created_at,last_used_at}]}` (not revoked) |
| POST | `/api/keys` | `{name}` | `{id,name,key:'tk_...'}` (full key shown once) |
| DELETE | `/api/keys/:id` | | `{revoked:true}` |

Owner password is set on the server: `node bin/teknik.js password set` (single user "owner" for now).

## 2. Status and models

`GET /api/status` ->
```json
{ "version":"0.2.0", "default_model":"teknik",
  "nodes":[{"name":"home-pc","version":"0.2.0","models":["main","fast","whisper","tts","image"],
            "capabilities":{"tools":["pc_shell","pc_read_file","pc_write_file","pc_list_dir"],
                            "workspace":"/home/u/TeknikWork","sandbox":"bwrap"|"none"},
            "connected_at":"...","busy":0}],
  "models":[{"id":"teknik","available":true,"description":"..."}],
  "features":{"voice_in":bool,"voice_out":bool,"images":bool,"pc_tools":bool,"web_search":bool} }
```
`GET /v1/models` is OpenAI-shaped (aliases + raw node models, each with `available`).

Model aliases: `teknik` (main, vision), `teknik-code`, `teknik-fast`.
Service models a node may advertise: `whisper` (speech to text), `tts` (text to speech), `image` (image generation).

## 3. Files

| Method | Path | Notes |
|---|---|---|
| POST | `/api/files?name=photo.png` | raw body, `content-type` = file mime. Max 25 MB. -> `{id, name, mime, size, url:'/api/files/<id>'}` |
| GET | `/api/files/:id` | the bytes (auth required; the app uses the cookie so `<img src>` works) |

In message content, images are OpenAI content parts. To reference an upload use
`{"type":"image_url","image_url":{"url":"/api/files/<id>"}}`. Data URLs also work. The core inlines
`/api/files/` images as data URLs before sending to the model.

## 4. Conversations

Conversation object:
```json
{ "id":"uuid","title":"..","model":"teknik","system_prompt":null,"source":"app|cli|chrome|schedule|api",
  "mode":"chat"|"cowork","tools":["web_search","fetch_url","remember","recall","generate_image"],
  "created_at":"..","updated_at":".." }
```
| Method | Path | Body |
|---|---|---|
| GET | `/api/conversations?limit=50&before=<updated_at>&q=<search>` | |
| POST | `/api/conversations` | `{title?, model?, system_prompt?, source?, mode?, tools?}` |
| GET | `/api/conversations/:id` | -> conversation + `messages[]` |
| PATCH | `/api/conversations/:id` | `{title?, model?, system_prompt?, mode?, tools?}` |
| DELETE | `/api/conversations/:id` | |
| POST | `/api/conversations/:id/messages` | `{content, model?, stream?=true, options?}` |
| POST | `/api/conversations/:id/approvals` | `{call_id, approve:bool}` |

Defaults: `mode:'chat'` gets tools `web_search, fetch_url, remember, recall, generate_image`;
`mode:'cowork'` adds `pc_shell, pc_read_file, pc_write_file, pc_list_dir`.
Tools whose backend is missing (no node, no image model, no search) are silently left out of the request.

Message object (as returned in `messages[]`):
```json
{ "id":12,"role":"user|assistant|tool","content": "text" | [parts],
  "reasoning":null,"tool_calls":[{"id":"call_1","name":"web_search","arguments":{...}}] | null,
  "tool_call_id":null,"name":null,"ok":null,"model":"main","usage":{...},"partial":false,"created_at":".." }
```
For `role:'tool'` messages: `content` is the result text, `tool_call_id` and `name` are set,
and if the tool produced an image, `content` is `[{"type":"text","text":".."},{"type":"image_url","image_url":{"url":"/api/files/<id>"}}]`.

### Streaming send (SSE, `stream` true)
Events, in order (`event: <name>\ndata: <json>`):
- `start` `{conversation_id, user_message_id, model, via}`
- `reasoning` `{text}` (0..n)
- `delta` `{text}` (0..n)
- `tool_call` `{call_id, name, arguments, needs_approval}`  (model asked for a tool)
- `approval_required` `{call_id, name, arguments}` -> client must POST `/approvals`. The stream waits up to 10 min, then treats it as denied.
- `tool_result` `{call_id, name, ok, result, file?:{id,url,mime}}` (result is text, truncated to 4000 chars for the event)
- after tool results the model is called again: more `reasoning`/`delta`/`tool_call` events follow (max 8 rounds)
- `done` `{message_id, content, usage, partial:false, model, via}` (message_id = final assistant message)
- `error` `{message}` (stream ends)

Approval policy: `pc_shell`, `pc_write_file` always need approval unless the owner turned on auto-approve
for that tool (`PATCH /api/settings {auto_approve:["pc_shell"]}`). Read-only tools never need approval.

Non-stream send returns `{message_id, content, reasoning, usage, partial, model, via, tool_events:[...]}`;
tools needing approval are denied in non-stream mode.

## 5. Tools (what the model sees)

| Name | Runs on | Args | Result |
|---|---|---|---|
| `web_search` | core (SearXNG) | `{query}` | top results: title, url, snippet |
| `fetch_url` | core | `{url}` | readable page text (public internet only, private IPs blocked) |
| `remember` | core | `{text}` | saves a long-term memory |
| `recall` | core | `{query}` | matching memories |
| `generate_image` | node, model `image` | `{prompt, size?}` | saved file, shown inline |
| `pc_shell` | node | `{command, timeout_s?}` | stdout/stderr/exit code, cwd = workspace |
| `pc_read_file` | node | `{path}` | file text (path relative to workspace) |
| `pc_write_file` | node | `{path, content}` | ok + bytes |
| `pc_list_dir` | node | `{path?}` | entries |

## 6. Memory and settings

| Method | Path | Body |
|---|---|---|
| GET | `/api/memories?q=` | -> `{data:[{id,text,created_at}]}` |
| POST | `/api/memories` | `{text}` |
| DELETE | `/api/memories/:id` | |
| GET | `/api/settings` | -> `{instructions:"", auto_approve:[], default_model:"teknik"}` |
| PATCH | `/api/settings` | any of the above |

`instructions` (the owner's custom instructions) and all memories are added to every conversation's system prompt.

## 7. Schedules

| Method | Path | Body |
|---|---|---|
| GET | `/api/schedules` | -> `{data:[{id,name,cron,prompt,model,enabled,conversation_id,last_run_at,last_status,next_run_at}]}` |
| POST | `/api/schedules` | `{name, cron, prompt, model?, enabled?}` (5-field cron, UTC) |
| PATCH | `/api/schedules/:id` | any field |
| DELETE | `/api/schedules/:id` | |
| POST | `/api/schedules/:id/run` | run now |

Each schedule posts into its own conversation (`source:'schedule'`). Tools needing approval are denied in scheduled runs.

## 8. Voice

| Method | Path | Body | Result |
|---|---|---|---|
| POST | `/api/audio/transcribe` | raw body `audio/wav` (16 kHz mono preferred; the app encodes WAV itself) | `{text}` |
| POST | `/api/audio/speech` | `{text, voice?}` | `audio/mpeg` or `audio/wav` bytes |

503 with type `backend_offline` / `model_not_available` when no node serves `whisper` / `tts`.

## 9. Install endpoints (public)

- `GET /install/node.sh` home PC installer (models, voice, images, tools)
- `GET /install/code.sh` Teknik Code (terminal agent) installer
- `GET /install/files/:name` files the installers fetch (`teknik-node.js`, `package.json`)
- `GET /install/teknik-chrome.zip` the Chrome extension (load unpacked)

## 10. Node protocol (core <-> teknik-node, WebSocket `/node/connect`, `Authorization: Bearer tn_...`)

JSON text frames.

node -> core:
- `{t:'hello', name, version, models:[...], capabilities:{tools:[...], workspace, sandbox}}`
- `{t:'models', models:[...]}` (every 30 s)
- HTTP proxy replies: `{t:'head',id,status,headers}` `{t:'chunk',id,data(base64)}` `{t:'end',id}` `{t:'error',id,message}`
- Tool replies: `{t:'tool_result', id, ok:bool, result:string, error?:string}`

core -> node:
- `{t:'req', id, method, path, headers, body(base64|null)}` ; `{t:'cancel', id}`
  Allowed paths on the node: `/v1/chat/completions`, `/v1/completions`, `/v1/embeddings`, `/v1/models`,
  `/v1/audio/transcriptions`, `/v1/audio/speech`, `/v1/images/generations`. Headers may include `content-type`
  (multipart for transcriptions) and must be forwarded.
- `{t:'tool', id, name, args}` (only names listed in the node's capabilities.tools). Result must arrive within
  `timeout_s` (default 120, max 600) plus 10 s, or the core reports a timeout.

Node tool rules: paths are relative to the workspace (default `~/TeknikWork`); any path resolving outside it is
refused. `pc_shell` runs `bash -lc <command>` with cwd = workspace, inside bubblewrap when available
(whole filesystem read-only, workspace read-write, /tmp private, network allowed), output capped at 100 KB.

## 11. Providers: bring your own AI (v0.3)

Any OpenAI-compatible endpoint or Anthropic, saved on the Core per user. API keys are encrypted at rest
(AES-256-GCM, key `TEKNIK_SECRET_KEY` in `.env`) and are write-only: responses carry only `has_key` and `key_last4`.
All provider code (streaming, tools, images, Anthropic translation) is the shared package `packages/providers`.

Provider object:
```json
{ "id":"1","name":"OpenRouter","slug":"openrouter","kind":"openai"|"anthropic","preset":"openrouter",
  "base_url":"https://openrouter.ai/api/v1","has_key":true,"key_last4":"a1b2","default_model":"qwen/qwen3-coder",
  "thinking":false,"enabled":true,"models":["..."],"created_at":"..","updated_at":".." }
```
| Method | Path | Body | Result |
|---|---|---|---|
| GET | `/api/providers` | | `{data:[provider], presets:[{id,name,kind,baseUrl,needsKey,local,help}]}` |
| POST | `/api/providers` | `{name, kind, base_url, api_key?, default_model?, preset?, thinking?, enabled?, models?}` | provider (201) |
| GET | `/api/providers/:id` | | provider |
| PATCH | `/api/providers/:id` | any field; `api_key` replaces the key, `api_key:""` removes it, absent keeps it | provider |
| DELETE | `/api/providers/:id` | | `{deleted:true}` |
| POST | `/api/providers/test` | `{kind, base_url, api_key?}` or `{id, api_key?, base_url?}` (uses the saved key) | `{ok:true, models}` or `{ok:false, error, type, status}` |
| POST | `/api/providers/:id/models` | | refreshes and stores the model list; `{ok, models}` |

Settings gain `aliases`: `PATCH /api/settings {aliases:{teknik:{provider_id, model} | null, "teknik-code":..., "teknik-fast":...}}`.

**Routing** (`/v1/*`, conversations, schedules, tools):
1. A connected node that serves the model (aliases resolve to `main`, `coder`, `fast`) always wins: the home PC first.
2. An alias with no node goes to its `settings.aliases` mapping, else to the first enabled provider that has a `default_model`.
3. `"<provider-slug>:<model>"` goes straight to that provider (`/v1/models` lists these ids).
4. Then config `TEKNIK_DIRECT_BACKENDS`. Nothing left: 503 `backend_offline` / `model_not_available`.

OpenAI-compatible providers get the request as is (with their key). Anthropic providers only serve
`/v1/chat/completions`; Core translates the request (system, tools, tool results, images) and the answer back to the
OpenAI shape, streaming (`chat.completion.chunk`, `data: [DONE]`) or not (`chat.completion`). Other paths return 400.
`/api/status` adds `providers:[{id,name,slug,kind,enabled,default_model}]`; each model gains `provider`, `via`, `group`.
