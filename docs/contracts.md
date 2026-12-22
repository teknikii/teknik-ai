# Teknik AI contracts (v0.3)

The single source of truth that Teknik Core, Teknik (the app), the Chrome extension and Teknik Core on the computer all build against.

**Names (2026-12-19).** User-facing names changed; wire identifiers did not:
- *Teknik Core (headless)* = what this contract calls a **node** (`/node/connect`, `tn_` tokens, `nodes` in `/api/status`;
  `engines` is the same list). `node/teknik-engine.js` is the entry (`teknik-node.js` remains as an alias).
- *Hands-on mode* = conversation `mode: "cowork"`. Clients may also send `"hands-on"` on create/patch; it is stored and
  returned as `"cowork"`, so old clients and data keep working.
- Model roles `main`, `coder`, `quick`; the old ids `teknik`, `teknik-code`, `teknik-fast` remain accepted aliases
  (marked `deprecated: true` in `/v1/models`, with `role` pointing at the new id). `quick` resolves to the computer's `fast`.
Base URL: wherever the owner runs Core (`http://127.0.0.1:3420` by default). All JSON. Errors are `{error:{message,type,code}}`.

**Core's public address.** `TEKNIK_PUBLIC_URL` sets the address Core hands out (pairing codes, installer scripts, OAuth
callbacks, the TOTP issuer, the WebAuthn origin). It is optional: without it Core uses the address each request came
in on (its `Host` header; `X-Forwarded-Proto` and `X-Forwarded-Host` only from a proxy on 127.0.0.1/::1 or an address
in `TEKNIK_TRUSTED_PROXIES`), and outside a request the last address seen, else `http://<TEKNIK_HOST>:<TEKNIK_PORT>`.
Nothing in Core, the apps or Teknik Core on a computer has a hosted server built in.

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
  "nodes":[{"name":"my-computer","version":"0.2.0","models":["main","fast","whisper","tts","image"],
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
{ "id":"uuid","title":"..","model":"teknik","system_prompt":null,"source":"app|cli|editor|chrome|schedule|api",
  "mode":"chat"|"cowork","tools":["web_search","fetch_url","remember","recall","generate_image"],
  "meta":{"folder":"/home/u/src/site"},
  "created_at":"..","updated_at":".." }
```
`source: "editor"` (the Code view) and `meta` (only key so far: `folder`) are defined in section 27.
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
`mode:'cowork'` (Hands-on mode; `'hands-on'` accepted on input) adds `pc_shell, pc_read_file, pc_write_file, pc_list_dir`.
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
- `error` `{message}` (stream ends). When a model on a computer or on this Core stops (llama-server or llama-swap
  failing: exited early, timed out, refused the connection, ran out of memory, model file not found), `message` is
  plain words ("The model on <computer> stopped while loading." plus the likely next step) and the event adds
  `detail` (the raw text), `computer` (its name), `local` (true when that computer is this Core's own) and `reason`
  (`stopped`, `timeout`, `refused`, `memory` or `missing`; `core/backend-errors.js`). The non-stream answer carries
  the same fields in `error` (type `model_failed`). The app shows the raw text on a details line, and a Logs button
  (This computer > Logs) when the computer is the one the app runs on; otherwise it says where to look.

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
| PATCH | `/api/memories/:id` | `{text}` -> `{id,text,created_at}` (404 if not yours, 400 if empty) |
| DELETE | `/api/memories/:id` | |
| GET | `/api/memories/overview` | -> `{memories:[...], projects:[{id,name,instructions}], crew:[{id,name,notes:[]}]}`: everything Teknik remembers (projects with instructions, Crew members with notes) |
| GET | `/api/settings` | -> `{instructions:"", auto_approve:[], default_model:"main", aliases:{}, history:{recent:0, summarize:false}}` |
| PATCH | `/api/settings` | any of the above; `history:{recent, summarize}` |

`instructions` (the owner's custom instructions) and all memories are added to every conversation's system prompt.

**Chat history policy** (`history`, Phase 15). `recent`: how many of the newest messages are sent word for word
(0 = all, else 4 to 10000). The cut always falls on a user message, so a tool call and its result are never split.
Older messages are left out, or, with `summarize: true` (opt-in), replaced by a rolling summary the Quick model
(`quick`) writes: one per conversation in `conversation_summaries` (migration 014: `conversation_id`,
`upto_message_id`, `summary`, `model`, `updated_at`), extended only with the messages after `upto_message_id` when
the cut moves. The summary goes into the system prompt ("Summary of the earlier part of this chat"). Tool calls that
need approval (`pc_shell`, `pc_write_file`) and their results are never summarized: they stay word for word, in
order, before the recent part. If the Quick model fails, the turn goes on without a summary and nothing is cached.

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

- `GET /install/core.sh` Teknik Core (headless) installer for Linux (models, voice, images, tools); `GET /install/node.sh` is the old address, same script
- `GET /install/code.sh` Teknik Code CLI (terminal agent) installer
- `GET /install/files/:name` files the installers fetch (`teknik-engine.js`, `teknik-node.js` (alias), `package.json`)
- `GET /install/teknik-chrome.zip` the Chrome extension (load unpacked)

The scripts are served with this Core's address filled in (`__TEKNIK_CORE_URL__`, see "Core's public address" above).

## 10. Node protocol (Core <-> Teknik Core (headless), WebSocket `/node/connect`, `Authorization: Bearer tn_...`)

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

**Remote plan additions (2026-12-20, `docs/plans/remote.md`).** All optional: a Core never sends a frame the node did
not announce, and a node ignores frames it does not know.
- `hello.capabilities` gains `files: bool` (true only when `tools` is non-empty and the node implements section 34),
  `roots: [{id, label, write: bool}]` (section 34; `workspace` first) and
  `sessions: {on: bool, opencode: '2.6.4'|null, teknik: '<version>'|null}` (section 36). A node without these keys is
  treated as `files:false`, `roots:[]`, `sessions:{on:false}`.
- The node's connection identifies its owner: `node_tokens.user_id` (section 31). Frames are unchanged by this.
- core -> node `{t:'files', id, op, args}`; node -> core `{t:'files_result', id, ok, result, error?, code?}`
  (section 34). Same timeout rule as tool frames, with the op's `timeout_s` for `run`, else 30 s.
- core -> node `{t:'session_start', id, cwd, core, key, prompt|null, instructions, mode:'full'}` and `{t:'session_stop', id}`;
  node -> core `{t:'session_started', id, live_id}` and `{t:'session_failed', id, message, code}` and
  `{t:'session_ended', id, code|null}` (section 36).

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

Settings gain `aliases`: `PATCH /api/settings {aliases:{main:{provider_id, model} | null, coder:..., quick:...}}`. Old names (`teknik`, `teknik-code`, `teknik-fast`) are accepted and saved under the role id; `GET /api/settings` returns role ids, and `default_model` reads old ids as roles.

**Routing** (`/v1/*`, conversations, schedules, tools):
1. A connected node (Teknik Core (headless)) that serves the model (roles resolve to the computer models `main`, `coder`, `fast`) always wins.
2. An alias with no node goes to its `settings.aliases` mapping, else to the first enabled provider that has a `default_model`.
3. `"<provider-slug>:<model>"` goes straight to that provider (`/v1/models` lists these ids).
4. Then config `TEKNIK_DIRECT_BACKENDS`. Nothing left: 503 `backend_offline` / `model_not_available`.

OpenAI-compatible providers get the request as is (with their key). Anthropic providers only serve
`/v1/chat/completions`; Core translates the request (system, tools, tool results, images) and the answer back to the
OpenAI shape, streaming (`chat.completion.chunk`, `data: [DONE]`) or not (`chat.completion`). Other paths return 400.
`/api/status` adds `providers:[{id,name,slug,kind,enabled,default_model}]`; each model gains `provider`, `via`, `group`.

## 12. Projects, MCP servers and plugins (Phase 4)

### 12.1 Projects
Chats grouped with shared instructions and files. Every chat in a project gets, in its system prompt (after the
owner's instructions and memories): the project name, its instructions, and the text of its text files and PDFs
(as text, via `pdftotext`), up to 60,000 characters in total and 30,000 per file. Image files are listed by name
(the app can attach them to a message). Other files are listed as "not shown".

| Method | Path | Body | Result |
|---|---|---|---|
| GET | `/api/projects` | | `{data:[{id,name,instructions,chat_count,file_count,created_at,updated_at}]}` newest first |
| POST | `/api/projects` | `{name, instructions?}` | project with `files:[]`, `conversations:[]` |
| GET | `/api/projects/:id` | | project + `files:[{id,name,mime,size,url,kind:'text'\|'image'\|'other'}]` + `conversations:[{id,title,model,source,mode,updated_at}]` |
| PATCH | `/api/projects/:id` | `{name?, instructions?}` | project |
| DELETE | `/api/projects/:id` | | `{deleted:true}`. Its chats are kept with `project_id: null`. |
| POST | `/api/projects/:id/files` | `{file_id}` (an id from `POST /api/files`) | `{files}` |
| DELETE | `/api/projects/:id/files/:fileId` | | `{files}` |

Conversations gain `project_id` (uuid or null): `POST /api/conversations {project_id}`, `PATCH {project_id}` (null
moves it out), and `GET /api/conversations?project_id=<uuid>|none`. Every conversation object includes `project_id`.
Another user's project id answers 404. Local mode (the app with no Core) answers the same paths from IndexedDB;
its `POST /api/projects/:id/files` takes `{file_id, file}` where `file` is the object `uploadFile` returned.

### 12.2 MCP servers
The owner connects Model Context Protocol servers; their tools join the tool loop as `mcp__<slug>__<tool>`
(sanitized to `[a-zA-Z0-9_-]`, max 64 chars). Transports:
- `http`: Streamable HTTP (JSON-RPC POSTs, replies as JSON or SSE, `Mcp-Session-Id` kept). Runs from the Core.
- `stdio`: a command started **on the owner's computer** by its Teknik Core (headless) (in the workspace folder, no shell). Never on the
  Core server. Offered only while a node with `capabilities.mcp: true` is connected.

Header values (`http`) and env values (`stdio`) are encrypted at rest with `TEKNIK_SECRET_KEY`; responses only carry
their names. Every MCP tool needs approval unless the owner sets `auto` for it. Results: text parts joined, the first
image saved as a file (`file` on the tool event), capped at 100 KB. Tool calls time out after 120 s.

| Method | Path | Body | Result |
|---|---|---|---|
| GET | `/api/mcp/servers` | | `{data:[server]}` |
| POST | `/api/mcp/servers` | `{name, transport:'http', url, headers?}` or `{name, transport:'stdio', command, args?, env?}` | server (it connects once and lists tools; `last_error` says why if it could not) |
| PATCH | `/api/mcp/servers/:id` | any of the above, `enabled`, `tools:{<tool>:{enabled?, auto?}}` | server |
| DELETE | `/api/mcp/servers/:id` | | `{deleted:true}` (stops a stdio process on the computer) |
| POST | `/api/mcp/servers/:id/refresh` | | server, reconnected, tools re-listed |

Server object: `{id, name, slug, transport, url, header_names, command, args, env_names, enabled, plugin_id,
tools:[{name, description, read_only, enabled, auto}], last_error, refreshed_at, connected}`.

The `tool_call` SSE event for MCP and plugin tools carries `source: {kind:'mcp', server, tool}` or
`{kind:'plugin', plugin, tool}`.

### 12.3 Plugins
A `teknik-plugin.json` manifest (format in `docs/plugins.md`) adds tools (`plugin__<id>__<tool>`), quick prompts
and settings, or points at an MCP server. Installed from a URL or from a folder on the Core server.
Plugin tools need approval unless the manifest marks them `read_only` or the owner sets `auto`.
Plugin settings are encrypted at rest; secret ones are never returned.

| Method | Path | Body | Result |
|---|---|---|---|
| GET | `/api/plugins` | | `{data:[plugin]}` |
| POST | `/api/plugins` | `{url}` (a manifest or its folder URL) or `{path}` (a folder on the server) | plugin; the same `id` again upgrades it and keeps its settings |
| PATCH | `/api/plugins/:id` | `{enabled?, settings?:{key:value\|null}, tools?:{<tool>:{enabled?, auto?}}}` | plugin |
| DELETE | `/api/plugins/:id` | | `{deleted:true}` (removes its MCP server too) |
| GET | `/api/plugins/prompts` | | `{data:[{plugin, plugin_name, name, title, description, prompt}]}` from enabled plugins |

Plugin object: `{id, slug, name, version, description, enabled, source, base_url, settings:[{key,label,type,secret,
required,default,help,has_value,value?}], prompts, tools:[{name,description,read_only,enabled,auto}], mcp_server_id}`.

### 12.4 Node protocol additions (stdio MCP)
core -> node: `{t:'mcp_start', id, command, args, env}`, `{t:'mcp_msg', id, data}` (one JSON-RPC message as a string),
`{t:'mcp_stop', id}`. node -> core: `{t:'mcp_msg', id, data}` (one line of the server's stdout),
`{t:'mcp_exit', id, code, stderr?, error?}`. The node advertises `capabilities.mcp: true` unless its config has
`"mcp": false` (or `TEKNIK_MCP=0`). When the link drops the node stops every MCP process; Core starts them again on
next use.

## 13. Two-step sign-in (2FA)

Web sessions only; API keys (`Bearer tk_...`) are never asked for a second factor. Factors: an authenticator app
(TOTP, RFC 6238, SHA1, 6 digits, 30 s, one step of drift each way, each code works once) and passkeys (WebAuthn,
ES256 or RS256, attestation `none`, origin must be `TEKNIK_PUBLIC_URL` or one of `TEKNIK_WEBAUTHN_ORIGINS`, rpId =
its hostname or `TEKNIK_WEBAUTHN_RP_ID`, the sign counter must grow). Turning on the first factor creates 10
one-time recovery codes (shown once, stored hashed) and signs out every other session. Secrets are encrypted with
`TEKNIK_SECRET_KEY`.

**Sign in**

| Method | Path | Body | Result |
|---|---|---|---|
| POST | `/api/auth/login` | `{password}` | no 2FA: session cookie + `{user}`; with 2FA: `{needs_2fa:true, ticket, methods:['totp','passkey','recovery_code']}` and no cookie |
| POST | `/api/auth/2fa` | `{ticket, code}` or `{ticket, recovery_code}` | session cookie + `{user, used_recovery_code, recovery_codes_left}` |
| POST | `/api/auth/2fa/passkey/options` | `{ticket}` | WebAuthn request options (base64url fields) |
| POST | `/api/auth/2fa/passkey` | `{ticket, credential:{id, rawId, response:{clientDataJSON, authenticatorData, signature, userHandle}}}` | session cookie + `{user}` |

Tickets live 5 minutes, work once, and die after 5 wrong tries. 10 wrong second factors in 15 minutes lock the
account for the rest of that window (429). Errors carry `type`: `ticket_expired`, `bad_code`, `bad_passkey`, `rate_limited`.

**Manage** (session cookie required; an API key gets 403)

| Method | Path | Body | Result |
|---|---|---|---|
| GET | `/api/security` | | `{two_factor, totp:{enabled, enabled_at}, recovery_codes_left, passkeys:[{id,name,created_at,last_used_at}], sessions:[{id,current,created_at,last_seen_at,user_agent}], webauthn:{rp_id}}` |
| POST | `/api/security/totp/setup` | `{password}` | `{secret, uri}` (otpauth:// URI for a QR code) |
| POST | `/api/security/totp/confirm` | `{code}` | `{enabled:true, recovery_codes:[...] or null}` |
| POST | `/api/security/totp/disable` | `{password, code or recovery_code}` | `{disabled:true}` |
| POST | `/api/security/recovery-codes` | `{password, code?}` (code needed when TOTP is on) | `{recovery_codes:[...]}` (replaces the old ones) |
| POST | `/api/security/passkeys/options` | `{password}` | WebAuthn creation options |
| POST | `/api/security/passkeys` | `{name, credential:{id, rawId, response:{clientDataJSON, attestationObject, transports?}}}` | `{passkey, recovery_codes or null}` |
| DELETE | `/api/security/passkeys/:id` | `{password}` | `{deleted:true}` |
| DELETE | `/api/security/sessions/:id` | | `{revoked:true, current}` |

Removing the last factor turns 2FA off and deletes the recovery codes. Locked out? On the server:
`node bin/teknik.js 2fa status` and `node bin/teknik.js 2fa disable [--user owner]`.

## 14. Teknik Code CLI: OpenCode sessions in Core

Used by the Teknik plugin for OpenCode (`packages/opencode-plugin`). Conversations and messages gain a nullable
`external_id` (unique per user, and per conversation for messages). Terminal conversations have `source: "cli"`.

| Method | Path | Body | Result |
|---|---|---|---|
| PUT | `/api/conversations/external/:external_id` | `{title?, model?}` | finds the conversation linked to this id (200) or creates one with `source:"cli"` (201). A `title` renames terminal conversations; app conversations only get one if they have none. |
| PUT | `/api/conversations/external/:external_id` | `{conversation_id}` | links an existing conversation to this id (continue an app conversation in the terminal; the newest link wins). 409 if the id is already linked to a different conversation. |
| GET | `/api/conversations/external/:external_id[?messages=1]` | | the conversation; with `messages=1`, its last 200 user/assistant messages including `external_id` |
| POST | `/api/conversations/:id/import` | `{messages:[{external_id?, role:'user'\|'assistant'\|'tool', content, reasoning?, tool_calls?:[{id,name,arguments}], tool_call_id?, name?, ok?, model?, usage?}]}` | `{imported, ids}`. Saves without calling the model, max 200 per call, one transaction. Same `external_id` again updates that message instead of adding one. `tool` messages need `tool_call_id`. Sets the title from the first user message when the conversation has none. |
| POST | `/api/tools/:name/run` | `{args}` | `{ok, result, file?}` for `web_search`, `fetch_url`, `remember`, `recall`, `generate_image` only. PC tools and anything needing approval: 403. Unavailable (e.g. search down, no image model): 503. Same SSRF guard and limits as the tool loop. |

External id formats the plugin uses: conversation `opencode:<sessionID>`; messages `oc:<sessionID>:<inboxID>` (prompt),
`oc:<sessionID>:<assistantMessageID>` (assistant step), `oc:<sessionID>:<assistantMessageID>:<callID>` (tool result).

## 15. Teknik Crew (Phase 11)

Persistent named AI members. Core mode only (hidden in local mode). Details and design notes: `docs/crew.md`.

Member object: `{id, name, role, personality, face, model, tools:[...], notes:[...], always_allow:[...], template, enabled, status:'idle'|'working'|'waiting'}`.
`tools` are tool names; a trailing `*` allows a family (`mail_*`, `cal_*`, `mcp__github__*`). `face` is one of `GET /api/crew`'s `faces`.

| Method | Path | Body | Result |
|---|---|---|---|
| GET | `/api/crew` | | `{members, room_id, waiting_approvals, faces, templates, routine_templates}` |
| POST | `/api/crew/members` | `{template?}` and/or `{name, role, personality, face, model, tools}` | member (409 duplicate name, any case) |
| GET | `/api/crew/members/:id` | | member + `{thread_id, routines, available_tools}` |
| PATCH | `/api/crew/members/:id` | any member field (`notes` max 20 x 300 chars) | member |
| DELETE | `/api/crew/members/:id` | | `{deleted}` (thread, routines go too) |
| POST | `/api/crew/members/:id/trigger` | `{type?='webhook', summary, data?}` | 202 `{ran, routines:[{id, ok, status}], reason?}` |
| GET | `/api/crew/room` | | `{id}` (creates the room conversation on first use) |
| GET | `/api/crew/conversations/:id` | | crew thread/room with `messages[]` incl. `crew_id` (who spoke) |
| GET/POST | `/api/crew/routines` | `{member_id, name, kind:'schedule'\|'watch', when?, tz?, watch?:[types], prompt, template?, options?:{topics}}` | routine |
| PATCH/DELETE | `/api/crew/routines/:id` | any field | routine / `{deleted}` |
| POST | `/api/crew/routines/:id/run` | | 202 `{started}` (result lands in the member's thread) |
| GET | `/api/crew/tasks?status=` | | `{data:[task + member_name, member_face]}` (waiting first) |
| POST | `/api/crew/tasks` | `{title, detail?, member_id?}` | task (`created_by:'owner'`) |
| PATCH | `/api/crew/tasks/:id` | `{title?, detail?, status?:'open'\|'done'}` | task |
| DELETE | `/api/crew/tasks/:id` | | `{deleted}` (refuses a waiting approval first) |
| POST | `/api/crew/tasks/:id/decide` | `{decision:'refuse'\|'once'\|'always'}` | `{status, live, result?}` |
| POST | `/api/crew/approvals` | `{conversation_id, call_id, decision}` | same, found by the live call (used by approval cards in crew chats) |

`when` is plain English ("every day at 8am", "weekdays at 9:30", "every monday and thursday at 6pm", "every 15 minutes",
"hourly") or a 5-field cron, read in `tz` (IANA, default UTC).

**Talking.** A member's thread and the crew room are ordinary conversations (`crew_id` / `crew_room`), so they use
`POST /api/conversations/:id/messages` and stream the section 4 events. They are left out of `GET /api/conversations`.
In the room the owner picks who answers by starting with names (`"Ava, ..."`, `"Ava and Max: ..."`, `"crew, ..."`);
otherwise one routing call picks the best fit. Room streams add `speaker {member_id, name, face, role}` before each
member's events, and end with `room_done {replies:[{member_id, message_id}]}` instead of a single `done`.

**Crew tools** (always available to members, no approval): `crew_note_add {text}`, `crew_note_remove {number}`,
`crew_task_add {title, detail?}`, `hand_to_crewmate {name, message}` (answers come from the crewmate's own thread;
max 2 hops; never back to someone already in the chain).

**Approvals.** Any tool that needs approval (section 4, MCP tools not marked auto, plugin tools, future `mail_send`,
`cal_respond`) puts a task with `status:'waiting_approval'` and `approval:{tool, arguments, call_id, conversation_id, live}`
on the board. `once` lets it run, `always` also adds the tool to the member's `always_allow`, `refuse` denies it. If nobody
answers within 10 minutes the task stays on the board with `live:false`; approving it later runs the action, posts the
result into the thread and the member continues.

**Events for watchers (for connectors).** `require('core/crew').trigger(userId, memberId, event)` with
`event = {type: 'mail'|'calendar'|'schedule'|'webhook', summary: string, data?: any}` runs that member's enabled watch
routines whose `watch` list includes `type` (an empty list means any type). Resolves `{ran, routines:[{id, ok, status}], reason?}`.

**Push.** Briefs, routine results and approval requests call `require('core/push').notify(userId, {title, body, url})`
when that module exists (it is optional).

## 16. Connections: email, calendar, notifications (Phase 11, Duet)

Details and setup: `docs/connectors.md`. All routes need a key or session except the OAuth callback.

Account object (secrets never included):
```json
{ "id":3, "provider":"imap|google|microsoft", "label":"Work", "email":"me@x.com", "capabilities":["mail","calendar"],
  "settings":{"username":"me@x.com","imap":{"host","port","secure"},"smtp":{...},"caldav":{"url","username"}},
  "watch":{"enabled":false,"interval_min":5,"notify":"important|all|none","vip":[],"keywords":[],"events_ahead_min":30,"max_per_hour":12,"crew_member_id":null},
  "status":"ok|error|reconnect","last_error":null,"last_checked_at":null,"next_check_at":null,"created_at":"..","updated_at":".." }
```

| Method | Path | Body | Result |
|---|---|---|---|
| GET | `/api/connectors` | | `{data:[account], providers:{imap:{configured:true}, google:{configured, redirect_uri, setup:[steps]}, microsoft:{...}}, crew:bool}` |
| POST | `/api/connectors/imap` | `{email, password, label?, username?, imap_host?, imap_port?, imap_secure?, smtp_host?, smtp_port?, smtp_secure?, caldav_url?, caldav_username?, caldav_password?, skip_test?}` | 201 account; 400 when the login test fails (nothing saved) |
| POST | `/api/connectors/oauth/:provider/start` | | `{url}` (google or microsoft; PKCE S256, single-use state, 10 min) ; 400 `not_configured` without client ids. A program that cannot follow the redirect (`teknik connectors add google`) polls `GET /api/connectors` until a new account appears or an existing one's `updated_at` changes |
| GET | `/api/connectors/oauth/:provider/callback?code&state` | | public; HTML page, creates or refreshes the account |
| PATCH | `/api/connectors/:id` | `{label?, watch?:{...}, password?, imap_host?, ...}` | account |
| DELETE | `/api/connectors/:id` | | `{deleted:true}` (tokens and passwords gone) |
| POST | `/api/connectors/:id/check` | | runs the watcher once: `{ok, baseline, mail_new, mail_fired, events_fired, skipped_rate, account}` (502 + error on failure) |
| GET | `/api/push/key` | | `{public_key}` (VAPID, base64url) |
| POST | `/api/push/subscribe` | `PushSubscription.toJSON()` | 201; only known browser push services (FCM, Mozilla, WNS, Apple) |
| POST | `/api/push/unsubscribe` | `{endpoint}` | `{unsubscribed}` |
| GET | `/api/push/subscriptions` | | `{data:[{id, service, user_agent, created_at, last_ok_at}]}` |
| POST | `/api/push/test` | | `{sent, devices}` ; 400 when no device is subscribed |

Agent tools (dynamic, only with a connected account; `account` = optional email): `mail_search`, `mail_read`,
`mail_draft_reply` (never sends), `mail_send`*, `mail_label`*, `mail_archive`*, `cal_list`, `cal_create`*, `cal_respond`*.
\* always needs approval (an `approval_required` event); refused in non-streaming turns. Mail ids: Gmail/Graph ids, or
`<mailbox>:<uid>` for IMAP; event ids: Google/Graph ids, or the CalDAV href.

Watcher events handed to the Crew (`core/crew` `trigger(userId, memberId, event)`):
`{type:'mail.new', title, summary, data:{account_id, account, id, from, subject, date, snippet, why}}` and
`{type:'event.soon', title, summary, data:{account_id, account, id, title, start, end, location, attendees}}`.
Without a Crew they go to the user's "Inbox" conversation (`source:'connectors'`) plus a push. Push payload (decrypted):
`{title, body, url (in-app path), tag?}`; the service worker shows it and opens `url` on click.

## 17. API key scopes, revocation, health (Phase 8)

API keys may carry **scopes**; `null` means full access (every key made before migration 010). Web sessions always
have full access. Each route needs one scope, decided by path (`core/auth.js` `scopeFor`, a route may override with
`opts.scope`):

| Scope | Paths |
|---|---|
| `chat` | `/v1/*`, `/api/audio/*` |
| `conversations` | `/api/conversations*`, `/api/projects*`, `/api/memories*`, `/api/schedules*` |
| `files` | `/api/files*` |
| `tools` | `/api/tools/*`, `/api/mcp*`, `/api/plugins*` |
| `crew` | `/api/crew*` |
| `connectors` | `/api/connectors*`, `/api/push*` |
| `engines` | `/api/engines*` (owner only) |
| `computers` | `/api/computers*` (owner only; sections 31, 34, 36). `GET /api/computers` alone also accepts `conversations` |
| `conversations` | `/api/live*` (section 35) |
| `admin` | everything else under `/api` (`/api/keys`, `/api/settings`, `/api/providers`, `/api/admin/*`, new routes until mapped) |
| `conversations` | `/api/approvals*` (crew items inside it also need `crew`, section 26) |
| none | `/api/me`, `/api/status` (any signed-in caller) |
| public | `/api/device/start`, `/api/device/token` (section 25). The rest of `/api/device/*` needs a browser session |

A key without the scope gets `403 {error:{type:'insufficient_scope'}}`. `/api/security/*` always needs a browser session.
A route's `opts.scope` may be an array, meaning any one of those scopes (`core/auth.js` `hasScope`); the 403 message
then names them joined by "or".

| Method | Path | Body | Result |
|---|---|---|---|
| GET | `/api/keys` | | `{data:[{id,name,prefix,scopes,created_at,last_used_at}], available_scopes:{scope: description}}` |
| POST | `/api/keys` | `{name, scopes?: string[]}` (omit or null = full) | `{id, name, scopes, key}`; a scoped key can only create keys within its own scopes |
| DELETE | `/api/keys/:id` | | `{revoked:true}`; open streams on that key are closed at once |
| GET | `/api/admin/health` | | `{status:{checked_at, ok, checks:{name:{ok,detail}}}|null, stale}` from `ops/teknik-health.sh` |

**Revocation:** migration 010 adds triggers that `NOTIFY teknik_revoke` with `{kind:'node'|'key', id}` when a node token
or key is revoked or deleted (from the app, the CLI or psql). Core listens and disconnects that PC / closes that key's
streams within a second; a 60 s recheck of connected node tokens backs it up.

CLI: `node bin/teknik.js key create <name> --scopes chat,files`, `node bin/teknik.js scopes`.

## 18. Audit log and storage (Phase 8: S10, S11)

Audit events are written by Core itself; there is no API to add or change them. Rows are append-only
(the database refuses UPDATE, and DELETE of rows younger than 180 days) and never contain secrets.

| Method | Path | Scope | Body / query | Result |
|---|---|---|---|---|
| GET | `/api/audit` | admin | `?action=<name or prefix, e.g. key or auth.login>&since=<iso>&until=<iso>&before=<id>&limit=<1..500, default 100>` | `{data:[{id, actor, action, target, details, ip, user_agent, at}], retention_days:180, next_before}`; your own events, plus events with no user (failed sign-ins) for the owner |
| GET | `/api/storage` | files | | `{used, quota, quota_mb, custom, files}` (bytes) |
| GET | `/api/storage/cleanup` | admin | `?days=30` | dry run: `{dry_run:true, days, count, bytes, files:[{id, name, mime, size, created_at}]}`: files older than `days` that no message (`/api/files/<id>` in content) and no project references |
| POST | `/api/storage/cleanup` | admin | `{ids:[...], confirm:true, days?}` | `{removed, bytes, skipped}`; only ids still unreferenced are deleted; logged as `files.cleanup` |
| PUT | `/api/admin/users/:name/quota` | admin, owner only | `{quota_mb: <int MB> or null for the default}` | the user's `/api/storage` view |

Actions: `auth.login`, `auth.login_failed`, `auth.2fa_failed`, `auth.logout`, `security.totp_enabled`, `security.totp_disabled`,
`security.recovery_codes_regenerated`, `security.passkey_added`, `security.passkey_removed`, `security.session_revoked`,
`key.create`, `key.revoke`, `provider.add|update|remove`, `mcp.add|update|remove`, `plugin.add|update|remove`,
`connector.add|update|remove`, `approval.decided`, `crew.hire`, `crew.fire`, `settings.update`, `files.cleanup`, `files.quota`.
`actor` is `session`, `key:<id>`, `anonymous` (not signed in) or `system`.

Uploads (`POST /api/files`) and generated files return **413** `Storage full: you are using X of Y...` when the user's quota
(default 2048 MB, `TEKNIK_FILE_QUOTA_MB`, or the per-user override) would be exceeded.

## 19. Pairing computers and the desktop app (Teknik Core desktop, M1)

Pair a computer that runs the Teknik Core app with this Core by a short code, instead of copying a node token.

| Method | Path | Auth | Body | Result |
|---|---|---|---|---|
| POST | `/api/nodes/pair-codes` | owner (session or admin key) | `{name?}` | 201 `{code:'ABCD-EFGH', expires_at, core}`; codes use A-Z without I/O and 2-9, live 10 minutes, at most 5 waiting per user (429) |
| POST | `/api/nodes/pair` | public | `{code, name}` | 201 `{token:'tn_...', core, name}`; single use; case and dashes ignored; 400 if not 8 characters, 401 wrong/used/expired, 429 after 10 failures per IP in 15 minutes |
| GET | `/api/auth/desktop?t=<exp>.<hmac>` | loopback only | | 302 to `/` with a session cookie. Exists only when `TEKNIK_DESKTOP_SECRET` is set (the desktop runtime sets it; servers never do); links last 60 s and work once |

`core` in both answers is this Core's public address (see the top of this file). A computer that has not paired has
no Core address at all: it runs its models on its own and connects nowhere until `teknik-core pair <code> --core <url>`
(or `core` + `token` in its config) names one.

The token from `/api/nodes/pair` is an ordinary node token: it connects over `/node/connect` (section 10) and is revoked like any other (section 17).

Database: `TEKNIK_DB=pglite` runs Core on embedded PGlite in `TEKNIK_PGLITE_DIR` (memory when unset) instead of Postgres; `TEKNIK_ENV_FILE` moves the generated-secrets file out of the code folder.

### Local AI endpoint (the desktop app, not Core)

OpenAI-compatible, served by the Teknik Core app on `127.0.0.1:47322/v1` by default (optionally the LAN, then a `tke_...` key is required): `GET /v1/models`, `POST /v1/chat/completions`, `/v1/completions`, `/v1/embeddings`. Model names `teknik`/`main`, `teknik-code`/`coder`, `teknik-fast`/`fast` map to the installed models; catalog ids (e.g. `qwen3-vl-30b`) also work. 503 `backend_offline` when the AI is stopped.

## 20. Models: Hugging Face picker and the computer model manager

One model layer (`packages/hf-models`) serves the computer installer, `teknik-core models`, the computer's remote
admin ops and Teknik Core for your computer. Search results are never filtered: repos tagged
`not-for-all-audiences` get an **18+** badge, abliterated/uncensored/heretic/dolphin names get **Uncensored**,
gated repos need a Hugging Face token (sent only to huggingface.co, never to the download CDN).

Roles: `main`, `coder`, `fast` (shown as Main, Coder, Quick; `quick` is accepted as an alias of `fast`).
Each role points at one installed model in the computer's manifest (`<models dir>/teknik-models.json`).

### Node protocol additions (Core <-> computer)

- computer `hello.capabilities` adds `models_admin: true` and `admin_ops: [names]` (from `node/engine/admin.js`).
- core -> engine `{t:'engine_admin', id, op, args}`; engine -> core `{t:'engine_admin_result', id, ok, result|error, code}`.
- Ops (registry, extensible): `ops.list`, `models.list`, `models.rescan`, `models.assign` {id|null, role},
  `models.swap` {a, b}, `models.edit` {id, name?, tuning:{auto|ctx|nCpuMoe|ngl|kvQ8|vision|extraArgs}},
  `models.delete` {id, force}, `models.search` {query|uncensored, next?}, `models.describe` {repo},
  `models.add` {curated | repo + quant|file, role?} -> `{job:{id}}`, `jobs.get` {id}, `engine.apply`, `engine.restart`.
  Ops that change things need `confirm:true` (code `confirm` otherwise). Delete refuses a model that holds a role or
  is loaded (code `in_use`) unless `force`. Config changes restart llama-swap and roll back if it does not come back.
- `extraArgs` only allows sampling/performance flags (`--temp`, `--top-p`, `--threads`, `-fa`, ...), plain values.
- A computer owner can turn remote management off with `"admin": false` in `engine.json`.

### Core API (owner only, API-key scope `engines`; every change audit-logged as `engine.*`)

| Method | Path | Body | Result |
|---|---|---|---|
| GET | `/api/engines` | | `{data:[{name, version, models, sandbox, models_admin, ops}]}` |
| GET | `/api/engines/:name/models` | | `{models:[{id,name,repo,quant,size,roles,present,vision,tuning,fit,fitLabel}], roles, freeDisk}` |
| GET | `/api/engines/:name/search?q=` / `?uncensored=1` | | `{items:[{id,downloads,likes,updated,labels:{vision,uncensored,adult,gated},role}], next}` |
| GET | `/api/engines/:name/repo?repo=owner/name` | | `{info, quants:[{quant,size,files,plan:{fits,label,ctx,nCpuMoe,ngl},recommended}], mmproj}` |
| POST | `/api/engines/:name/models/assign` | `{id, role, confirm:true}` | `{roles}` |
| POST | `/api/engines/:name/models/swap` | `{a, b, confirm:true}` | `{roles}` |
| PATCH | `/api/engines/:name/models/:id` | `{name?, tuning, confirm:true}` | `{model}` |
| POST | `/api/engines/:name/models` | `{repo, quant|file \| curated, role?, confirm:true}` | `{job:{id}, model}` (poll the job) |
| GET | `/api/engines/:name/jobs/:id` | | `{status:'running'|'done'|'error', progress:{done,total,bps}, result, error}` |
| DELETE | `/api/engines/:name/models/:id` | `{confirm:true, force?}` | `{deleted, freed, unassigned}` |
| POST | `/api/engines/:name/restart` | `{confirm:true}` | `{ok}` |

Errors: 403 not owner / missing scope, 404 computer not connected, 409 computer too old or remote management off,
409 `in_use`, 400 `confirm`, 502 the computer refused (message explains).

## 21. Image Studio (make and edit images directly)

The prompt goes **straight to the computer's image model**. No chat model is involved, so nothing rewrites,
softens or filters it. Scope: `files` (images are files). Images count toward the storage quota.

| Method | Path | Body / query | Result |
|---|---|---|---|
| GET | `/api/images/info` | | `{available, engine, model, family, defaults:{steps,cfg_scale,label}, exact_settings, edit, reason?}` (`reason`: `engine_offline` or `no_image_model`) |
| POST | `/api/images/generate` | `{prompt, negative_prompt?, width?, height?, steps?, cfg_scale?, seed?, n?}` | 202 job (below). Sizes snap to multiples of 64 (256..2048); n 1..4; seed -1 or missing = random (Teknik picks it, so it can be reused) |
| POST | `/api/images/edit` | `{image (file id or /api/files/<id>), prompt, negative_prompt?, strength (0.05..0.95, default 0.6), steps?, cfg_scale?, seed?, n?, width?, height?}` | 202 job. Size defaults to the source image's shape at about one megapixel |
| GET | `/api/images/jobs/:id` | | `{id, status: queued|running|done|failed|cancelled, position, elapsed_ms, images:[image], error, warning}` (kept 1 hour) |
| DELETE | `/api/images/jobs/:id` | | cancels: a queued job never reaches the computer; a running one is stopped on the computer |
| GET | `/api/images` | `?before=<created_at>&limit=` | `{data:[image], next_before}` newest first |
| GET / DELETE | `/api/images/:id` | | one image / delete it and its file |
| POST | `/api/images/:id/to-chat` | `{conversation_id?}` | `{conversation_id}`: the image is posted as the owner's message (new chat when no id) |

Image object: `{id, url, file_id, mode: generate|edit, prompt, negative_prompt, width, height, steps, cfg_scale,
seed, strength, source_file_id, source_url, model, engine, created_at}`. For a batch, image *i* has seed `seed+i`.

computer side: `POST /sdapi/v1/txt2img` and `/sdapi/v1/img2img` (stable-diffusion.cpp's WebUI API, routed by llama-swap
on `"model": "image"`). Jobs run one at a time per Core (one GPU), the rest queue. A computer older than 0.4.2 only
allows `/v1/images/generations`: generation still works with prompt and size only (the job carries a `warning`, and
the unused settings are not recorded), edits fail with "update your computer". The computer op `image.info` reports
which diffusion model the `image` entry runs (`family`: chroma, z_image, flux, flux_schnell, qwen_image, sd3, sdxl,
unknown) so the app presets steps and guidance.

## 22. computer lifecycle: updates, health, logs, speed (Phase 13)

Update manifest (public): `GET /install/engine-manifest.json` -> `{version, changelog, generated_at, files:[{name, dest,
size, sha256}]}`; each file at `GET /install/files/<name>`. `dest` must match
`teknik-engine.js | package.json | engine/<x>.js | hf-models/<x>.js` or the computer refuses the whole update.
install.sh downloads through the same manifest and checks every sha256.

Self-update on the computer (`teknik-core update`, op `engine.update`): copy the install to `teknik-engine.staging`,
download + verify every file, `npm install` only if dependencies changed, rename the live folder to
`teknik-engine.prev` and staging to live, write `~/.config/teknik/update-state.json`
`{phase:'swapped', kind, from, to, changelog, at}`, then start `finalize.js` (copied to `$TEKNIK_HOME/update-helper/`)
as its own `systemd-run --user` unit (detached without systemd). The finalizer restarts `teknik-core.service`
and waits up to 60 s for phase `healthy`, which the new computer writes when it connects to Core; otherwise it moves the
new folder to `teknik-engine.failed`, puts `.prev` back, restarts, and writes `phase:'rolled_back'` with `error`.
Phases: `swapped`, `healthy`, `rolled_back`, `failed`. The computer sends the state on every hello as
`capabilities.update {phase, from, to, error, at, kind}`. The computer bundled in Teknik Core for your computer is not
self-updatable (`updatable:false`, "updates with the app"). A second update within 3 minutes of a swap is `busy`.

Components (`update --components`, op `components.update` as a job): llama.cpp (release asset by backend
vulkan/rocm/cuda/cpu and CPU arch), llama-swap, whisper.cpp, stable-diffusion.cpp from GitHub releases. Each keeps
`<dir>.prev` (or `bin/llama-swap.prev`), restarts the model server through the safe apply, and puts the previous
version back if it is not healthy (`{rolledBack:true, error}`). Models and model entries are never touched.

computer ops (all owner only via Core, scope `engines`; destructive ones need `confirm:true` and are audit-logged):
`engine.status`, `engine.update.check`, `engine.update`, `engine.update.rollback`, `components.update`,
`components.rollback`, `swap.start|stop|restart`, `autostart.get|set`, `logs.get` (secrets redacted: tn_/tk_/tke_
tokens, hf_ tokens, Bearer values, token/password/secret/key fields), `doctor.run`, `doctor.fix` (only services,
server, config), `bench.run` (job), `bench.results`, `bugreport.create`.

Core API:
- `GET /api/engines` adds per computer `latest_version`, `update_available`, `can_update` (has `engine.update`),
  `last_update`; computers restarting after an update stay listed as `{offline:true, last_update:{phase:'restarting'}}`.
- `GET /api/engines/:name/status`; `GET /api/engines/:name/update` (check) and `POST` `{confirm, force?}` ->
  `{phase:'restarting'|'up_to_date', from, to, changelog}`; 409 `too_old` when the computer has no `engine.update`
  (the app then shows "run this once on the PC" with `curl -fsSL <core>/install/core.sh | bash`, which keeps the
  existing token, models and settings). `POST .../update/rollback`.
- `POST .../components/update {name?}` (job), `POST .../components/rollback {name}`.
- `POST .../model-server {action: start|stop|restart}`, `GET|POST .../autostart {on}`.
- `GET .../logs?unit=engine|swap&lines=`, `GET .../doctor` -> `{status, checks:[{id, title, status ok|warn|fail,
  detail, fix, autofix}]}`, `POST .../doctor/fix {id}`.
- `POST .../bench` (job) and `GET .../bench` -> `{at, results:[{role, model, tokensPerSecond,
  promptTokensPerSecond, loadS, advice}]}`.
- `POST .../bugreport` -> `application/gzip` attachment (413 if over 5 MB: it stays in `$TEKNIK_HOME/reports`).

Local-only CLI (not remote): `backend <vulkan|rocm|cuda|cpu>`, `components add|remove <voice|images|sandbox|mcp>`,
`pair <code> [--core URL]`, `settings [get] | set <name|workspace|hf-token|backend|core|update-source|tools|mcp|admin|models-dir>`
(models-dir copies, checks size + sha256, switches, rolls back if the model server fails), `uninstall` (asks what
to keep; `--yes [--delete-models] [--keep-config]`).


## 23. One app, two front ends: the shared ops layer (Phase 15)

Everything a Teknik Core does is a **shared action** in `packages/core-ops` (MIT, no dependencies), shipped with
the headless Core as `engine/core-ops.js` and `engine/core-client.js` (the terminal UI as `engine/tui.js`; older
updaters accept these paths). Each action is `{id, title, section, remote, local}`:

- `remote`: the engine admin op (`node/engine/admin.js` registry): the CLI (`teknik-core ops`), the full-screen
  dashboard, and the Core over the node link (`engine_admin`). `ops.list` returns each op with `{action, title,
  section, local}` when it is a dashboard action.
- `local`: the desktop app's control route (`core-app/runtime/control.js`, `x-teknik-control` token).

Sections, in order: Home, Models, Memory, Context, Connections, Logs, Health, Settings.

| Action | Engine op | Desktop route |
|---|---|---|
| status / server.start / server.stop / server.restart | `engine.status`, `swap.start`, `swap.stop`, `swap.restart` | `GET /state`, `POST /engine/start|stop|restart` |
| models.list / role / add / search / delete / rescan | `models.list`, `models.assign`, `models.add`, `models.search`, `models.delete`, `models.rescan` | `GET /models`, `POST /models/:id/role`, `POST /hf/add`, `GET /hf/search`, `DELETE /models/:id`, `POST /models/rescan` |
| models.folders | `models.folders {action: add|remove|primary, path}` | `GET /folders`, `POST /folders/add|remove|primary {path}` |
| models.link | `models.link {ref, quant?, role?, download?, confirm}` (without `download`: a preview; with it: same job as `models.add`) | `POST /hf/link {ref}` (preview), then `POST /hf/add {repo, file, role?}` or `{ref, quant?, role?}` |
| extras.set | `extras.get`, `extras.set {voice, images, imageModel: zimage|chroma}` (a job) | `GET /extras`, `POST /extras` |
| memory.list / add / edit / forget | `memory.list {q, view: overview}`, `memory.add {text}`, `memory.edit {id, text}`, `memory.forget {id}` | `GET /memory?q=&view=overview`, `POST /memory`, `PATCH /memory/:id`, `DELETE /memory/:id` |
| context.get / context.set | `context.get {preview:{id, ctx, kvCache}}`, `context.set {id, ctx, kvCache, flashAttn}` | `GET /context`, `POST /context` |
| history.get / history.set | `history.get`, `history.set {recent, summarize}` | `GET /history-policy`, `POST /history-policy` |
| connection.status | `connection.status` | `GET /connection` |
| remote.status | `remote.status` | `GET /remote` |
| logs.get | `logs.get` | `GET /logs` |
| health.check | `doctor.run` | `GET /health` |
| settings.get / settings.set | `settings.get`, `settings.set {name, hfToken, coreApiKey}` (tokens returned masked) | `GET /core-settings`, `POST /core-settings` |

Memory and chat history live in the Core: the headless Core calls the Core it joined with the Teknik API key saved
in `engine.json` (`coreApiKey`; `settings.set`); the desktop app in local mode mints its own key
(`settings.localApiKey`), in attach mode uses the key saved in Settings (`attach.apiKey`).

**Context.** Per model: `ctx`, `kvCache` (`f16`, `q8_0`, `q4_0`; `-ctk/-ctv`), `flashAttn` (`auto`, `on`, `off`;
`-fa`), stored in the model store tuning. The estimate (`hf-models` `contextEstimate`) uses the same numbers as the
fit check: weights on the GPU (minus layers kept in RAM) + image reader + KV bytes per token for the cache type x
ctx + 1 GB overhead, against 92% of GPU memory -> `{weights, mmproj, kv, total, vram, fits: gpu|partial|over, label}`.
Changing it restarts the model server safely: the engine's `applyConfig` puts the old config back if the server does
not come up; the desktop app puts the old tuning back and restarts.

**Models already on this computer.** The model store looks in every known folder before downloading: its own, the
headless installer's (`~/.local/share/teknik/models` or `$TEKNIK_HOME/models`), the desktop app's data folder, and
folders the user added (`modelFolders`; `TEKNIK_NO_SHARED_FOLDERS=1` turns the shared ones off). A file with the same
name and size counts as the same; it is hard-linked into the store on the same disk, else used where it is
(`locations` in the store entry, never copied). Its sha256 is checked later (`verifyReused`) against Hugging Face's
`lfs.oid`. Deleting such a model never deletes the user's own copy. `rescan` adopts every GGUF in those folders
(not `image/`, `whisper/`, `kokoro/` or non-chat architectures), with `guess: {family, role}` from the GGUF header;
guesses never assign roles, they only preselect in the pickers. Voice and image files (`hf-models/extras.js`) are
found the same way.

**First-run choices** (`SETUP_STEPS`): roles, extras, folder, name, review, the same in the installer picker
(`teknik-core models setup`, full screen) and the desktop wizard (`GET /setup/plan`, `POST /setup/apply`). Per role
the sources are (`ROLE_SOURCES`): Found on this computer, Recommended for you, Search Hugging Face, Uncensored,
None. Found models are preselected first. Installed extras start checked in the installer picker; an installed
Chroma1-HD is the preselected image model. Nothing downloads before the review is confirmed. The desktop wizard
(WP-U1) leaves extras out of the first download: `POST /setup/apply` installs extras only when the body sets `voice`,
`speech` or `images` to true, and the wizard offers them as add-ons after the main model works, each unticked with
its size, through `POST /extras {voice, speech, images, imageModel}` (`voice`: speech to text; `speech`: spoken
replies, Kokoro; without `speech`, `voice` means both, as before). The picker's choices JSON may carry
`name` and `modelsDir` (the installer then skips its own name question and downloads there).

**Terminal UI** (`packages/tui`): keys come from `/dev/tty` as a raw-mode `tty.ReadStream` (works when stdin is a
pipe, as in `curl ... | bash`), alternate screen, the terminal is always given back (exit, Ctrl+C, crash), `NO_COLOR`
and `TERM=dumb` respected, `TEKNIK_NO_TUI=1` or no terminal falls back to numbered prompts and flags.
`teknik-core` with no arguments in a terminal (not under a service manager: no `INVOCATION_ID`) opens the dashboard;
`teknik-core run` (what the service runs) and every other command are unchanged.

`test/parity.test.js` fails when the TUI and the desktop app differ in actions, sections or setup steps, or when an
action has no engine op or desktop route.

### Desktop app additions (M2, 2026-12-20)

- **Links.** `ref` is any Hugging Face link or name (`hf-models` `parseRef`): `https://huggingface.co/owner/repo`,
  `/blob|resolve|tree/main/<path>.gguf`, `hf.co/...`, `owner/repo`, `owner/repo:Q4_K_M`, `owner/repo:file.gguf`,
  `owner/repo/<path>.gguf`. 400 `bad_link` for other hosts, branches other than main, `..` paths, mmproj files;
  404 when the file or quant is not in the repo. Preview: `{ref:{repo, file, quant}, info, quants:[...], mmproj, pick}`
  (`pick` = the linked file's or quant's row, else the recommended one).
- **Extras.** `GET /extras` and engine op `extras.get` add `available: {whisper:{ok, source: release|system, reason},
  images:{ok, reason}, tts:{ok, reason}, voice:{ok, reason}}`; `GET /extras` adds `skipped: [{part, reason}]` from the
  last install (a part without a build, or with a failed checksum, is skipped; the rest installs). The engine job
  `extras.set` result carries `skipped` too.
- **Measured GPU memory.** Store entries (and `GET /models` rows, engine `models.list`) carry `measured: {bytes, method:
  nvidia-smi|drm-fdinfo|windows-gpu-counters|unified-memory, at, sig, ctx, kvCache, nCpuMoe, ngl, vision, estimated}`
  or null. `context.get` / `GET /context` estimates add `source: estimate|measured|corrected` and, when measured,
  `estimated` and `measured`.
- **Live GPU.** `GET /state` `live` adds `unknown: [field...]` (shown as "not available") and `source` when a
  background probe supplied the numbers (`windows-gpu-counters`, `ioreg`).
- **Away from home.** Every way to reach this computer from outside is listed as an equal option; none is required.
  `GET /remote` -> `{mode, tailscale:{installed, running, state, ip, dnsName, hostName, tailnet, serving:[{url,
  target}]}, port, lan, url, https, serveCommand, steps:[...], options:[{id:'vpn'|'tunnel'|'proxy'|'server', title,
  detail}], publicUrl, ready, lanUrl}`; in attach mode `{mode:'attach', core, url, tailscale, steps, ready}`. Engine op
  `remote.status` -> `{mode:'joined'|'standalone', core, publicUrl, url, tailscale, steps, options, ready}`.
  `publicUrl` is the owner's own outside address (a VPN name, tunnel or reverse proxy URL): desktop `POST /settings
  {core:{publicUrl}}` (null clears; 400 unless http(s)), engine op `settings.set {publicUrl}` (the terminal dashboard's Settings). When set it is `url` and
  Tailscale steps are only shown as one option.
- **Update checks.** Each Tauri app (Teknik Core app, desktop app, editor) has "Check for updates automatically" (on by
  default) and a manual check; the switch is read before any network call. Core app: `POST /settings {updates:{auto}}`
  (settings.json `updates.auto`) and the `check_updates` command; desktop: the Teknik menu item (app config
  `updates.json`); editor: Settings > Updates (`get_auto_updates` / `set_auto_updates`), checks every 24 h.
  `TEKNIK_UPDATE_URL` (or `updates.url` in those files) replaces the built-in release feed, for forks and mirrors.
  Headless Core on a computer: files and self-updates come from `TEKNIK_UPDATE_SOURCE`, else `teknik-core settings set
  update-source <url>`, else the joined Core; with none of these it says so (`no_source`) instead of guessing.

## 24. Sync and backup: Teknik Cloud, WebDAV or a file (2026-12-20)

The owner picks where sync and backups go; nothing is preselected and no address is built in. Three kinds of place:
a **Teknik Cloud server** at any address (sync + backups), a **WebDAV folder** (Nextcloud, a NAS, any WebDAV server;
backups only), or a **file** they download and keep (backups only). The list of public Teknik Cloud servers the picker
names lives in `app/js/cloud-servers.js` (forks can edit or empty it); any other address can be typed in.

Teknik Cloud is a separate small service (`cloud/server.js`, only dependency `pg`, own database `teknik_cloud`,
`127.0.0.1:3430`; self-hosters: `docker compose --profile cloud`). It never touches AI. `GET /` serves a short
built-in page about the server (or 302 to `CLOUD_HOME_URL` when set); `CLOUD_SOURCE_URL` is the source link on it;
`CLOUD_PUBLIC_URL` is optional (derived from the request otherwise). The shared
client (`packages/cloud-client`, copied to `app/js/cloud/` by `bin/sync-providers.sh`) does all encryption.
Errors are `{error:{message,type,code}}`. Auth: `Authorization: Bearer tc_...` (no cookies; CORS `*`).

### 24.1 Encryption (client side only)

- Key: PBKDF2-SHA256 over the **sync passphrase** (NFKC), the account's random 16-byte salt, `iterations` from the
  server (clients refuse < 600,000) -> 32 bytes -> AES-256-GCM key. The passphrase and key never leave the device
  (Core keeps the derived key encrypted with `TEKNIK_SECRET_KEY` so daily backups can run).
- Item: `base64(0x01 | iv[12] | ciphertext+tag)`, additional data `"<collection>/<id>"` (the server cannot move items
  between slots). Plaintext is JSON `{data, updated_at}` or a tombstone `{deleted:true, updated_at}`.
- Blob (backups): `"TKC1" | 0x01 | iv[12] | ciphertext+tag`, additional data `teknik-core-backup` for Core backups.
  Core backup plaintext = gzip of JSON `{format:'teknik-core-backup', version:1, created_at, include_secrets,
  include_files, settings, tables:{providers, memories, projects, files?, project_files, images, crew_members,
  conversations, messages, conversation_summaries, crew_routines, crew_tasks, schedules}, file_bytes:{id: base64}, counts}`.
- Key check: item `meta/key-check` encrypting a fixed string; stored on the server so a wrong passphrase is caught
  before anything is written.

### 24.2 Accounts, devices, usage

| Method | Path | Body | Result |
|---|---|---|---|
| GET | `/v1/info` (public) | | `{name, version, end_to_end_encrypted:true, signups_open, limits:{quota_bytes, max_upload_bytes, max_item_bytes, backups_keep, idle_delete_days}, kdf:{alg, iterations}, pow:{alg, difficulty}}` |
| POST | `/v1/signup/challenge` (public) | | `{challenge, difficulty, expires_at}` (signed, 10 min, single use); 507 when the server is full, 403 when sign-ups are closed |
| POST | `/v1/signup` (public) | `{username, password, challenge, solution, device_name?}` | 201 `{token, session_id, account}`. Proof of work: `SHA-256("<challenge>:<solution>")` starts with `difficulty` zero bits, else 400 `pow_required`. Username 3-32 `[a-z0-9._-]`, password >= 10. 409 `username_taken`, 429 after 5 sign-ups per address per hour, 507 `cloud_full` |
| POST | `/v1/login` (public) | `{username, password, device_name?}` | `{token, session_id, account}`; 401; 429 after 10 failures per address (or 20 per username) in 15 min |
| POST | `/v1/logout` | | `{ok:true}` (this device's token) |
| GET | `/v1/account` | | `account = {username, created_at, kdf:{alg:'pbkdf2-sha256', iterations, salt}, key_check, usage:{used, quota, items, backups}, idle_warning:null|{warned_at, delete_after}}` |
| PUT | `/v1/account/key-check` | `{key_check, replace?}` | set once; 409 `key_check_set` if already set unless `replace:true`, which deletes every item and backup (new passphrase) |
| POST | `/v1/account/password` | `{old_password, new_password}` | `{ok:true}`; other devices are signed out |
| DELETE | `/v1/account` | `{password}` | `{deleted:true}`; rows and backup files removed at once |
| GET | `/v1/devices` | | `{data:[{id, name, created_at, last_seen_at, current}]}` |
| DELETE | `/v1/devices/:id` | | `{revoked:true}` (that token stops working) |
| GET | `/v1/usage` | | `{used, quota, items_bytes, backups_bytes, items, backups, max_upload, backups_keep, server:{full}}` |

Per-address limits use the socket address; `X-Real-IP` / the last `X-Forwarded-For` entry are trusted only from
127.0.0.1/::1 (or `CLOUD_TRUSTED_PROXIES`). Any authenticated request counts as activity for the idle policy.

### 24.3 Sync and backups

| Method | Path | Body | Result |
|---|---|---|---|
| GET | `/v1/changes?since=<cursor>&limit=<1..1000>` | | `{items:[{collection, id, rev, seq, deleted, ciphertext, updated_at}], cursor, more}`: items with `seq > since` in order; `cursor` = last seq returned. `seq` comes from one server sequence; writes for one account are serialized, so a cursor never skips a change |
| PUT | `/v1/items` | `{items:[{collection, id, base_rev, ciphertext, deleted?}]}` (1-500) | 200 `{results:[{collection, id, rev, seq}], conflicts:[]}`, or **409** with the same shape plus `conflicts:[{collection, id, current: item|null}]` when `base_rev` is not the server's rev (0 = new). Non-conflicting items in the batch are applied. Collection `[a-z][a-z0-9_-]{0,39}`, id `[A-Za-z0-9._:@-]{1,128}`, ciphertext base64 <= `CLOUD_MAX_ITEM_KB`. Over the account quota: **507** `quota_exceeded`; server cap reached: **507** `cloud_full`; the whole batch is then rolled back |
| GET | `/v1/backups` | | `{data:[{id, name, kind, size, sha256, created_at}], keep}` newest first |
| POST | `/v1/backups?name=&kind=core` | raw encrypted bytes | 201 `{id, name, kind, size, created_at, removed:[ids]}`; streamed to `CLOUD_DATA_DIR/backups/<account>/<id>`; only the newest `CLOUD_BACKUPS_KEEP` (7) per kind are kept. 413 over `CLOUD_MAX_UPLOAD_MB` (50), 507 over quota or cap |
| GET | `/v1/backups/:id` | | the bytes |
| DELETE | `/v1/backups/:id` | | `{deleted:true}` |

**Client sync policy** (`sync()` in packages/cloud-client): pull changes since the cursor, then push. An item changed
on one side only flows to the other; changed on both sides, the newer `updated_at` inside the encrypted payload wins
(last writer wins); deletes are tombstones; a 409 is merged the same way and retried. State kept per device:
`{cursor, items:{"coll/id":{rev, hash}}}`.

What the app syncs (own-AI mode): `conversations/<id>` (conversation + its messages), `projects/<id>`,
`memories/<sha256("memory:"+text)[:32]>`, `settings/app` (instructions, default model, tools), `settings/providers`
(provider list without API keys and model lists; with keys only when "Sync API keys" is on; without it each browser
keeps its own key). Local storage key `teknik.cloud.v1` holds the Cloud address, username, token, the raw key and the
sync state.

**Limits (env):** `CLOUD_QUOTA_MB` 100 per account (sync + backups), `CLOUD_MAX_UPLOAD_MB` 50, `CLOUD_GLOBAL_CAP_MB`
4096 for the whole server (past it sign-ups close and uploads get 507; reads still work), `CLOUD_BACKUPS_KEEP` 7,
`CLOUD_POW_BITS` 16. Idle accounts: `node cloud/cli.js idle` marks accounts idle for 335 days and deletes those idle
365 days that were marked at least 14 days before (any activity clears the mark). Not a cron: run by hand.

### 24.4 WebDAV folders and files

**WebDAV** (`WebDavTarget` in packages/cloud-client; backups only, no live sync). The folder holds `teknik-key.json`
`{format:'teknik-backup-key', version:1, kdf:{alg:'pbkdf2-sha256', iterations, salt}, key_check}` (the salt and a check
value, never the key) and one encrypted file per backup, `teknik-<kind>-<YYYYMMDDTHHMMSSZ>-<reason>-<6 hex>.tkc`, in
the blob format of 24.1. The first device makes the key file; later ones unlock with the same passphrase (a wrong one
is caught by the key check). Requests: `PROPFIND` (Depth 1), `MKCOL`, `PUT`, `GET`, `DELETE`, Basic auth. After each
upload only the newest backups of that kind are kept (Core: `TEKNIK_WEBDAV_BACKUPS_KEEP`, default 7; the app keeps 7).
In a browser the WebDAV server must allow CORS from the app's address; Core calls it from the server. The app keeps
the folder address and username in local storage `teknik.webdav.v1`, never the passphrase.

**Files.** Plain: JSON (`teknik-backup-<date>.json` from the app, `teknik-core-backup-<stamp>.json` from Core).
Encrypted (`.tkbackup`): `"TKP1" | salt[16] | iterations (uint32 BE) | blob` where blob is 24.1's format with a key
from PBKDF2-SHA256 over the file's passphrase; additional data `teknik-app-backup` (the app; plaintext is the app's
export JSON) or `teknik-core-backup` (Core; plaintext is the gzip JSON of 24.1). Everything needed to decrypt, except
the passphrase, is in the file. Core's import also accepts a TKC1 blob from its linked place, gzip, or plain JSON.

### 24.5 Teknik Core: Settings > Backups (`/api/cloud*`, scope `admin`)

| Method | Path | Body | Result |
|---|---|---|---|
| GET | `/api/cloud` | | `{linked:false}` or `{linked:true, kind:'cloud'|'webdav', url, username, include_secrets, include_files, schedule:'daily'|'off', last_backup_at, last_status, next_run_at, running}` (never the token, password or key) |
| POST | `/api/cloud/link` | `{kind:'cloud'|'webdav', url, username, password, passphrase, create?}` | `url` is required (400 without one). **cloud**: signs in (or creates the account, solving the proof of work), unlocks with the passphrase (sets the key check on a new account, 400 "does not match" on a wrong one). **webdav**: checks the folder (creating it with MKCOL if needed) and unlocks or creates `teknik-key.json`; private and LAN addresses are allowed because the owner typed them. Stores the token (or WebDAV password) and key encrypted with `TEKNIK_SECRET_KEY` (migration 015 `cloud_links`, 016 adds `kind`). Audit `cloud.link` |
| DELETE | `/api/cloud/link` | | signs this Core out (Cloud) and forgets the place |
| POST | `/api/cloud/export` | `{passphrase?, include_secrets?, include_files?}` | the backup as a download (`content-disposition`, `x-teknik-backup-name`): encrypted `.tkbackup` with a passphrase (8+ characters), plain `.json` without. Works with or without a linked place. Audit `cloud.export` |
| POST | `/api/cloud/import?mode=merge|replace&confirm=1` | the raw file | `{mode, counts}`; the passphrase of an encrypted file goes in the `x-teknik-backup-passphrase` header (URL-encoded), never in the address. 400 `confirm_required`, `passphrase_required`, `wrong_passphrase`, or `invalid_request` for an empty, damaged or foreign file. Same merge/replace rules as restore. Audit `cloud.import` |
| PATCH | `/api/cloud` | `{include_secrets?, include_files?, schedule?}` | the link view |
| GET | `/api/cloud/backups` | | `{data, keep, usage}` from the Cloud |
| POST | `/api/cloud/backups` | | backs up now: 201 `{id, size, counts}`; 409 `not_linked` ("Choose where backups go first.") / already running; 413 when the encrypted backup is over the Cloud's upload limit |
| POST | `/api/cloud/backups/:id/restore` | `{mode:'merge'|'replace', confirm:true}` | `{mode, counts}`. **merge** adds conversations, projects and files whose ids are not here, memories whose text is not here, Crew members by name (with their routines and tasks only when new), schedules by name; settings fill only what is unset. **replace** deletes this user's conversations, memories, projects, Crew and schedules (and files, if the backup has them) and writes the backup (uuids kept, serial ids renumbered with references fixed). Providers are matched by slug in both modes; a backup without keys never removes a key that is here. Audit `cloud.restore` |
| DELETE | `/api/cloud/backups/:id` | | `{deleted:true}` |

Daily schedule (Cloud and WebDAV): `core/cloud-backup.js` checks every 10 minutes and backs up links with `schedule='daily'` that are due
(next run 24 h after a success, 6 h after a failure). Not in backups: Core passwords, API keys of this Core, sessions,
2FA, computers and their tokens, connector logins, MCP servers, plugins, push subscriptions.

## 25. Device link: sign a program in by approving it in the app (2026-12-20, one-app plan)

Replaces copying a `tk_` key into the terminal, the Code view and the browser extension. The program shows a short
code; the owner approves it in Teknik (signed in with a browser session); the program then receives an ordinary scoped
API key (section 17). Shaped like OAuth device authorization (RFC 8628), in this file's error format. Built by WP-D5
(`core/api/device.js`, migration `017_device_links.sql`).

The program always talks to the Core address the user typed or chose. Nothing here has a default server.

| Method | Path | Auth | Body | Result |
|---|---|---|---|---|
| POST | `/api/device/start` | public | `{name, client, host?, scopes?}` | 201 `{device_code, user_code, verify_url, verify_url_complete, interval, expires_in}` |
| POST | `/api/device/token` | public | `{device_code}` | 200 `{api_key, key_id, name, scopes, core, user:{name}}` once approved; otherwise one of the errors below |
| GET | `/api/device/pending` | session | `?user_code=ABCD-EFGH` (optional filter) | `{data:[link]}` waiting links of the last 10 minutes, newest first |
| POST | `/api/device/:id/approve` | session | `{scopes?, name?}` | `{id, status:'approved', name, scopes}` |
| POST | `/api/device/:id/deny` | session | | `{id, status:'denied'}` |

**Start.**
- `name`: 1-80 printable characters, what the key will be called, for example `teknik CLI (laptop)` or
  `Teknik Code view (laptop)`. 400 `invalid_request` otherwise.
- `client`: `cli` | `code` | `extension` | `desktop` | `other`. Shown to the approver; it does not change rights.
- `host`: optional, up to 120 characters (the program's machine name), shown to the approver.
- `scopes`: an array of section 17 scope names, or `null` for full access. Unknown names: 400 `invalid_scope`.
  Omitted means `["chat","conversations","files","tools"]`. Recommended requests: the terminal (`teknik login`) asks
  for `null` and lets `--scopes` narrow it; the Code view and the extension ask for
  `["chat","conversations","files","tools"]`. (`memories` and `projects` are not scopes: both are inside
  `conversations`.)
- `device_code`: `tkd_` + 43 base64url characters (32 random bytes). Secret; Core stores only its sha256.
- `user_code`: 8 characters from `ABCDEFGHJKLMNPQRSTUVWXYZ23456789` (no I, O, 0, 1), shown as `ABCD-EFGH`. Case and
  dashes are ignored on input.
- `verify_url` = `<core>/link`, `verify_url_complete` = `<core>/link?code=ABCD-EFGH`, where `<core>` is this Core's
  public address (top of this file).
- `interval` = 5 (seconds between polls), `expires_in` = 600 (10 minutes).
- Limits: 10 starts per address per 15 minutes, and at most 20 waiting links per Core; past either, 429
  `rate_limited` with `retry_after` (seconds) in the error object.

**Token (polling).** The program polls every `interval` seconds until it gets a key or a final error.

| Status | `error.type` | Meaning | Program does |
|---|---|---|---|
| 400 | `authorization_pending` | not decided yet | keep polling |
| 429 | `slow_down` | polled sooner than `interval` | add 5 s to its interval, keep polling |
| 403 | `access_denied` | the owner denied it | stop, say so |
| 410 | `expired_token` | 10 minutes passed with no key delivered | stop, offer to start again |
| 400 | `invalid_grant` | unknown, malformed or already used `device_code` | stop |
| 429 | `rate_limited` | 30 `invalid_grant` answers from one address in 15 minutes | stop |

On approval nothing secret is stored. The key is created at the first successful `/api/device/token` call (the row
moves to `delivered` in the same transaction, so a second call gets `invalid_grant`). A link approved but never
collected expires without a key ever existing. `core` in the answer is the Core's public address; the program keeps
using the address it already has when they differ (it may be reaching the Core through a VPN name).

**Approve and deny** need a browser session (a key, even a full one, gets 403 `session_required`), so a key can never
mint another key this way. `scopes` on approve must be a subset of what was asked for (or any list, when full access
was asked); omitted keeps the request. `name` may be edited (1-80 characters). Deciding a link that is not `pending`:
409 `already_decided`; an expired one: 410 `expired_token`; unknown id: 404. Five wrong `user_code` filters in a row
from one session: 429 `rate_limited` for 15 minutes.

Link object (pending list): `{id, user_code, name, client, host, scopes, ip, user_agent, created_at, expires_at}`.
`scopes` is the request (`null` = full access, shown to the approver as "Full access").

**The app.** Core's SPA fallback serves `/link`; the app routes it (WP-D5) to a page that shows the program's name,
client, host, address and requested scopes, lets the owner untick scopes, and has Approve and Deny. Settings > API keys
lists waiting links at the top ("Link a device"). The desktop app may open `verify_url_complete` in its main window
for one click. Signed out, `/link` keeps the code through sign-in.

**Approve in the Teknik app (2026-12-22).** When the Core is the desktop app's own (`TEKNIK_DESKTOP_SECRET` is set)
and the program asks from this same computer (loopback socket, no `X-Forwarded-For`), there is no password page:
- `POST /api/device/start` adds `approve_in_app: true` to its answer (otherwise `false`). The program then says "Allow
  this in the Teknik app on this computer" and shows its code, with no `/link` button.
- `GET /api/device/here` (public) answers `{approve_in_app}` for the asking address. `/link` opened with no session on
  such a Core shows "Approve this in the Teknik app on this computer" with the code instead of a password form.
- The waiting link is an item of the approvals inbox (section 45, `GET /api/approvals`, session only): `{id:
  'device:<uuid>', kind:'device', title, code, client, name, scopes, arguments:{code, program, client, computer,
  address, scopes}, decisions:['once','refuse'], here, expires_at, ...}`. `title` is "Firefox wants to connect" (or
  Chrome, Edge, Brave, Opera) when `client` is `extension` and `name` starts with the browser, else "<name> wants to
  connect". `here` is true for a request from this computer to the desktop app's own Core: the app pops a sheet up
  over whatever is open (with the code, Deny and Allow); other requests only wait in the list and on `/link`.
- `POST /api/approvals/device:<uuid>/decide` with `{decision:'once'}` approves with the requested scopes,
  `{decision:'refuse'}` denies, `always` is 400 `always_not_available`. Session only, like approve and deny above.
  Answer `{id, decision, status:'allowed'|'refused', name, scopes}`.
Any program can start a request; only the owner's Allow in the signed-in app completes it. The code must match on both
screens, the link is single use and lives 10 minutes, as above.

The browser extension names itself `Firefox extension` or `Chrome extension` (client `extension`), so the app asks
"Firefox wants to connect". After the key arrives it pairs its own browser with that key (section 43).

**Audit:** `device.approve`, `device.deny`, and `key.create` with details `{via:'device_link', link_id, client}`.
Revoking works as for any key (section 17).

**Database** (`017_device_links.sql`): `device_links(id uuid pk, user_id null, device_hash text unique, user_code text,
name, client, host, requested_scopes text[] null, granted_scopes text[] null, full_access bool, status
'pending'|'approved'|'denied'|'delivered'|'expired', key_id null, ip, user_agent, created_at, expires_at, decided_at,
last_poll_at)`. An hourly sweep deletes rows older than 1 day.

## 26. Approvals inbox (2026-12-20, one-app plan)

One list of everything waiting for the owner's yes or no: Hands-on tool calls held by a live stream (section 4) and
Crew tasks with `status:'waiting_approval'` (section 15). Used by `teknik approvals`, `teknik decide` and the `teknik`
home screen; the app may use it for a badge. Built by WP-T2a (`core/api/approvals.js`).

| Method | Path | Scope | Body / query | Result |
|---|---|---|---|---|
| GET | `/api/approvals` | conversations | `?kind=conversation|crew_task` (optional) | `{data:[approval], count}` oldest first |
| POST | `/api/approvals/:id/decide` | conversations (+ crew for crew items) | `{decision:'refuse'|'once'|'always'}` | see below |

Approval object:
```json
{ "id":"conv:<conversation_id>:<call_id>" | "task:<task_id>" | "live:<live_id>:<request_id>",
  "kind":"conversation"|"crew_task"|"live",
  "tool":"pc_shell", "arguments":{...}, "title":"conversation title or task title",
  "conversation_id":"uuid"|null, "call_id":"call_1"|null, "task_id":12|null,
  "member":{"id":3,"name":"Ava","face":"fox"}|null,
  "live":true, "created_at":"..", "expires_at":".."|null,
  "decisions":["refuse","once","always"] }
```
- `arguments` is cut to 4000 characters of JSON (`{"truncated":true,"preview":"..."}` past that).
- Conversation items exist only while the stream that asked is waiting (they live in Core's memory; `expires_at` is
  10 minutes after the request, then the call is refused). To list them Core keeps, next to each waiting call,
  `{conversation_id, call_id, name, arguments, created_at}`. Non-stream sends never wait (section 4), so they never
  appear. A Core restart drops them (the streams are gone too).
- Crew items follow section 15: `live:false` after 10 minutes, `expires_at:null`, and still decidable.
- A key without `crew` sees only conversation items (no error). `decisions` leaves out `always` when it is not
  possible (a conversation tool that is not in the auto-approve list Core allows, for example MCP tools).

Decide:
- Conversation item: `once` = approve, `refuse` = deny, `always` = add the tool to `settings.auto_approve` (same rules
  as `PATCH /api/settings`) and approve. 200 `{id, decision, status:'allowed'|'refused'}`.
  400 `always_not_available` when the tool cannot be auto-approved.
- Crew item: same as `POST /api/crew/tasks/:id/decide`. 200 `{id, decision, status, live, result?}`. A key without
  `crew`: 403 `insufficient_scope`.
- 404 `not_found` when the item is gone (decided elsewhere, timed out, stream closed). 400 `invalid_request` for
  another decision word or a malformed id.
- Audit `approval.decided` with details `{decision, id, via:'inbox'}`.

**Remote plan additions (2026-12-20).**
- Every conversation item gains `computer`: the name of the computer the held call would run on (section 31), or
  `null` for tools that do not run on a computer. Crew items carry `computer:null`.
- `always` on a conversation item whose call runs on a computer stores `<tool>@<computer>` in `settings.auto_approve`
  (section 31), not the bare tool name.
- Kind `live` (section 35): an OpenCode permission request from a shared terminal session. Fields: `tool` = the
  request's `action` (OpenCode's permission name, such as `edit` or `bash`), `arguments` = `{resources, metadata}`
  (the 4000-character cut applies), `title` = the live session's title, `live_id`, `request_id`, `host`,
  `computer` (or null), `conversation_id` (the mirrored conversation, or null), `live:true`, `created_at`,
  `expires_at:null`, `decisions:["refuse","once","always"]`. `?kind=live` filters to them. Decide maps
  `once`->`once`, `always`->`always`, `refuse`->`reject` and sends a `permission_reply` command to the host
  (section 35); 200 `{id, decision, status:'sent'}`. The item disappears when the host reports `permission_resolved`
  (whoever answers first, the terminal or the app, wins; a later decide gets 404 `not_found`). A `view` session never
  creates live items. Audit `approval.decided` with `via:'inbox'` as for the other kinds, plus `live.decide`.

The existing per-place routes (`POST /api/conversations/:id/approvals`, `/api/crew/tasks/:id/decide`,
`/api/crew/approvals`) stay unchanged. Polling: clients poll `GET /api/approvals` no more than every 5 s. A later
`GET /api/events` (SSE) may replace polling; it is not part of this contract yet.

## 27. Conversations from the Code view: `source: "editor"` and `meta.folder` (2026-12-20, one-app plan)

Code view conversations join chat history the same way terminal sessions do (section 14). Built by WP-D4
(`core/api/cli.js`, migration `018_conversation_meta.sql`).

- Migration `018_conversation_meta.sql`: `ALTER TABLE conversations ADD COLUMN IF NOT EXISTS meta jsonb NOT NULL
  DEFAULT '{}'`. Every conversation answer (list, get, create, patch, external) includes `meta`.
- `meta` keys: `folder`: the project folder on the user's computer as an absolute path, 1-1024
  characters, no NUL or control characters (400 `invalid_request` otherwise). Core never opens it; it is shown in the
  app ("Open in Code" on the desktop, the folder name elsewhere). Unknown keys are ignored. Updates merge key by key;
  `null` removes a key.
- `meta.computer` (remote plan, section 31): the computer Hands-on runs on for this conversation, matching
  `/^[\w.@-]{1,80}$/`, or `null`/absent for "use the default". Any conversation may carry it; only Hands-on reads it.
- `meta.remote` (remote plan, sections 32 and 33): the ssh target the session ran on (`[user@]host[:port]` or an ssh
  config alias, as typed), 1-255 characters, same character rules as `folder`. `folder` is then a path on that
  remote. Shown as "on <host>"; Core never uses it.
- `PUT /api/conversations/external/:external_id` body gains `source?: 'cli'|'editor'` (default `cli`, anything else 400)
  and `meta?: {folder}`. `source` applies only when the call creates the conversation; an existing one keeps its
  source. `meta` is merged on every call (find, link or create). The title rule of section 14 covers both `cli` and
  `editor` conversations.
- `PATCH /api/conversations/:id` accepts `meta` with the same rules. `POST /api/conversations` accepts `source:'editor'`
  and `meta`.
- External ids from the Code view: conversation `editor:<uuid of the Code view's conversation>`; messages
  `ed:<that uuid>:<message id>` (and `ed:<uuid>:<message id>:<call id>` for tool results). The terminal plugin sends
  `meta.folder` = OpenCode's working directory with its conversation PUT.
- Own-AI mode (`app/js/backend-local.js`) stores the same `source` and `meta` fields on its conversation records.
- The app shows a "Terminal" badge for `cli` and a "Code" badge for `editor`.

## 28. `window.teknikNative` v2 (desktop shim, 2026-12-20, one-app plan)

`desktop/shim/teknik-native.js` is injected into every page the desktop app shows, including a Core's own web app on
a remote origin. It still grants no native powers: remote pages get no IPC capability. v2 adds actions that work by
**navigating** to fixed internal addresses, which Rust intercepts in the main window's `on_navigation`, cancels, and
handles itself. The page gets nothing back. Built by WP-D3.

```js
window.teknikNative = Object.freeze({
  app: 'teknik', apiVersion: 2,
  version: '0.8.0',                // the real app version, injected by Rust (v1 hard-coded 0.2.0)
  platform: 'linux'|'macos'|'windows'|'android',
  features: Object.freeze({ code: bool, coreHere: bool, coreHereOn: bool }),
  recentFolders: Object.freeze([ Object.freeze({ name: 'site', opened_at: '..' }) ]),   // max 10, newest first
  codeCore: 'https://core.example.com' | null,   // WP-U1: origin of the Core the Code view is signed in to (no key)
  changeServer(),                  // unchanged: start page with ?change=1
  openCode(folder?, opts?),        // folder: string path suggestion, optional; opts.link: see below
  openRecent(index, opts?),        // index into recentFolders; opts.newWindow, opts.link
  openComputer(section?),          // 'home'|'models'|'context'|'extras'|'connections'|'memory'|'health'|'logs'|'settings'
  openChat(conversation?),         // WP-U1: back to the chat page the main window showed last; 'new' or an id
});
```
- `features.code`: the Code view exists (desktop builds; false on Android). `features.coreHere`: this build can run
  Teknik Core on this computer (desktop builds). `features.coreHereOn`: it is turned on now. Pages show the Code item
  and the "This computer" button only when the matching flag is true. A page without `teknikNative` (browser, phone
  web app) or with `apiVersion` missing (v1 app) shows neither.
- `recentFolders` carries folder **names only** (the last path part). Full paths stay in Rust
  (`<app config>/code-recent.json`, `[{path, opened_at}]`, max 10), so a remote page never learns local paths.
- Internal addresses (`<local>` = `tauri://localhost/` on Linux/macOS, `http://tauri.localhost/` on Windows/Android):
  - `openCode(folder)` -> `<local>__native/code?folder=<encodeURIComponent(folder)>` (no folder: `<local>__native/code`)
  - `openRecent(i)` -> `<local>__native/code?recent=<i>`
  - `openComputer(s)` -> `<local>__native/computer#<s>` (unknown or missing section: `home`)
  - `openRecent(i, {newWindow: true})` -> `...?recent=<i>&window=new`; `opts.link` (a `tkd_` device code) adds
    `&link=<code>` to either `code` address
  - `openChat()` -> `<local>__native/chat`, `openChat('new')` -> `...chat?new=1`, `openChat(id)` -> `...chat?c=<id>`
- One window (WP-U1, supersedes the window rules below where they differ): the Code view (`code/index.html`) and
  This computer (`computer/index.html`) open **in the main window**, in place of the chat; a folder gets a `code-*`
  window of its own only through "Open in new window" (`window=new`). Rust gives the main window a one-time pass for
  the bundled page it is about to show; the main window's `on_navigation` refuses `code/` and `computer/` pages
  without it (other than a reload or section change of the page already shown). Every app command goes through one
  invoke gate (`native::command_allowed`): Code commands only from a bundled `code/` page (main or `code-*`),
  `core_here_*` only from the bundled `computer/` page in the main window, nothing from the chat or a remote Core.
  Leaving a page ends the terminals, language servers and ssh connections it started. `__native/chat` goes back to
  the last chat page (a Core page, or the bundled own-AI app as `index.html#/c/<id>`).
- The Code view uses the chat's AI: Rust adds `ai=own` or `ai=core&core=<origin of the last chat page>` to its
  address. When the chat is on a Core that `codeCore` does not name, the chat page (it has the session) starts a
  device link (`POST /api/device/start`, client `code`), approves it at once (`GET /api/device/pending?user_code=`,
  `POST /api/device/:id/approve`) and passes the `device_code` as `opts.link`; Rust adds `link=<code>` once and the
  Code view collects its own key with `POST /api/device/token`. The key never passes through the page or the URL.
- Rust rules: any `__native/*` navigation is cancelled. `code?folder=` always opens the native folder picker starting
  in that folder; nothing opens without the user choosing. `code?recent=<i>` opens that recent folder directly (the
  path came from Rust's own list); an index out of range does nothing. A folder already open focuses its window
  (label `code-<first 8 hex of sha256(path)>`). At most one picker at a time; extra requests while one is open are
  dropped. `computer` opens or focuses the `computer` window, only when `coreHereOn`; otherwise it opens the
  "Run Teknik Core on this computer" first-run choice. Unknown `__native` paths do nothing.
- Single-instance arguments on a second launch: `--code <dir>` (opens a Code window for that folder, no picker: the
  user typed it), `--open <conversation id>` (main window shows that conversation), `--minimized` (autostart; no
  window, tray only).
- Code windows talk to Rust through their own capability (`capabilities/code.json`) and are not covered by this shim.
  Their "Continue in chat" navigates the main window to `<core>/c/<id>` (Core mode) or `index.html#/c/<id>` (own AI).
- **RD2 (2026-12-21) supersedes the page names above.** The start page (`connect.html`) and This computer
  (`computer/index.html`) are no longer pages of their own: both are parts of the one app (`index.html`, section 41).
  `changeServer()` still goes to `connect.html?change=1`, which now only redirects to `index.html#/setup/change` (the
  first-run sheet in change mode); `computer/index.html#<section>` redirects to `index.html#/models/this/<section>`.
  `openComputer(s)` -> `__native/computer#<s>` as before (sections gain `folders`); Rust shows the bundled
  `index.html#/models/this/<s>` in the main window (setting `location.hash` when the app page is already shown).
  The invoke gate is as strict as before, only the page moved: `core_here_*` and `os_notify` only from the bundled
  app page (`native::page_kind` = `Page::App`: not `code/`, `quick/`, `computer/`, `shell/`, `__native` or
  `connect.html`) in the main window; never from a remote origin, a local Core on 127.0.0.1 included.
- **Updates (RD2).** `autoUpdates` (bool, or `null` without the app's data), `checkUpdates()` ->
  `__native/updates?check=1` (asks before anything is downloaded), `setAutoUpdates(on)` -> `__native/updates?auto=1|0`
  (the same switch as the Teknik menu item; `updates.json`). Shown in Settings > General.

## 29. Core pack: Teknik Core for the desktop app, downloaded on demand (2026-12-20, one-app plan)

The desktop app downloads the Core runtime only when the owner picks "Run Teknik Core on this computer". Built by
WP-D6a (CI, `desktop/scripts/prepare-core-pack.mjs`, `desktop/src-tauri/src/core_here/pack.rs`); WP-D6b runs it.

**Where.** The manifest sits next to the app's update feed: the feed URL (built-in from `tauri.conf.json`, or
`TEKNIK_UPDATE_URL`, or `updates.url` in the app's `updates.json`) with its last path part replaced by
`core-pack.json`, and the signature at the same URL + `.sig`. Forks and mirrors that override the feed get their own
packs with no other setting.

**Files in a release.**
- `TeknikCorePack-<target>.tar.gz` for each target: `linux-x86_64`, `linux-aarch64`, `windows-x86_64`,
  `windows-aarch64`, `darwin-aarch64`, `darwin-x86_64` (Tauri updater target names).
- `core-pack.json` and `core-pack.json.sig`.

**Manifest** (`core-pack.json`):
```json
{ "format":"teknik-core-pack", "schema":1, "version":"0.8.0", "pub_date":"2026-12-20T00:00:00Z",
  "node":"20.20.2",
  "files":{ "linux-x86_64":{"url":"TeknikCorePack-linux-x86_64.tar.gz",
                            "sha256":"<64 lowercase hex>","size":58123456} } }
```
- `url` is relative to the manifest URL (the normal case, so mirrors work), or an absolute `https://` URL. Anything
  else: refused.
- `version` must equal the app's own version (version lock). A manifest for another version is refused with "This
  Teknik Core pack is for version X; this app is Y". `schema` other than 1: refused (newer app needed).
- `size` is the exact byte count of the `.tar.gz`; `sha256` is of the `.tar.gz` bytes.

**Signature.** `core-pack.json.sig` is made by `tauri signer sign` with the updater key (the same key as the app's
updater artifacts): base64 of a minisign signature file. The app verifies it in Rust (`minisign-verify`) against the
public key in `tauri.conf.json` `plugins.updater.pubkey`, over the exact manifest bytes, **before** parsing any field.
Bad or missing signature: nothing is downloaded. The manifest signature covers every `sha256`, so the tarballs are not
signed one by one.

**Download and unpack.**
- Download to `<app data>/core-pack/<version>.partial/pack.tar.gz` with HTTP Range resume; abort past `size`; check
  `size` and `sha256` at the end (mismatch: delete and say so).
- Unpack into `<version>.partial/`, then rename to `<app data>/core-pack/<version>/`.
- Entries with absolute paths, `..`, links, or device files are refused (the whole pack is rejected).
- Keep the two newest versions; delete older ones only after the new one has started once.

**Tarball layout.**
```
pack.json            {"format":"teknik-core-pack","version":"0.8.0","target":"linux-x86_64","node":"20.20.2"}
node/bin/node        (node/node.exe on Windows; a universal binary is not needed: one pack per macOS arch)
teknik/              the Core runtime bundle (same contents as core-app's bundle/teknik today, laid out like the
                     repo: core/, app/, packages/ incl. packages/core-runtime/, migrations/, node/, node_modules/)
```
`pack.json` must match the manifest's `version` and the target, else the pack is rejected.
Built by `node desktop/scripts/prepare-core-pack.mjs build --out <dir>` (all six targets on one Linux runner: the
bundle is pure JavaScript and WebAssembly, only Node differs) and checked by `... verify --dir <dir> --pubkey <key>`.
In CI (`apps.yml` job `core-pack`) a v* tag signs with the GitHub secrets `TAURI_SIGNING_PRIVATE_KEY` and
`TAURI_SIGNING_PRIVATE_KEY_PASSWORD` (the updater key; no separate pack key, so the app needs no second public
key); other runs sign with a throwaway key made in the job.

**Running.** Rust starts `node/bin/node teknik/packages/core-runtime/main.js --data <data dir> --resources teknik`
with `std::process::Command` (no shell plugin) and the same environment the Core app sets today (`TEKNIK_DB=pglite`,
`TEKNIK_PGLITE_DIR`, `TEKNIK_ENV_FILE`, `TEKNIK_DESKTOP_SECRET`, port, data dir). After an app update the old pack
keeps running until the new one is verified, then restarts it at a quiet moment or next start. No pack is ever
downloaded unless the owner turned the choice on.

## 30. The `teknik` command: config files and conventions (2026-12-20, one-app plan)

`packages/cli` (WP-T1 and later). Node 20+, no dependencies. Nothing here has a built-in Core or provider address:
`teknik setup` and `teknik login --core <url>` ask, and own-AI mode starts empty.

**Folders.**

| What | Linux / macOS | Windows | Override |
|---|---|---|---|
| Config | `~/.config/teknik/` | `%USERPROFILE%\.config\teknik\` | `TEKNIK_CONFIG_DIR` |
| Data (local store, CLI files, Node) | `~/.local/share/teknik/` | `%LOCALAPPDATA%\Teknik\` | `TEKNIK_HOME` |

The config folder is the same on every OS on purpose: the OpenCode plugin and `opencode.json` read
`~/.config/teknik/code.env` and `code.key` there. With `TEKNIK_CONFIG_DIR` set (tests), the compatibility files below
are written there too, and plain `opencode` will not see them.

**Files in the config folder.**

| File | Mode | Written by | Contents |
|---|---|---|---|
| `cli.json` | 644 | `teknik` | profiles and preferences, never secrets (below) |
| `credentials.json` | 600 | `teknik` | secrets per profile (below) |
| `code.env` | 600 | `teknik`, old `code.sh` | `TEKNIK_API_KEY=tk_...` and `TEKNIK_CORE=<url>` lines (compatibility, read by the plugin) |
| `code.key` | 600 | `teknik`, old `code.sh` | the current Core profile's key alone (`opencode.json` uses `{file:~/.config/teknik/code.key}`) |
| `provider.key` | 600 | `teknik` | the current own-AI profile's provider key alone (for the OpenCode provider entry in own-AI mode) |

`cli.json`:
```json
{ "version":1, "current":"home",
  "profiles":{
    "home":{"kind":"core","core":"https://core.example.net","user":"owner","key_id":7,"scopes":null,"added_at":".."},
    "mine":{"kind":"local","provider":{"preset":"openai","base_url":"https://api.example.com/v1","model":"gpt-x"},"added_at":".."} },
  "prefs":{"color":"auto","updates":{"auto":true,"url":null},"opencode":{"version":null}} }
```
Profile names `[a-z0-9][a-z0-9_-]{0,31}`. `kind` is `core` or `local`. `scopes` copies what the device link granted
(`null` = full). `prefs.updates.url` replaces the release feed for `teknik update` (also `TEKNIK_UPDATE_URL`);
with neither set, `teknik update` uses the feed the CLI was installed from (recorded by the installer in
`$TEKNIK_HOME/cli/source.json` `{url}`), and says so when there is none, never guessing. `prefs.opencode.version`
overrides the pinned OpenCode (also `TEKNIK_OPENCODE_VERSION`).

`credentials.json`: `{"version":1, "profiles":{"home":{"api_key":"tk_..."}, "mine":{"provider_key":"sk-..."}}}`. On
POSIX, if its mode allows group or other access, `teknik` sets it back to 600 and warns. Writes are atomic
(temp file + rename) for every file here.

**Reading the old setup.** When `cli.json` does not exist and `code.env` does, the first run imports it: a profile
`default` of kind `core` with `core = TEKNIK_CORE` and the key `TEKNIK_API_KEY` (if `code.key` exists and differs, the
`code.key` value wins: that is what OpenCode used). `code.env` and `code.key` are never deleted.

**Keeping old readers working.** Whenever the current profile is a Core profile, `teknik` rewrites `code.env` (those two
lines) and `code.key`. Switching to an own-AI profile leaves them alone and writes `provider.key`.

**Environment** (each wins over the files for one run): `TEKNIK_PROFILE`, `TEKNIK_CORE` + `TEKNIK_API_KEY` (a one-off
Core without a profile; both needed), `TEKNIK_CONFIG_DIR`, `TEKNIK_HOME`, `TEKNIK_UPDATE_URL`,
`TEKNIK_OPENCODE_VERSION`, `TEKNIK_PLUGIN`, `NO_COLOR`, `TERM=dumb`, `TEKNIK_NO_TUI=1` (same meanings as section 23).
`teknik code` (WP-T6) also reads `TEKNIK_PLUGIN_OPTIONS` (JSON merged into the Teknik plugin's options),
`TEKNIK_OPENCODE_BIN` (use this OpenCode, never install it), `TEKNIK_OPENCODE_INSTALLER`, `TEKNIK_LOCAL_STORE` (the
plugin's own-AI store adapter module), `TEKNIK_DESKTOP_BIN` and `TEKNIK_BIN_DIR` (where `teknik-code` goes), and
records in `prefs.opencode.plugin` whether `opencode plugin add` worked. Details: `packages/cli/README.md`.

**Data folder.** `cli/` (the command's files, `source.json`), `node/` (Node fetched by an installer, when the system
has none), `local/` (own-AI store: `index.json`, `conversations/<id>.json`, `memories.json`, `projects.json`,
`settings.json`; atomic writes), `queue/` (messages waiting to be mirrored to a Core).

**Command conventions.**
- Every command takes `--help` and `--json`. With `--json`, the result goes to stdout as one JSON value (lists as
  `{data:[...]}`), errors go to stdout as `{error:{message,type,code}}`, and nothing else is printed to stdout.
- Exit codes: 0 ok, 1 failed, 2 bad usage, 3 not set up or signed in (run `teknik setup` / `teknik login`),
  4 needs a Teknik Core (own-AI profile; the message names the feature), 5 the Core refused (401/403), 130 interrupted.
- `teknik --features --json` prints `{version, commands:[{name:'teknik chats', features:['chats.manage', ...]}]}`,
  the ids from `packages/features/registry.json`. `test/parity-surfaces.test.js` compares the two (wave 3).
- `teknik login` uses section 25 with `client:'cli'`, `name:'teknik CLI (<hostname>)'`. It prints the code and
  `verify_url_complete`, opens it in the browser only when asked (`--open`), and polls.

**Installing it (WP-I1).** `install/teknik.sh` (Linux, macOS) and `install/teknik.ps1` (Windows) ask what to set up,
nothing preselected; each choice is also a flag: `--cli` (this command), `--code` (the coding agent), `--core-here`
(Teknik Core on this computer, x86_64 Linux), `--server` (a Core server with Docker). Without a terminal and without
a choice they exit 2 naming the flags; `--core-here` also needs an explicit model choice (`--main`, `--models`,
`--all`, `--skip-models`), `--yes` never means "the defaults". A Core serves its copy at `/install/teknik.sh` and
`/install/teknik.ps1` with its own address filled in (`__TEKNIK_CORE_URL__`); the website copy has none and asks
(`--core URL`). Steps are the old addresses, unchanged scripts with the same flags (`INSTALL_ALIASES` in
`core/api/system.js`, mirrored by `step_address` in teknik.sh): `/install/core.sh`, `/install/engine.sh`,
`/install/node.sh` = `core-here` (`computer/install.sh`, which takes `--core URL` when not served by a Core),
`/install/code.sh` = `code` (`computer/code.sh`), `/install/self-host.sh` = `server` (`install/self-host.sh`). Run
from a checkout, teknik.sh uses the checkout's files. The command's files come from `<core>/install/cli-manifest.json`
(the update feed shape in `packages/cli/README.md`; names `cli-<dest with / as ->`, files at `/install/files/<name>`,
every `.js` and `package.json` under `packages/cli` plus `vendor/providers/{index.js,package.json}`), `--feed URL`,
`--from-checkout DIR` or `--from-source` (`--repo`, `--branch`); they land in `$TEKNIK_HOME/cli` with `source.json`
`{url, from, installed_at}` (`url` null when not from a feed) and a wrapper `~/.local/bin/teknik` (`TEKNIK_BIN_DIR`)
or `%LOCALAPPDATA%\Teknik\bin\teknik.cmd`. Node: `TEKNIK_NODE`, else the system's if 20+, else
`$TEKNIK_HOME/node` (fetched from nodejs.org when missing). `--dry-run` prints `plan:` lines and changes nothing.

**The desktop app's own files** (Rust, `<app config dir>` of `sh.teknik.app`): `credentials.json` (mode 600,
`{"version":1,"core":{"url":"..","api_key":"tk_..","key_id":7,"name":".."}}`, read by the Code view through
`code_credentials_get/set/clear`, never localStorage), `code-recent.json` (section 28), `updates.json` (section 23),
`imported.json` (one-time imports from the old editor and Core app, WP-D7).

**Own-AI mode (WP-T4).** `packages/local-core` (ES module, no imports) is the own-AI backend of both the app and
`teknik`: the Core-shaped `/api/*` answers, the turn loop with `remember`/`recall`, export/import and the Teknik
Cloud sync adapter. The app's copy `app/js/local-core/index.js` is synced by `bin/sync-providers.sh` and checked by
`test/local-core.test.js`. `packages/local-store` keeps the `local/` folder:

| File | Contents |
|---|---|
| `index.json` | `{version, next_message_id, conversations:[conversation without messages]}` |
| `conversations/<id>.json` | `{version, conversation, messages}`; ids outside `[A-Za-z0-9_-]` use `h-<sha256[:40]>.json` |
| `memories.json` | `{version, next_id, data:[{id, text, created_at}]}` |
| `projects.json` | `{version, data:[project with files]}` |
| `settings.json` | `{version, settings:{instructions, default_model, tools}, providers_item?}` (`providers_item`: the app's synced provider list, kept as it came) |
| `sync-state.json` | `{cloud:{cursor, items}, core:{"<core url>":{"<conversation id>":"<updated_at>"}}}` |

Files are mode 600 and written atomically; writers take a `.lock` folder (stale after 10 s). Records are the same as
the app's IndexedDB records. Own-AI settings are shared by all own-AI profiles; each profile is one provider
(model ids `<profile>::<model>`). Conversations mirrored by the OpenCode plugin have `source:'cli'`, `external_id`
and `meta.folder`, as on a Core (section 27). Sync settings: `cli.json` `"sync":{cloud:{url, username, last_sync_at,
last_error}, webdav:{url, username, last_backup_at, last_error}}`, `credentials.json` `"sync":{cloud:{token, key},
webdav:{password, key}}` (key = the raw AES key; never the passphrase). `teknik sync core` sends each conversation
as `external_id` `teknik-local:<id>` and each message as `teknik-local:<message id>` (section 27's import, so pushing
again updates in place). `teknik export` writes the app's export (`format: teknik-local-export`) or, encrypted, the
app's `.tkbackup` (24.4); with a Core profile it is the Core's backup (24.5).

## 31. Which computer Hands-on uses (2026-12-20, remote plan R1)

Plan: `docs/plans/remote.md` section 4. Built by WP-R1 (2026-12-20): migration 019, `nodes.resolveTarget`,
`core/api/computers.js`, the app's banner picker and chips, `teknik chat --computer` and `teknik computers default`.
Before it, Hands-on used the first connected computer that had the tool, for every user.

**Ownership.** Migration `019_node_token_owner.sql`: `ALTER TABLE node_tokens ADD COLUMN IF NOT EXISTS user_id bigint
NULL REFERENCES users(id) ON DELETE CASCADE`; existing rows get the owner (`TEKNIK_OWNER`, default `owner`).
`core/api/pair.js` fills it from `node_pair_codes.user_id`; `node bin/teknik.js node-token` sets the owner.
`auth.checkNodeToken` returns `{id, name, user_id}`. `nodes.list({userId})` and every target choice see only that
user's computers; `/api/status` `nodes` is filtered the same way. A user who owns no computer gets no `pc_*` tools.

**Names (0.10.4).** Every computer name matches `/^[\w.@-]{1,80}$/` (`core/computer-name.js`). `safeComputerName`
turns anything else into one: an old `"<host> (this computer)"` loses the suffix, accents are dropped, other runs of
characters become `-` ("Gaming PC" is `Gaming-PC`), empty falls back to `computer`. It is applied by
`auth.createNodeToken`, pairing, the hello frame (`nodes.js`, for Engines and desktop apps from before 0.10.4), the
desktop app's own Core (`packages/core-runtime`) and the Engine; `nodes.fixTokenNames()` renames saved token rows once
at start. "this computer" is a label the app shows beside the name (`app/js/this-computer.js`) when the computer's
`capabilities.local` is true and the page talks to a Core on loopback; it is never part of the name.

**Model count (0.10.4).** `capabilities.installed` in hello and in every `models` frame:
`{count, names[<=100], loaded|null, ctx:{<id or role>: tokens}}`, the model files in the Engine's model store (never
the model server's ids, which also hold the roles and services). `/api/engines` and `/api/computers` carry it as
`installed`, plus `local`. The app (`app/js/model-count.js`) and `teknik` (`packages/cli/lib/model-count.js`) count from
it everywhere: "1 model, loaded", "3 models, 1 loaded". `ctx` is what `core/context-fit.js` fits each chat request to
(oldest whole turns first, long tool results shortened; the system prompt, the latest user turn and pending tool calls
stay); a model server's own "exceeds the available context size" refusal teaches Core the size for one retry.

**Choice.**
- `conversations.meta.computer` (section 27): string matching `/^[\w.@-]{1,80}$/`, or null.
- `settings.default_computer`: same rule, or null. `PATCH /api/settings` validates it (400 `invalid_request`). A name
  that is not connected is accepted (it may be offline).

**Resolution** (`nodes.resolveTarget({userId, conv, settings})` -> `{node|null, name|null, reason}`), once per turn:
1. `conv.meta.computer`, else `settings.default_computer`, when set: that computer if it is connected for this user
   and has tools (`reason:'ok'`), else `{node:null, name, reason:'offline'}`. Never another computer.
2. Neither set: the one connected computer of this user with tools (`reason:'ok'`); none: `reason:'none'`; more than
   one: `{node:null, name:null, reason:'ambiguous'}`.
- `offline` and `ambiguous` turns still run without `pc_*` tools; the system prompt tells the model which computer is
  offline, or to ask the owner to pick one. A `pc_*` call that still arrives fails with
  `your computer <name> is offline` (or `pick a computer for Hands-on first`).
- `nodes.pickToolNode(name, {userId, target})`: the old one-argument call keeps working for Crew templates, filtered
  by `userId` when given.

**Where the name shows.**
- SSE `tool_call` and `tool_result` events gain `computer` (string or null). Stored `messages.tool_calls[i].computer`
  (jsonb, no migration). `waitApproval` info and `GET /api/approvals` conversation items gain `computer` (section 26).
- The system prompt names the computer and its workspace.

**Auto-approve per computer.** `settings.auto_approve` entries are `pc_shell`, `pc_write_file` (every computer, as
before) or `<tool>@<computer>` with the tool one of those two and the name matching `/^[\w.@-]{1,80}$/`
(`APPROVABLE` in `core/settings.js`). A call on computer C is auto-approved when the list has `<tool>` or `<tool>@C`.
"Always" from an approval stores `<tool>@<computer>`.

**Model serving** (WP-R1c). Which computers' models a user may chat with (`upstream.modelNodes`): their own computers,
plus the computers of the Core owner (`TEKNIK_OWNER`) while the owner's `settings.share_computer_models` is true (the
default; boolean, only the owner may change it: others get 403 `forbidden`; the app's Settings, Permissions, "Share my
computers' models"). A computer owned by any other user serves only that user. `upstream.route`, `available`,
`listModels`, `send` and `sendRaw` take the user id (chat, Hands-on, Crew, schedules, `/v1/*`, voice, images); without
one no computer serves. `/v1/models` and `/api/status` list only those computers' raw models, `via` names only such a
computer, and the "no computer serves this model" errors count only them. The Image Studio (`images.info`, jobs) and
the image tools use the same set. The public `/health` `nodes_online` stays a plain count.

**API** (`core/api/computers.js`; owner only: other users get 403 `forbidden`, like `/api/engines`).

| Method | Path | Scope | Body | Result |
|---|---|---|---|---|
| GET | `/api/computers` | `computers` or `conversations` | | `{data:[computer], default: name|null}` |
| PUT | `/api/computers/default` | `computers` | `{name: string|null}` | `{default}`; same rules and effect as patching `default_computer` |

Computer object: `{name, online, version, workspace, sandbox, tools: bool, files: bool, roots:[{id,label,write}],
sessions: bool, connected_at}`. The list holds connected computers plus the default when it is offline
(`online:false`, other fields null or false). Sorted by name.

**Clients.** The app: Hands-on banner "Hands-on on [computer]" (patches `meta.computer`, or keeps it for the first
send of a new chat), offline and ambiguous states in the banner, an "on <name>" chip on tool cards, "Run on <name>?"
on approvals, a default computer row in Settings. CLI: `teknik chat --computer <name>`, `/computer [name]` in the REPL
(patches `meta.computer`), `teknik computers default [name]`, `[on <name>]` on tool lines. Own-AI profiles: Hands-on
needs a Core (exit 4, unchanged).

## 32. `teknik code --ssh`: the AI key stays here (2026-12-20, remote plan R2)

Plan: `docs/plans/remote.md` sections 3.5 and 5. Built by WP-R2 (`packages/cli/ssh/*`, `packages/cli/commands/code.js`,
`packages/cli/commands/remote.js`).

```
teknik code --ssh <target>[:/path] [--install] [--share[=view]] [-- opencode args]
teknik remote install <target> [--yes] [--node-from-nodejs-org] [--json]
teknik remote --version --json          (both sides; also run by the probe)
teknik code --tunnel <id> [dir] [-- opencode args]   (remote side, hidden, run only by the local side)
```

**Targets** (shared with section 33). `[user@]host[:port]`, an ssh config alias, `ssh://[user@]host[:port][/path]`,
IPv6 in brackets. A path after `:` (or in the URL) must be absolute or start with `~/`. Refused (exit 2, "not a valid
ssh target"): empty, longer than 255 characters, starting with `-`, containing whitespace, control characters,
`'`, `"`, `;`, `` ` ``, `$`, `|`, `&`, `<` or `>`. The target is always passed after `--`.

**ssh argv.** The system `ssh` (`TEKNIK_SSH_BIN` overrides), always `-o ServerAliveInterval=15 -o
ServerAliveCountMax=3`; on POSIX also `-o ControlMaster=auto -o ControlPath=<TEKNIK_HOME>/run/ssh/%C -o
ControlPersist=60` (folder mode 0700), never on Windows. Never `StrictHostKeyChecking=no`, never `-i`, and `~/.ssh`
changes only in `teknik remote key-setup` after a yes (below). R2 keeps ssh's own prompts (it runs in a terminal); the
probe adds `-o BatchMode=yes` and, on a terminal, tries once more without it. When the environment has `SSH_ASKPASS`
and `SSH_ASKPASS_REQUIRE=force` (the desktop app sets both when it runs `teknik remote install`, section 33
"Prompts"), BatchMode is never added: ssh asks through that program.

**Errors** (WP-U4, 2026-12-21). An ssh exit 255 is explained from its stderr, the same way in `packages/cli/ssh/ssh.js`
`explainSsh` and `desktop/src-tauri/src/remote/explain.rs` (reason, then what the message says):
`host_key_changed` ("REMOTE HOST IDENTIFICATION HAS CHANGED": not connected, ask the owner, `ssh-keygen -R <host>`
only once the change is understood; never an override), `host_key` (host key not accepted), `auth_key`
("Permission denied (publickey)": only keys work there; key setup), `auth` (password or passphrase refused, or too
many keys; key setup), `unreachable` (cannot resolve, refused, timed out, no route, reset), `askpass` (the askpass
program could not run). Anything else shows ssh's last line.

**Key setup** (WP-U4). `teknik remote key-setup <target> [--yes] [--json]`:
1. Keys are looked for as `~/.ssh/{id_ed25519,id_ecdsa,id_ed25519_sk,id_ecdsa_sk,id_rsa}.pub`; only `.pub` files are
   read, and a line counts only when it is one line of `<ssh-*|ecdsa-sha2-*|sk-*> <base64> [comment]`.
2. None: "Make one at ~/.ssh/id_ed25519 with ssh-keygen?" (`--yes` answers; no terminal and no flag: exit 2 naming
   `--yes`). Runs `ssh-keygen -t ed25519 -f ~/.ssh/id_ed25519 -C <user>@<host>` (`TEKNIK_SSH_KEYGEN_BIN` overrides),
   which asks for the optional passphrase on the terminal; with no terminal it adds `-N ""` and says the key has no
   passphrase. An existing `~/.ssh/id_ed25519` or `.pub` is never replaced (exit 1).
3. Prints the public key line.
4. "Add this public key to ~/.ssh/authorized_keys on <target>?" Then `ssh-copy-id -i <pub> [-p port] [section 32
   opts] -- <dest>` when `ssh-copy-id` is on PATH, not on Windows and `TEKNIK_SSH_BIN` is unset
   (`TEKNIK_SSH_COPY_ID_BIN` overrides); otherwise ssh without BatchMode runs
   `sh -c 'umask 077; D="$HOME/.ssh"; F="$D/authorized_keys"; mkdir -p "$D" && chmod 700 "$D" && touch "$F" &&
   chmod 600 "$F" || exit 3; K=<quoted key>; if grep -qxF "$K" "$F"; then echo TEKNIK-KEY-PRESENT; exit 0; fi;
   <newline if the file does not end in one>; printf '%s\n' "$K" >> "$F" && echo TEKNIK-KEY-ADDED'` (one line per
   step in the real script).
`--json`: `{key_setup:true, key, created, public_key, host, added, already, method:'ssh-copy-id'|'ssh'|null}`.

**Remote command.** Always `sh -lc '<script>'` where the script is
`T=$(command -v teknik || echo "$HOME/.local/bin/teknik"); exec "$T" <args>` and every argument is quoted for POSIX
sh (`'` -> `'\''`). The remote side prints the sentinel `\x1eTEKNIK <KIND> 1\n` (KIND `VERSION`, `TUNNEL`, `RPC`)
before any protocol output; readers drop every byte before the first sentinel.

**Probe.** `teknik remote --version --json` prints after its sentinel
`{"version":"<cli version>","protocol":{"tunnel":1,"rpc":1},"platform":"linux"|"darwin","arch":"..","node":"v20.x",
"home":"/home/me","opencode":"2.6.4"|null}`. The local side needs `protocol.tunnel >= 1`; otherwise (or when `teknik`
is missing: exit 127 or no sentinel) it offers to install.

**Install** (`teknik remote install`, also offered by `--ssh`). Asks "Install teknik <version> on <host> into
~/.local/share/teknik/cli and ~/.local/bin/teknik?"; `--yes` / `--install` answer it; with no TTY and no flag, exit 2
naming `--install` (or `--yes`). Sends a ustar stream written in Node of this CLI's own files (the same file set as
`/install/cli-manifest.json`, section 30) to `sh -c 'umask 022; ... tar -xf - -C <dir>.partial && mv ...'`, then
writes the wrapper and `source.json` `{url:null, from:'ssh', installed_at}`. Needs Node 20+ on the remote; if
missing, says so and fetches Node from nodejs.org on the remote only after a second yes or `--node-from-nodejs-org`.
Never fetches anything from a Teknik server. `--json` result: `{installed:true, version, host, path}`.

**Ticket.** Local side picks `<id>` (16 hex), `P` (random in 49152-65535), `T` (32 random bytes, base64url) and
writes, through `ssh <target> sh -c 'umask 077; mkdir -p ~/.config/teknik/tunnels && cat > ~/.config/teknik/tunnels/<id>.json'`:
`{"v":1,"url":"http://127.0.0.1:<P>","token":"<T>","kind":"core"|"local","models":{"<id>":{"name":".."}},
"from":"<local hostname>","expires_at":"<now + 2 min, ISO>"}`.
The remote side (`--tunnel <id>`) reads and deletes it at once, refuses it (exit 1, "this ssh ticket is not usable")
when missing, expired, `v` unknown, or (POSIX) its mode allows group or other access.

**Session.** `ssh -t -o ExitOnForwardFailure=yes -R 127.0.0.1:<P>:127.0.0.1:<L> [opts] -- <target> "<remote cmd>
code --tunnel <id> <path> -- <args>"`, stdio inherited. Exit 255 with "remote port forwarding failed" on stderr: new
P, new ticket, retry, at most 5 tries. When ssh exits: stop the proxy, best-effort delete the ticket, exit with ssh's
code. On the remote, `code --tunnel` builds a one-off profile `{kind:'core', core:url, api_key:T, oneOff:true}`,
sets `TEKNIK_CORE`, `TEKNIK_API_KEY=T` and `OPENCODE_CONFIG_CONTENT` (the `teknik` provider with
`baseURL:<url>/v1`, `apiKey:"{env:TEKNIK_API_KEY}"`, the ticket's models, and the Teknik plugin with `core:<url>`),
never rewrites the remote user's `opencode.json` or `cli.json`, and prints "AI from <from> through ssh".

**Proxy** (`packages/cli/ssh/proxy.js`, local, `127.0.0.1:0` = port L).
- `Authorization: Bearer <T>` compared in constant time, else 401 `{error:{type:'unauthorized'}}`. The `x-api-key`
  header is accepted the same way. Requests are at most 25 MB (413 otherwise). Responses stream through unchanged
  (SSE included); hop-by-hop headers are dropped; the caller's `Authorization` is replaced, never forwarded.
- Core profile: forwards to `profile.core` with `Authorization: Bearer <tk_ key>`. Allowed (method, path), all others
  403 `{error:{type:'not_through_tunnel'}}`:

| Methods | Paths |
|---|---|
| GET, POST | `/v1/chat/completions` (POST), `/v1/models` (GET) |
| GET | `/api/status`, `/api/me`, `/api/settings`, `/api/memories`, `/api/files/*`, `/api/projects*` |
| GET, POST, PUT, PATCH | `/api/conversations*` (no DELETE) |
| POST | `/api/tools/web_search/run`, `/api/tools/fetch_url/run`, `/api/tools/remember/run`, `/api/tools/recall/run`, `/api/tools/generate_image/run` |
| any | `/api/schedules*`, `/api/crew*`, `/api/approvals*`, `/api/live*` |

  Never: `/api/keys*`, `PATCH /api/settings`, `/api/engines*`, `/api/computers*`, `/api/device*`, `/api/security*`,
  `/api/admin*`, `/api/providers*`, any `pc_*` tool.
- Own-AI profile: `/v1/chat/completions` and `/v1/models` go to `provider.base_url` with the provider key (Anthropic
  kind: `/v1/messages` with `x-api-key`, translated as the own-AI client does). The `/api/*` subset the Teknik plugin
  uses is answered locally from `packages/local-store` with the `STORE_METHODS` mapping of `clientFromStore`
  (`packages/opencode-plugin/lib.js`); everything else 403 `not_through_tunnel`. Conversations land in this
  computer's own-AI history with `source:'cli'`, `meta.folder` (the remote path) and `meta.remote` (section 27).
- The proxy connects only to the profile's Core URL or provider base URL.

**Never on the remote:** the `tk_` key, the provider key, the Core or provider address. Only T and
`http://127.0.0.1:<P>`.

**Exit codes** (section 30): 2 bad target or missing `--install` without a TTY, 3 no profile, 1 ssh or install
failure (message names the ssh stderr line), ssh's own code otherwise.

## 33. `teknik remote --stdio`: remote folders for the Code view (2026-12-20, remote plan R3)

Plan: `docs/plans/remote.md` section 6. Helper built by WP-R3a (`packages/cli/remote/*`), desktop side by WP-R3b
(`desktop/src-tauri/src/remote/*`, `desktop/code/src/adapter-remote.js`). The AI, its key and every prompt stay in
the local Code view; only file, search, git and language-server traffic crosses ssh.

**Transport.** The desktop runs `ssh -T [section 32 opts] -- <target> "<remote cmd> remote --stdio"` with the askpass
environment below (only when the `teknik-askpass` program is missing: `-o BatchMode=yes`, so ssh fails instead).
The helper writes `\x1eTEKNIK RPC 1\n`, then NDJSON JSON-RPC 2.0 on stdout (one message per line, at most 64 MB a
line; longer lines are a protocol error that closes the connection). stdin carries requests the same way. stderr is
the helper's log (the desktop keeps the last 50 lines for `remote-closed`). stdin EOF: the helper stops its language
servers and exits 0. Requests may run concurrently; responses carry the request `id`.

**Methods.** Parameters keep the camelCase `desktop/code/src/adapter-tauri.js` sends to the matching Tauri command;
results and error strings are exactly those of `desktop/src-tauri/src/code/*.rs` (the Rust source is authoritative;
the strings below are copied from it). Paths are absolute paths on the remote.

| Tauri command | Method | Params | Result |
|---|---|---|---|
| (new) | `hello` | `{client:'teknik-desktop', version, protocol:1}` | `{protocol:1, version, platform, hostname, home, features:{fs:true, search:true, git:true, lsp:true, pty:false}}` |
| `list_dir` | `fs.listDir` | `{dir}` | `[{name, path, dir}]` |
| `read_file` | `fs.readFile` | `{path}` | string |
| `write_file` | `fs.writeFile` | `{path, text}` | null |
| `create_file` | `fs.createFile` | `{dir, name}` | path |
| `create_dir` | `fs.createDir` | `{dir, name}` | path |
| `rename_path` | `fs.rename` | `{path, newName}` | path |
| `remove_path` | `fs.remove` | `{path}` | null |
| `search` | `search` | `{root, query, caseSensitive, max}` | `[{path, line, col, text}]` |
| `git_run` | `git.run` | `{cwd, args}` | `{code, stdout, stderr}` |
| `lsp_start` | `lsp.start` | `{command, args, cwd}` | id (integer) |
| `lsp_send` | `lsp.send` | `{id, message}` | null |
| `lsp_stop` | `lsp.stop` | `{id}` | null |
| event `lsp-message` | notification `lsp.message` (helper -> desktop) | `{id, message}` | |
| event `lsp-exit` | notification `lsp.exit` (helper -> desktop) | `{id}` | |
| (new) | `$/cancel` (notification) | `{id}` | cancels a running `search`; that request then answers with the hits found so far |
| (new) | `shutdown` | `{}` | null, then the helper exits |
| `pty_*` | not over RPC (protocol 1) | | `pty.*` names are reserved |

Parity rules:
- `fs.listDir`: a symlink counts as `dir` when it points at a folder. Order: folders first, then by name compared
  lowercased.
- `fs.readFile`: over 20 MB: `This file is too large to open in the editor (over 20 MB).`; not UTF-8:
  `This file is not text (or not UTF-8), so it cannot be opened here.`
- Names (`createFile`, `createDir`, `rename`): `"<name>" is not a valid name` when empty after trimming, `.`, `..`, or
  containing `/` or `\`; `<name trimmed> already exists` when taken (create is exclusive; rename stays in the same
  folder). Other failures: the OS error text.
- `fs.remove`: recursive for folders; a symlink is removed, never followed.
- `search`: empty query returns `[]`. `max` is capped at 10000. Walk order and filtering follow the Rust `ignore`
  crate's defaults: hidden files and folders (name starting with `.`) skipped; `.gitignore`, `.git/info/exclude` and
  the global git excludes apply only inside a git repository; `.ignore` files apply everywhere. Files over 2 MB, and
  files with a NUL byte in the first 8000 bytes, are skipped. At most one hit per line (the first match); `col` counts
  characters from 1; `text` is the line cut to 300 characters; lines are read as lossy UTF-8. Stops at `max` hits.
- `git.run`: first argument one of `status diff show add restore commit branch switch log rev-parse`, else
  `git <name> is not allowed here`; the other `git_check_args` rules and messages (`bad argument`, `bad branch name`)
  as in `git.rs`. Runs `git -c core.quotepath=off -c color.ui=false <args>` in `cwd` with `GIT_TERMINAL_PROMPT=0`,
  `GIT_OPTIONAL_LOCKS=0`, stdin closed.
- `lsp.start`: spawn failure `could not start <command>: <error>`. `lsp.send`: the helper adds the `Content-Length`
  framing; unknown id `language server is not running`. `lsp.message` carries the body only, unframed.

**Errors.** `-32000` with `message` = the exact Rust error string; `-32601` unknown method (the desktop hides that
feature); `-32602` bad params; `-32700` a line that is not JSON. `protocol` is an integer; new methods are additive;
`hello.features` says what the desktop may show.

**Terminal.** Not over RPC: the desktop opens a local PTY running
`ssh -t [opts] -- <target> "cd '<cwd>' && exec \"${SHELL:-sh}\" -l"` (no BatchMode since WP-U4: it is a real
terminal, so when the connection is not shared yet ssh asks there).

**Prompts** (WP-U4, 2026-12-21; `desktop/src-tauri/src/remote/askpass.rs`, `askpass_wire.rs`,
`src/bin/teknik-askpass.rs`). Each ssh run the app starts (the helper, `remote_install`'s `teknik remote install`,
`remote_key_install`, `remote_key_create` with a passphrase) gets its own listener on `127.0.0.1:0` and a token of
32 random bytes (64 hex), and the environment `SSH_ASKPASS=<app folder>/teknik-askpass[.exe]`,
`SSH_ASKPASS_REQUIRE=force`, `TEKNIK_ASKPASS_PORT`, `TEKNIK_ASKPASS_TOKEN` (Windows without `DISPLAY` also gets
`DISPLAY=localhost:0`, which older OpenSSH needs before it uses askpass). `TEKNIK_ASKPASS_BIN` overrides the program.
- `teknik-askpass` is a separate small program bundled next to the app (not the app: single-instance would take it).
  ssh runs it with its prompt as the only argument. It sends one line
  `{"v":1,"token":"<T>","prompt":"<ssh's prompt>","hint":"<SSH_ASKPASS_PROMPT>"}` and reads one line back:
  `{"ok":true,"answer":"..."}` (prints it, exit 0) or `{"ok":false}` (exit 1: ssh treats it as cancelled). Lines
  are at most 64 KB; a wrong token or version gets `{"ok":false}` and never reaches the window. Without the two
  variables it answers nothing.
- Kinds: `hostkey` ("authenticity of host" / "continue connecting"), `confirm` (`SSH_ASKPASS_PROMPT=confirm`),
  `passphrase`, `password`, `text` (anything else, answered as a secret). For `hostkey` and `confirm` the only
  answers ssh gets are `yes` (exactly what the person chose) or `no`; nothing in the app answers them on its own. A
  changed host key never reaches askpass (ssh refuses it) and is explained, never overridden.
- Event to the window that started the run: `remote-askpass {id, kind, prompt, host}` (`prompt` is ssh's text,
  unchanged). The window answers with `remote_askpass_answer(id, answer|null)`; only that window can answer an id.
  After 10 minutes the question is cancelled. Either way `remote-askpass-done {id}` follows. Answers are kept
  nowhere; the listener closes when the run ends (for a folder window: when its connection closes).
- `remote_connect`'s 60 s timeout does not run while a question is open, and restarts when it is answered.
- POSIX: ControlMaster (section 32) shares the signed-in connection, so the terminal and other windows for the same
  host within `ControlPersist` do not ask again. Windows OpenSSH has no ControlMaster: each window asks.
- `ConnectError` also has `target` (as typed), `reason` (with `kind:'ssh'`: the section 32 "Errors" reasons) and
  `key_help` (true for `auth`, `auth_key`, `askpass`: the window offers "Set up an SSH key").
- A run that waits for its output (install, key commands) is done when the program exits and its stdout closes, not
  when stderr closes (a ControlPersist master keeps stderr open in the background).

**SSH key setup in the app** (WP-U4). "Use an SSH key for this computer" in the Open remote folder dialog, and "Set up
an SSH key" on the connect error when `key_help`. Commands (the Code view only, the same gate as `window_target`):
`remote_key_status() -> {keys:[{path, pub_path, kind, public_key}], default_path, can_create, askpass}` (section 32
key rules; only `.pub` files read); `remote_key_create(passphrase|null) -> key` (`ssh-keygen -q -t ed25519 -f
<default_path> -C <user>@<host>`, `-N ""` only when there is no passphrase; a passphrase reaches ssh-keygen through
askpass, never in argv, and only ssh-keygen's passphrase questions get it; never over an existing file);
`remote_key_install(target, pubPath) -> {added, already, method, key}` (`pubPath` must be one of the found keys;
section 32's ssh-copy-id or `sh -c` script, no BatchMode, ssh's questions through askpass to the calling window).
`TEKNIK_SSH_DIR` and `TEKNIK_SSH_KEYGEN_BIN` override the folder and program (tests).

**Desktop commands** (Rust, owned by the calling window; the `code-*` capability covers remote windows).
`remote_connect(target) -> {hello}`, `remote_call(method, params) -> value`, `remote_disconnect()`,
`remote_pty_spawn(cwd, cols, rows) -> id` (existing `pty-data`/`pty-exit` events and `pty_write/resize/kill`),
`remote_recent() -> [{target, path, opened_at}]`, `code_open_remote(target, folder)`. Events to the owner window:
`remote-lsp-message {id, message}`, `remote-lsp-exit {id}`, `remote-closed {reason, log}`. Window label
`code-<first 8 hex of sha256("ssh:" + target + "\n" + path)>`, URL `code/index.html?remote=<target>&folder=<path>`
(both URL-encoded). Closing the window kills its ssh. Recents: `<app config dir>/code-remotes.json`
`{"version":1,"data":[{target, path, opened_at}]}`, newest first, at most 10. A missing helper (exit 127 or no
sentinel) makes the window offer "Install teknik on <host>", which runs the local `teknik remote install <target>
--yes --json` (section 32) when there is a local `teknik`, else shows that command. Nothing is installed silently.

**Code view.** `adapter-remote.js` has every function of `adapter-tauri.js`; `main.js` picks it when `?remote=` is
set. `fileUri(path)` is `file://<remote path>` (the language server runs there). Credentials, `hostName` and updates
stay local. Conversations from a remote folder carry `meta.folder` (remote path) and `meta.remote` (section 27).

Built by WP-R3b (2026-12-20). Details the desktop side settled: `remote_connect` returns `{hello, target, host}` and
rejects with `{kind: bad_target|ssh|missing_helper|protocol|timeout|closed, message, host, log, can_install,
install_command}`; it refuses a target other than the window's own `?remote=` (a local folder's window reaches no
host). `remote_call` accepts only the methods above (plus `hello`, `shutdown`), checks `git.run` arguments locally
first, and sends `$/cancel` for a window's running `search` when it starts another. One extra command,
`remote_install(target)`, runs the local `teknik remote install <target> --yes --json` after the user presses
"Install teknik on <host>". The terminal's ssh also gets `-o BatchMode=yes`. A target with a port goes to ssh as
`ssh://[user@]host:port` (OpenSSH reads `host:port` as a host name). `test/fixtures/fake-remote-helper.js` stands in
for the helper through `TEKNIK_SSH_BIN`.

## 34. A linked computer's folders from the app (2026-12-20, remote plan R4)

Plan: `docs/plans/remote.md` section 7. Built by WP-R4 (`node/engine/files.js`, `core/api/computer-files.js`,
`app/js/computer-files.js`). Owner only, scope `computers`, every write and run audited.

**Roots** (set only on the computer). `workspace` (the node workspace, `write:true`) always exists. Extra roots:
`~/.config/teknik/engine.json` `folders:[{path, label?, write?}]` (`write` defaults to true), edited with
`teknik core settings folders add <path> [--label L] [--read-only]`, `folders rm <path>`, `folders list`, or the
computer's own settings page. Root ids: `workspace`, then `f1`, `f2`, ... in list order. Core can never add a root.
Every path is `root:relative`; the node resolves it against the root's realpath and refuses anything whose realpath
leaves the root (`..`, absolute paths, symlinks), code `outside_root`.

**Ops** (`files` frames, section 10). `args` always has `root`; `path` is relative to it (`''` or `.` = the root).

| op | args | result | limits |
|---|---|---|---|
| `roots` | | `[{id, label, write}]` | |
| `list` | `{root, path}` | `{path, entries:[{name, dir, size, mtime_ms}], truncated}` | 2000 entries, folders first |
| `read` | `{root, path}` | `{path, text|null, binary, size, mtime_ms, sha256}` | over 2 MB: `text:null, binary:false` (not an error); a NUL byte in the first 8000 bytes or not UTF-8: `text:null, binary:true` |
| `write` | `{root, path, text, base_sha256?, create?}` | `{path, size, mtime_ms, sha256}` | 2 MB (`too_large`); code `changed` when `base_sha256` differs from the file now; `exists` when `create` and it exists; `read_only` on a read-only root |
| `search` | `{root, path, query, case_sensitive, max}` | `[{path, line, col, text}]` | the section 33 `search` rules, paths relative to the root; module `packages/cli/remote/search.js` copied to `node/engine/search.js` (kept identical by `test/remote-search-sync.test.js`) |
| `git_status` | `{root, path}` | `{branch, upstream|null, ahead, behind, files:[{path, index, work}]}` | from `git status --porcelain=v2 -b`; code `not_a_repo` |
| `git_diff` | `{root, path, file, staged}` | `{text, truncated}` | 200 KB |
| `run` | `{root, cwd, command, timeout_s}` | `{code, output, truncated, timed_out}` | `bash -lc` like `pc_shell` (bwrap binds that root read-write), output 100 KB, `timeout_s` 1-600 (default 120) |

Error codes in `files_result.code`: `outside_root`, `not_found`, `no_root`, `read_only`, `changed`, `exists`,
`too_large`, `not_a_repo`, `bad_args`, `failed`.

**Core API** (`core/api/computer-files.js`). `:name` is a connected computer of the caller.

| Method | Path | Body / query | Result |
|---|---|---|---|
| GET | `/api/computers/:name/roots` | | `{data:[root]}` |
| GET | `/api/computers/:name/files` | `?root=&path=` | the `list` result |
| GET | `/api/computers/:name/file` | `?root=&path=` | the `read` result |
| PUT | `/api/computers/:name/file` | `{root, path, text, base_sha256?, create?, confirm?}` | the `write` result |
| POST | `/api/computers/:name/search` | `{root, path, query, case_sensitive?, max?}` | `{data:[hit]}` |
| GET | `/api/computers/:name/git` | `?root=&path=` | the `git_status` result |
| GET | `/api/computers/:name/git/diff` | `?root=&path=&file=&staged=0|1` | the `git_diff` result |
| POST | `/api/computers/:name/run` | `{root, cwd, command, timeout_s?, confirm:true}` | the `run` result |

- A write without `base_sha256` to a file that exists needs `confirm:true` (400 `confirm_required`); `run` always does.
- HTTP mapping: 403 `forbidden` not the owner; 403 `insufficient_scope` no `computers`; 404 `not_found` computer not
  connected (also another user's computer); 409 `not_supported` the computer did not announce `files`; node codes:
  `outside_root`/`bad_args` 400, `no_root`/`not_found` 404, `read_only` 403, `changed`/`exists` 409 (`changed` also
  returns the current `sha256`), `too_large` 413, `not_a_repo` 409, `failed` 502; node timeout 504.
- Audit: `computer.files.write {computer, root, path, size}`, `computer.run {computer, root, cwd, command, code}`
  (never the output or file text).

**Clients.** App page `#/computers/<name>` (registry `computer.files` gains `pages:["computers"]`), mobile first
(390x844): root picker, breadcrumbs, file list, viewer and editor with the conflict message, git panel with diffs,
Run box with a confirm dialog. Entry points: Settings > Computers "Open files" and the Hands-on banner "Browse". CLI:
`teknik computers files <pc> [root:path]`, `teknik computers cat <pc> <root:path>`, `teknik computers edit <pc>
<root:path>` (`$EDITOR` on a temp copy, then PUT with `base_sha256`), `teknik computers run <pc> [--root r] [--cwd p]
-- <cmd>`.

Built by WP-R4 (2026-12-20). Details settled while building: the page is the path `/computers/<name>` (like
`/live/<id>`; `?root=&path=` keeps the place, and an old `#/computers/<name>` link is rewritten to it); the sidebar
lists the owner's computers with `files` under "Your computers"; the "Open files" entry is on Settings > Computers. The
`computer.run` audit detail carries the exit code as `exit` (the audit log drops any key matching `code`), plus
`failed: <code>` when the node refused. `run` in a read-only root only runs inside bwrap (the root bound read-only);
without the sandbox it is refused with `read_only`. Without `confirm` or `base_sha256` the Core sends the write as
`create`, and the node's `exists` becomes 400 `confirm_required`. `list` shows hidden files. `git_status` only lists
files under `path` (`-- .`), with paths relative to the root; `git_diff` of an untracked file shows it as all new.
Roots are read from `engine.json` on every op and re-announced (a second `hello`) within 30 s of a change, so
`teknik-core settings folders add|rm|list` (also `teknik-core folders ...`) needs no restart.

Desktop (WP-R4b). The desktop app's in-process engine (`packages/core-runtime`) keeps its list in its own
`settings.json` as `sharedFolders` (the `folders` shape) and passes it to `startNode` as `opts.folders()`. It is
edited only in the This computer window, Settings > Shared folders (`#folders`), through the runtime's local
control API (127.0.0.1, per-run token): `GET /shared-folders` -> `{workspace, folders}`, `POST /shared-folders/add
{path, label?, readOnly?}`, `POST /shared-folders/remove {path}`, with the `foldersAdd` rules (the disk root and the
home folder are refused, 400). A change is announced at once (`node.refreshRoots()`, a second `hello`). No
`engine_admin` op reads or writes `sharedFolders` (`settings.set` keeps its own keys). The window has no native folder
picker, so the folder is typed as a path.

## 35. Live sessions: watch and steer a terminal session from the app (2026-12-20, remote plan R5)

Plan: `docs/plans/remote.md` section 8. Built by WP-R5a (`core/live.js`, `core/api/live.js`, the OpenCode plugin,
`app/js/live.js`) and WP-R5b (`teknik chat --share`, `teknik live`). Scope `conversations` for every route; sessions
are visible only to the user who made them. Sessions live in Core's memory: a Core restart ends them (the mirrored
conversation keeps the transcript; a host that then gets 404 creates a new session).

**Routes.**

| Method | Path | Who | Body | Result |
|---|---|---|---|---|
| POST | `/api/live` | host (an API key) | `{kind:'code'|'chat', mode:'full'|'view', title, folder?, host?, remote?, computer?, conversation_id?, agent:{name, version}}` | 201 `{id, mode, expires_idle_s:120}` |
| GET | `/api/live/:id/host` | host, same key id | | SSE: `event: command`, `data: {seq, type, ...}`; `: ping` every 15 s |
| POST | `/api/live/:id/events` | host, same key id | `{events:[event]}` (1-200 events, at most 256 KB) | `{ok:true, last_seq}` |
| GET | `/api/live` | viewer, same user | | `{data:[summary]}` newest first |
| GET | `/api/live/:id` | viewer | | summary plus `events` (the last 500) |
| GET | `/api/live/:id/stream` | viewer | | SSE `id: <seq>`, `event: <type>`, `data: <event>`; `Last-Event-ID` resumes from the buffer; `ended` is the last event |
| POST | `/api/live/:id/input` | viewer, mode `full` | `{type:'message', text}` (1-32 KB) or `{type:'interrupt'}` | 202 `{ok:true}` |
| DELETE | `/api/live/:id` | host or viewer | | `{ended:true}`; the terminal session itself keeps running |

- `id`: 22 characters base64url, random. `kind` `chat` needs `conversation_id`. Text fields (`title` 200, `folder`
  1024, `host` 255, `remote` 255, `computer` 80) are validated like section 27.
- Summary: `{id, kind, mode, title, folder, host, remote, computer, conversation_id, agent, state:'idle'|'busy'|'ended',
  waiting: <open permission requests>, started_at, last_event_at}`.
- Host routes with another key id, or a session of another user: 404 `not_found`. Input in a `view` session: 409
  `view_only`. More than 5 open sessions for a user: 429 `too_many_sessions`. An ended session: 404 `not_found` for
  host routes and input, 200 for GET (with `state:'ended'`) until it is dropped 10 minutes later.

**Events, host -> Core.** Every event is `{type, ...}`; Core assigns `seq` (1, 2, ...) and `at` (ISO). Text fields
are cut to 16 KB, `input_preview`/`output_preview`/`metadata_preview` to 4000 characters.
- `hello {agent, version, folder, host, model}`
- `user_message {text, from:'terminal'|'app'}`
- `text {part_id, delta}`, `text_end {part_id}`, `reasoning {part_id, delta}`
- `tool {call_id, name, input_preview, status:'running'|'ok'|'error', output_preview?, subagent?}`
- `permission {request_id, action, resources:[string], metadata_preview}` (ignored in a `view` session),
  `permission_resolved {request_id, reply:'once'|'always'|'reject', by:'terminal'|'app'}`
- `status {state:'idle'|'busy', step?}`
- `end {reason}` (final; Core then sends `ended` to viewers)
Unknown types: 400 `invalid_request` for the whole call. Core adds `ended {reason}` itself when it ends a session.

**Commands, Core -> host** (`data` of `event: command`). `message {seq, type:'message', id, text}`,
`permission_reply {seq, type:'permission_reply', request_id, reply}`, `interrupt {seq, type:'interrupt'}`,
`stop {seq, type:'stop', reason}`. The host acts on each once (by `seq`).

**Approvals.** Each open `permission` is an approvals-inbox item of kind `live` (section 26).

**Limits and lifecycle.** 5 open sessions per user; a ring buffer of 2000 events or 2 MB per session (oldest dropped;
a resume from before the buffer starts at its oldest event). The host must open `/host` within 30 s of POST and post
an event at least every 60 s (`status` serves as a heartbeat); with no host stream for 120 s Core ends the session
(`reason:'host_gone'`). Revoking the host's key closes `/host` (`auth.trackKeyRequest`) and ends the session
(`reason:'revoked'`). DELETE: `reason:'stopped'` and a `stop` command to the host. Audit: `live.start {id, kind,
mode}`, `live.input {id, type, length}` (never the text), `live.decide {id, request_id, reply}`, `live.stop {id, by}`.

**Hosts.**
- `teknik code --share[=view]` (default `full`): merges `share:{mode}` into the plugin options
  (`TEKNIK_PLUGIN_OPTIONS`); prints "Shared with <core> (your account). The app can send messages and approve.
  /unshare stops." (view: "The app can watch."). The plugin maps OpenCode events (`SESSION_EVENTS`,
  `permission.asked`, `permission.replied`) to the events above, answers commands with `session.prompt`,
  `permission.reply({requestID, reply})` and `session.interrupt`, and adds `/share`, `/share view`, `/unshare`.
  Through section 32 these calls go through the tunnel proxy. Own-AI profiles: exit 4.
- `teknik chat --share[=view]` (Core profile; own-AI exits 4): `kind:'chat'` with `conversation_id`; an app message
  is submitted as if typed. Hands-on approvals stay conversation items (section 26).
- `teknik live [list | watch <id> | send <id> <text> | stop <id>]` is a viewer.

**App.** Page `#/live/<id>` (registry `live.watch` gains `pages:["live"]`): transcript with tool cards, inline
approval buttons, a composer (not in `view`), Interrupt and "Stop sharing", a header with folder, host and computer.
The sidebar shows a "Live" entry while `GET /api/live` (polled every 10 s) is not empty.

**Built by WP-R5a (2026-12-20).** `core/live.js` (hub), `core/api/live.js` (routes), approvals kind `live` in
`core/api/approvals.js`, the OpenCode plugin (`createLiveShare` in `packages/opencode-plugin/lib.js`), `teknik code
--share[=view]`, and `app/js/live.js` + `app/live.css` (page `/live/<id>`, sidebar "Live" list). Details fixed while
building:
- OpenCode 2.6.4's `permission.reply` takes `{sessionID, requestID, decision}` (the HTTP route's params plus body), so
  the plugin sends the reply word as `decision`. `permission.asked` data is the request (`id`, `sessionID`, `action`,
  `resources`, `metadata`); `permission.replied` is `{sessionID, requestID, reply}`.
- `teknik code --share` puts `share:{mode}` in the child's `TEKNIK_PLUGIN_OPTIONS` (never in `opencode.json`) and runs a
  private server (`--standalone`, as for `--continue`); the plugin reads `share` from its options or from that variable.
- `/host` lines carry `id: <seq>`; a reconnecting host may send `Last-Event-ID` or `?after=<seq>` to skip commands it
  has, otherwise unacknowledged commands are sent again (the host acts on each `seq` once). The viewer stream with no
  `Last-Event-ID` (or `?after=`) replays the whole buffer.
- A live approval item leaves the list as soon as it is decided (a second decide is 404); the host's
  `permission_resolved` then removes it for good.
- Text parts are `part_id = <assistantMessageID>:<ordinal>`; tool calls in subagent sessions carry `subagent` (the agent
  name). An app message is shown as `user_message {from:'app'}` when OpenCode enqueues it.

**Built by WP-R5b (2026-12-20).** `teknik chat --share[=view]`, `/share [view]` and `/unshare` in the REPL
(`packages/cli/commands/chat.js`; the host is `createChatShare` in `packages/cli/commands/live.js`, the same protocol as the
plugin's `createLiveShare`), and `teknik live [list | watch <id> | send <id> <text> | interrupt <id> | stop <id>]`.
Details fixed while building:
- A chat is shared with `kind:'chat'`, `agent:{name:'teknik chat'}`, `host` (this computer's name) and its
  `conversation_id`; sharing a new REPL creates the conversation first. `/new` while shared ends that session and
  shares the new conversation the same way. Leaving the REPL ends sharing (`end {reason:'exit'}`).
- Each REPL turn maps to events: `user_message {from}`, `status busy`, `text`/`reasoning` with `part_id = t<turn>:<n>`
  (a new part after each tool call), `tool` running/ok/error, `status {state:'busy', step:'waiting for your OK: <tool>'}`
  while a Hands-on call waits, then `text_end` and `status idle`.
- Hands-on approvals are not sent as `permission` events (they stay conversation items in the inbox). While shared,
  the REPL's own question checks the inbox (every `TEKNIK_POLL_MS`, default 1 s) and goes away with "answered in the
  app" once the item is decided elsewhere.
- An app `message` waits until the REPL is at its prompt (never mid-turn or mid-question), is shown as
  `> <text>  (from the app)` and sent as if typed. `interrupt` stops the answer in progress like Ctrl+C. `stop` prints
  "Sharing was stopped from the Teknik app. This chat keeps running here."
- `teknik live watch` prints each event as it comes (`--json`: one JSON line each, then a summary), resumes with
  `?after=<seq>` after a dropped stream, and ends on `ended`. Ids may be a unique start (4 or more characters).
- `packages/cli/router.js` string flags may set `bare` (the value when given with no `=value`), so `--share` and
  `--share=view` both parse.

## 36. Sessions on a linked computer (2026-12-20, remote plan R6)

Plan: `docs/plans/remote.md` section 9. Built by WP-R6, after a spike that fixes how `teknik code --headless` runs
OpenCode 2.6.4 without a TTY (the result is recorded here by WP-R6).

**On the computer.** `engine.json` `sessions: true` turns it on (default off; `teknik core settings set sessions on`
or the computer's settings page; Core cannot). `hello.capabilities.sessions` (section 10) reports `{on, opencode,
teknik}`; the app offers sessions only when `on` and both versions are present.

**API.** `POST /api/computers/:name/sessions` (scope `computers`, owner only) `{root, path, prompt?, mode:'full',
confirm:true}`. 400 `confirm_required` without `confirm`; 409 `sessions_off` when the computer has `sessions` off or
lacks `teknik`/OpenCode; path rules as section 34. Core then:
1. mints an API key for the owner, scopes `["chat","conversations","tools"]`, name `Session on <pc> (<folder>)`,
   `expires_at` = now + 24 h. Migration `020_api_key_expiry.sql`: `ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS
   expires_at timestamptz`; `checkApiKey` refuses expired keys; an hourly sweep revokes them (the section 17 NOTIFY
   applies). `GET /api/keys` items gain `expires_at`.
2. sends `{t:'session_start', id, cwd, core, key, prompt, mode}` (`cwd` resolved by the node from root and path;
   `core` = Core's public address, section "Core's public address").
3. waits up to 60 s for `session_started {id, live_id}` and answers 201 `{id, live_id, computer, folder}`;
   `session_failed {id, message, code}` -> 502 with that message (the key is revoked); timeout -> 504 (key revoked).

**Engine** (`node/engine/sessions.js`). Runs `teknik code --headless --share=full <cwd>` with `TEKNIK_CORE` and
`TEKNIK_API_KEY` in the child's environment only (never on disk, never in argv), at most 3 at once; reads the
`live_id` the child prints on its first stdout line `{"live_id":".."}`; `session_stop {id}` kills it; when the child
exits it sends `session_ended {id, code}`.

**Ending.** When the live session ends (any reason in section 35) or the node reports `session_ended`, Core revokes
the minted key and sends `session_stop`. `GET /api/computers/:name/sessions` lists `{data:[{id, live_id, folder,
started_at}]}`; `DELETE /api/computers/:name/sessions/:id` stops one.

**Clients.** App: "Start a coding session here" on the computer's files page (confirm dialog), then `#/live/<id>`.
CLI: `teknik computers session <pc> <root:path> [--prompt text]`.

**Built by WP-R6 (2026-12-20).** Spike result: OpenCode 2.6.4 does have `opencode serve`. `teknik code --headless`
runs `opencode serve --stdio --hostname 127.0.0.1 --port 0` in the folder. The server prints `{"url"}` on its first
line, takes a random `OPENCODE_PASSWORD` (basic auth, user `opencode`), and exits when its stdin closes. The plugin
loads when the folder is first used: `--headless` asks `GET /api/command` with `x-opencode-directory` until the
plugin has shared itself. With `share:{mode:'full'}` in its options the plugin opens the live session, and
`--headless` finds it in `GET /api/live` (kind `code`, this folder, started after the run began). It prints
`{"live_id"}` on its first stdout line and sends the first message (`TEKNIK_SESSION_PROMPT`) as a live `message`
input. It then follows `GET /api/live/:id` and stops OpenCode when the session ends or the key stops working.
`--headless --probe` prints `{teknik, opencode}` versions (the engine's capability check).
The config comes through `OPENCODE_CONFIG_CONTENT` (provider `teknik`, key `{env:TEKNIK_API_KEY}`, model
`teknik/coder`). The plugin list holds `"-teknik"` plus the Teknik plugin entry. The `"-teknik"` entry drops a copy
the user's own `opencode.json` may already load, because OpenCode keeps the first of two plugins with the same id.
Differences from the text above:
- `session_start` carries `{id, root, path, core, key, prompt, mode}`, and the engine resolves the folder itself
  (codes `no_root`, `read_only`, `outside_root`, `not_found`).
- The engine prefers the Core it is linked to (`engine.json` `core`) over `core` in the frame.
- Core takes the live session whose key is the minted key. Any other live id is a failure (502).
- The capability is `sessions: {on, opencode, teknik}` from the engine; Core keeps `sessions` (boolean) and
  `session_info`.
- The app asks only on folders it can change (read-only roots show no button). On a computer with sessions off it
  says how to turn them on there.
- Limits: 3 per computer (429 `too_many`); the user's live limit applies too.
- Timeouts can be set with `TEKNIK_SESSION_START_TIMEOUT_S` (Core) and `TEKNIK_SESSION_CHILD_TIMEOUT_MS` (engine).
- The OpenCode plugin's shared context reads `GET /api/settings` only when the key allows it, because a session key
  has no `admin` scope.

**Session context** (WP-R7, 2026-12-20). The key stays without `admin`; instead `session_start` also carries
`instructions`: the owner's custom instructions (`settings.instructions`, at most 8000 characters, `''` when none)
and no other setting. The engine passes non-empty instructions to the child as `TEKNIK_PLUGIN_OPTIONS`
`{"instructions": ...}`; `teknik code --headless` merges that into the Teknik plugin's options (as it does for any
`TEKNIK_PLUGIN_OPTIONS`), and the plugin's `instructions` option is used in the session's context whenever
`GET /api/settings` cannot be read (a key that can read it uses the live settings). Tests: the last test of
`test/teknik-cli-sessions.test.js` (the frame), its headless test (the plugin options), `test/engine-sessions.test.js`
(the child's environment), `test/cli-plugin.test.js` (the context).
Tests: `test/computer-sessions-core.test.js`, `test/engine-sessions.test.js` (fake `teknik`,
`test/fixtures/fake-teknik.js`), `test/teknik-cli-sessions.test.js` (fake `opencode serve`),
`test/computer-sessions-app.test.js` (390x844), and the nightly OpenCode workflow step against real OpenCode.

## 37. Native OS features of the desktop app (2026-12-21, one-app plan S8, WP-U2b)

Desktop builds only (`desktop/src-tauri/src/os`, `#[cfg(desktop)]`). Settings in `<app config>/os.json`:
`{"notifications": false, "badge": true, "quickAsk": "", "openWith": false}` (missing file: these defaults). Shown in
the app (RD2) in Settings > Notifications (notifications, badge), Settings > Shortcuts (Quick ask) and Settings >
General (Open in Teknik, Start Teknik when I sign in), each part shown only when `teknikNative.os` exists.

**Shim additions (section 28 stays valid).** `window.teknikNative` gains, all by navigation, never IPC:
```js
os,                              // null without the app's data; else frozen {notifications, badge, quickAsk, quickAskError,
                                 //   openWith, can: {notifications, badge, quickAsk, openWith, jumpList}}
setOs(key, value),               // key: notifications|badge|openWith (bool) or quickAsk (combo string, '' = off)
notify(kind, body, target),      // kind: approval|reply|session|download; body <= 300 chars
setBadge(count),                 // waiting approvals
quickReport(id, state, conv, text),  // state: started|answering|done|error; text <= 12000 chars
takePending(), ack(seq),         // items the app hands over: [{seq, kind: open|attach|quick, payload}]
```
Addresses: `<local>__native/os/set?<key>=<1|0|combo>`, `os/notify?kind=&body=&target=`, `os/badge?count=`,
`os/quick?id=&state=&conv=&text=`, `os/ack?seq=`. The shim visits them one at a time (60 ms apart) so a burst does
not cancel itself. The app hands items over with `window.__teknikNativeDeliver([{seq, kind, payload}])` (fired again
after every page load until acknowledged; the page hears `teknik-native-pending`) and pushes new settings with the
existing `__teknikNativeSync` (`os` key).
- `open` payload `{target}`: `new` | `crew` | `c/<id>` | `live/<id>` (`computer/<section>` is handled in Rust).
- `attach` payload `{name, type, data}` (picture, base64, png/jpeg/gif/webp up to 10 MB), `{name, text}` (UTF-8 text up
  to 512 KB) or `{name, error: too_big|not_supported|unreadable}`. The page opens a new chat with it.
- `quick` payload `{id, text}`: the page opens a new chat, sends the text and reports with `quickReport`.

**Rust rules.**
- Notifications: shown only when `notifications` is on and the main window is not focused; the title comes from the
  kind (a page cannot choose it); body cleaned to one line of 180 characters; at most 6 a minute. A click focuses the
  main window and hands `open` to the page (`tap` from tauri-plugin-notification). Turning the setting on sends one
  notification at once (macOS asks for permission then).
- Badge: macOS dock badge, Linux launcher count (where the desktop supports it), Windows taskbar overlay icon.
- Quick ask: global shortcut (tauri-plugin-global-shortcut, Rust only) in canonical form `Mod+...+Key` (modifiers
  CmdOrCtrl, Ctrl, Alt, Super, Shift; at least one of the first four; keys A-Z, 0-9, F1-F12, Space, Enter, Tab and
  punctuation by name). Setting a combination from a page shows a native confirmation first. The window: label
  `quick`, bundled `quick/index.html`, always on top, Esc hides it; commands `os_quick_send(text) -> id`,
  `os_quick_continue()`, `os_quick_hide()` (capabilities/quick.json); progress as `teknik-quick` events
  `{id, state, conv, text}`. Only reports for the last question pass.
- Open in Teknik: turning it on from a page shows a native confirmation, then writes per-user entries (Linux: hidden
  `.desktop` for `inode/directory`, Nautilus script, Dolphin service menus for KDE 5 and 6; Windows:
  `HKCU\Software\Classes\{Directory,Directory\Background,*}\shell\Teknik`); turning it off removes them. Folders run
  `--code <dir>`, files `--attach <file>`. macOS: not available.
- Arguments (first launch or single instance): `--attach <file>`, `--new-chat`, `--quick-ask`, `--open-code` (the
  folder picker), `--computer`, next to `--code` and `--minimized` from section 28. The Windows jump list and the
  Linux launcher actions (deb/AppImage desktop file) use them: New chat, Quick ask, Open Code, This computer.
- `os_notify(kind, body)` for the This computer page in the main window (capabilities/notify.json, and the invoke
  gate `native::command_allowed`: only the bundled `computer/` page): `download` only. `os_quick_*` pass the gate
  only from the `quick` window's own bundled `quick/` page.
- One window (WP-U1): items are handed over only while the main window shows a chat page. A notification click or
  `--attach` while it shows Code or This computer goes back to the chat first (`native::back_to_chat`); Quick ask
  does not (that would end the Code view's terminals) and answers "Quick ask works while Teknik shows a chat".
  Folders (`--code`, Open in Teknik) open in the Code view in the main window (`code::open_window`).

## 38. The Code view's coding agent (2026-12-21, WP-U3)

The Code view's AI panel is an agent powered by OpenCode, the engine `teknik code` runs, so the terminal and the app
behave the same. Files: `desktop/code/src/agent/*` (web side), `desktop/src-tauri/src/code/agent.rs` (process
manager), `packages/cli/opencode-providers.js` (provider entries shared with `teknik code`).

**AI setup.** `agent/setup.js` `aiSetup(settings)` is the only place the agent reads the app's AI setup:
`{mode:'core', core, key, model}` or `{mode:'own', kind, baseUrl, apiKey, model, name}` or null.

**Config.** `agent/config.js` `agentConfig(setup)` returns `{config, env}`. `config` goes to `OPENCODE_CONFIG_CONTENT`:
the `teknik` provider (Core, key `{env:TEKNIK_API_KEY}`, model `teknik/<coder|main|quick>`, plus `"-teknik"` and the
Teknik plugin with `mirror:false`) or `teknik-own` (own AI, key `{env:TEKNIK_PROVIDER_KEY}` when there is one), and
`permissions: [{action:'shell', resource:'*', effect:'ask'}]`. `env` holds the key; it reaches the server's
environment only (Rust passes on `TEKNIK_API_KEY`, `TEKNIK_PROVIDER_KEY`, `TEKNIK_CORE` and nothing else).

**Process (Rust commands, `code-*` windows only).**

| Command | Does |
|---|---|
| `agent_opencode_find` | `{path, version}` or null: `TEKNIK_OPENCODE_BIN`, `<teknik data>/opencode/bin/opencode[.exe]`, `~/.opencode/bin`, the npm install under `<teknik data>/opencode`, the PATH |
| `agent_opencode_plan {version?}` | `{package, version, size, unpacked}` for `@opencode/cli-<linux|darwin|windows>-<x64|arm64>[-baseline][-musl]` from registry.npmjs.org (the panel shows the size before asking) |
| `agent_opencode_install {version?}` | downloads that tarball, checks the registry's sha512 integrity, unpacks only `package/bin/opencode` into `<teknik data>/opencode/bin` (where `teknik code` also looks); events `agent-install-progress {done, total}` |
| `agent_start {folder, config, password, env}` | `opencode serve --stdio --hostname 127.0.0.1 --port 0` in the folder with `OPENCODE_PASSWORD`; answers `{id, url, version}` once the first line `{"url"}` is read (90 s); event `agent-exit {id, code, log}` when it ends |
| `agent_stop {id}`, `agent_log {id}` | closes stdin (the server exits), kills after 5 s; the last 80 stderr lines |

Servers belong to the window that started them and stop when it closes. Default OpenCode version: 2.6.4.

**Web side.** The panel talks to the server directly (OpenCode allows the `tauri://localhost` and
`http://tauri.localhost` origins) with basic auth `opencode:<random password>` and `x-opencode-directory`. It follows
`GET /api/event`; creates a session with `agent` `build` (Build) or `plan` (Ask); sends `POST
/api/session/:id/prompt {text}` (follow-ups continue the session); switches with `POST /api/session/:id/agent`;
answers `permission.asked` with `POST /api/session/:id/permission/:rid/reply {decision:'once'|'always'|'reject'}`;
answers `form.created` with `.../form/:fid/reply {answer}` or `DELETE .../form/:fid`; stops with `POST
/api/session/:id/interrupt`; reads a running command's output from `GET /api/shell/:id/output?cursor=`. Cards: read,
write (content as added lines), edit (OpenCode's patch in `metadata.files`), shell (live output, exit code), search,
web. After a write or edit the open tab is reloaded (unless it has unsaved edits) and the tree refreshes; the tree
also refreshes when a run ends. Sessions: the picker lists OpenCode's sessions for the folder; the last one is
reopened (`localStorage teknik.code.agent.session:<folder>`). Each session is saved to Teknik's chat history like
section 27 (`source:'editor'`, `meta.folder`), one conversation per session (`teknik.code.agent.conv:<session id>`).
Remote folders and the browser demo keep the simple assistant (`ai.js`); running OpenCode on a remote through the
`teknik code --ssh` tunnel is the next step.

Tests: `test/code-agent-opencode.test.js` (real OpenCode; nightly workflow; `RECORD_AGENT_FIXTURE` records
`test/fixtures/opencode-agent-2.6.4.json`), `test/code-agent-panel.test.js` (Chromium against
`test/fixtures/fake-opencode-agent.js`, which replays that recording), Rust unit tests in `code::agent::tests`.

## 39. The window frame, the OS look and the app menu (2026-12-21, redesign RD1)

Desktop builds only (`desktop/src-tauri/src/frame.rs`, `os_theme.rs`). Section 28 stays valid: pages still get no
IPC, everything below is navigation or a script Rust runs in the page.

**Frame.** Windows and Linux: the main window has no system decorations and the page draws the title bar. macOS: the
title bar is an overlay (traffic lights over the page, no title text). `teknikNative.frame` is `'custom'`,
`'overlay'`, `'native'` (the system title bar is back) or `null` (Android, no app data). The page marks its title bar
with `[data-teknik-titlebar]` and the areas that move the window with `[data-teknik-drag]`. About 400 ms after a page
loads the shim asks for the system title bar when the page has no `[data-teknik-titlebar]` (`frame&native=1`) and for
the app's frame again when it has one (`frame&native=0`). The new frame arrives in `__teknikNativeSync` (`frame` key)
and in the initial data.

**Window actions.** `teknikNative.window(action[, x, y])`, action one of `minimize`, `maximize` (or restore), `close`,
`drag`, `menu`, `fullscreen`, `zoomIn`, `zoomOut`, `zoomReset`; anything else does nothing, and nothing happens while
`frame` is `null`. Address: `<local>__native/window?do=<action>`, `menu` adds `&x=&y=` (page pixels, kept within
0..100000), `frame` takes `&native=1|0`. `drag` is done at once in the navigation handler (the button is still
down). Any page in the main window may ask, a remote Teknik Core page included: these act on the window only.

**The OS look.** Rust runs `window.__teknikNativeTheme({dark, accent, onAccent, font, scale, vibrancy, reduceMotion,
highContrast})` in windows that show a bundled page (never a remote one), after every page load, on focus and when
the OS theme changes. The shim writes on `<html>`: `data-os-theme` (`light|dark`), `data-accent="system"` with
`--os-accent` and `--os-on-accent` (only `#rrggbb`), `--os-font` (only letters, digits, space, `.`, `-`, `_`, at most
64), `data-vibrancy` (`mica|sidebar`), `data-reduce-motion`, `data-contrast="more"`, then fires
`teknik-native-theme`. `scale` (1 to 2.25, the OS text size) is not for the page: Rust sets the window zoom to the
View zoom times it. `app/tokens.css` reads the attributes.

**The app menu.** Teknik, File, Edit, View, Conversation, Go, Window, Help. The menu bar on macOS; on Windows and
Linux the page's menu button (or a lone Alt) opens it as a popup. Item ids are command ids of the page's registry
(`app/js/commands.js`), for example `conversation.new`, `view.sidebar`, `palette.open`. Rust runs
`window.__teknikNativeCommand('<id>')` (ids match `^[a-zA-Z][\w.-]{0,63}$`) in the focused main or Code window; the
shim fires a cancelable `teknik-command` event with `detail.id`, and when no page cancels it, navigates for
`conversation.new`, `project.openFolder`, `view.computers`, `app.thisComputer`, `server.change` and `settings.open`.
Rust keeps for itself: `check-updates`, `auto-updates`, `recent:<n>` (File > Open recent, by index), zoom, full
screen and the system's Edit and Window items. There is no Reload item and no Change server item; Change server is in
Settings and in Search everything.

## 40. Projects in one window: the project page, cross-links and one approval card (2026-12-21, redesign RD3)

A project is a folder (on this computer, a linked computer, or over SSH) plus its conversations, files and terminals.
In the desktop app the folders opened as projects and Teknik's own projects (instructions and files, section 9) are
one Projects list in the chat's sidebar. Opening a folder project shows the project page: the bundled Code view
(`code/index.html`) in the main window, laid out as the project (its sidebar with the project's conversations and
files, the project conversation, the editor beside it on demand, terminals). The chat page never hosts the editor:
it can be a remote Teknik Core page, and remote pages get no code, file or terminal IPC (sections 28 and 38). Pages
move between each other only through `window.teknikNative` navigations.

**Projects list.** `teknikNative.recentFolders` lists both kinds of folder, newest first, at most 10:
`{name, opened_at}` for a folder on this computer, `{name, opened_at, where:'ssh', host}` for one over SSH (`host` is
the server's name only: never a user, a port or a path). Rust merges `code-recent.json` and `code-remotes.json`
(section 33) into one list (`code::projects`); File > Open recent and `__native/code?recent=<i>` use the same list.
No new file and no migration: both files already existed.

**`teknikNative.openProject(opts)`** (navigation only, returns nothing):

| opts | address | Rust |
|---|---|---|
| `{recent:i, file?, line?}` | `__native/code?file=&line=&recent=<i>` | opens that project, at the file |
| `{folder, remote?, file?, line?}` | `__native/code?file=&line=&open=<folder>&remote=<target>` | opens it at once only when it is in the person's Projects list (same folder, same target); otherwise the folder picker starts there (this computer) or the Open a project sheet opens filled in (SSH) |
| `{ssh:true}` or `{remote?, folder?, ask:true}` | `__native/code?sheet=ssh&target=&folder=` | the Code view's Open a project sheet on its SSH tab; nothing connects before the person clicks Connect and open |

All also take `link` (the one-time Code sign-in, section 28). `file` is a path inside the folder: at most 1024
characters, relative, no `..` part, no drive or `:`, no control characters (checked by the shim and again by
`native::valid_file`); a bad file is dropped and the project still opens. `line` is 1 to 9999999. `target` and
`folder` hints are at most 255 and 1024 characters, no control characters, and only fill fields. The Code view reads
`?file=&line=` after the folder opens and opens that file beside the conversation.

**Cross-links.**
- Chat to project: a conversation with `meta.folder` (section 27) has "Open in project" (title button and menu),
  `openProject({folder, remote})`. In its messages, inline code that names a file in that folder (`src/a.ts`,
  `src/a.ts:14`, or the full path under the folder) becomes a link (`.md code.file-link`, Enter or click) to
  `openProject({folder, remote, file, line})`. Only with the desktop app's Code feature; plain text otherwise.
- Project to chat: the project sidebar lists the project conversation (the coding agent's sessions, section 38), the
  Core's conversations with this `meta.folder` (`source` other than `editor`; those are the agent's own, already
  listed), and the rest under Other conversations. A chat opens with `openChat(id)`; a Code conversation of another
  folder with `openProject({folder, remote})`. Read with the Code view's own key, only in the main window.
- Search everything (Ctrl+K) in both pages finds conversations, projects (with where they are), commands, and in the
  project page the project's files too.
- The project conversation: Ctrl+L quotes the editor selection into the next message as
  `[<file>, line <n>]` or `[<file>, lines <a> to <b>]`, then the selection in a fence, a blank line and the message;
  the message shows the quote's file and lines as a link. A tool card links to the file it touched (opens beside the
  conversation, with the change marked) or, for a command, to the AI terminal at that command. The AI terminal names
  the conversation that ran each command. The editor's review bar names the conversation that made a change ("Changed
  in <title>. Review it in place.", Keep with Ctrl+Enter, Undo writes the file back or removes a file it created).
  Changes not yet kept add up against the file as it was before the first. The file menu lists the conversations
  that changed a file (kept per folder in the page's local storage, titles and session ids only).

**One approval card.** `app/js/approval-card.js` (no imports, shared by the app and the bundled Code view) draws every
question that waits for the owner: Hands-on calls in a conversation, the coding agent's permission requests, live
sessions, and Waiting for you. Buttons in this order: Allow once (Enter), Always allow here (only when offered),
Refuse (Esc), whatever order the caller lists them in. `approvalPreview(arguments)` and `questionFor(item)` word an
inbox item (section 26) the same everywhere. Styles: `app/components.css` (copied next to the Code view).

**Waiting for you.** The app's `/waiting` page lists every inbox item (section 26) grouped as Conversations, Crew and
Terminal sessions, each answered with `POST /api/approvals/:id/decide`; 404 says "Already answered or no longer
waiting". The project page's Waiting for you sheet lists the project agent's own questions (they live in the Code
view: its agent stops when the page goes) and the Core's inbox, read and answered with the Code view's key; the
sidebar badge counts both.

## 41. One Settings page, Computers and models, and the first-run sheet (2026-12-21, redesign RD2)

One app (`app/`) for every host; these are routes of its router (`pushState` paths; a `#/...` hash of the same path is
turned into the path, so the desktop app and old links can use either).

**Settings** (`app/js/settings.js`, `/settings/<group>`) is a page, not a dialog. The sidebar becomes "< Settings", a
search box and the groups: `general` (desktop startup, updates, about, server address), `appearance` (theme,
look and feel), `ai` (providers, default model and instructions, memory), `computers` (Computers and models,
Hands-on default computer and sharing), `permissions`, `tools` (tools, connections, schedules; Core only),
`notifications`, `shortcuts` (Quick ask, every command's keys), `editor` (points to the Code view's own settings), and
under "You": `account` (account, two-step sign-in, passkeys, devices), `keys` (API keys and device links, install,
activity), `data` (server, your data, sync and backup, backups). Each group is made of sections
(`[data-section]`); a section is what used to be a tab, and the old tab names still open their group
(`settings.open('cloud')` opens `data`). Moving between groups replaces one history entry, so Back leaves Settings.
Look choices are kept in `localStorage['teknik.look']` `{accent: system|teal|blue|violet|orange|slate, solidSidebar,
density: compact|comfortable}` and written on `<html>` as `data-accent-pick`, `data-solid-side`, `data-density`.

**Computers and models** (`app/js/computers.js`, `/models`) lists where answers come from: This computer (desktop
app, bundled page only), the Core's linked computers (`/api/engines`, or the status list), and Providers; "+ Add a
computer or provider" opens a sheet (connect to a Teknik Core, link a computer with a pairing code, run Teknik Core
here, add a provider). Paths: `/models/this[/<section>]`, `/models/pc/<name>[/<tab>]`, `/models/provider/<id|new>`,
`/models/add`. One model component (`app/js/models-ui.js`: Hugging Face search, sizes, fit, download progress)
serves This computer (control API), linked computers (`/api/engines/:name/...`) and the first-run sheet. The model
menu's "Manage models...", the "where your AI runs" strip and Settings > Computers open it. On a Teknik Core page in
the desktop app This computer is a row that calls `teknikNative.openComputer('home')`.

**First run** (`app/js/setup-sheet.js`) is a sheet over the main window with four steps: Where your AI runs, Models,
Your folders, Shortcuts. Opened by `#/setup` (first), `#/setup/change`, `#/setup/here` (straight to Teknik Core on this
computer) and `#/setup/lend` (lend this GPU to a Teknik Core). Choices: On this computer (desktop app only), Sign in
to the Teknik Core on this site (when one serves the page), On another computer that runs Teknik Core, With a
provider or model server you already use. Nothing is preselected and nothing is turned on or downloaded before the
person says so: `core_here_enable` only after Continue on "On this computer", only the models picked in step 2 are
downloaded (with plain names), add-ons (voice, spoken replies, pictures) are offered unticked after setup, Quick ask
and "Start with my computer" are unticked, and the pill says "Setting up" from Continue until the download is done.
Signed in to a Core, lending the GPU comes first and names that Core, and the chat stays on it. The choice is kept in
`localStorage['teknik.coreUrl']` (an address, `local` or `here`) as before; on the next start the bundled app opens
the saved Core, or `__native/core-here?open=1` for `here`. The address checks are `packages/connect`, served as
`/connect-form.js` by Core and copied into the desktop bundle. Sign-in (`#login`) is shown as a sheet.


## 42. Teknik in a browser: Code, projects and the web platform (2026-12-21, WP-W1)

**Code in the browser.** Teknik Core serves the Code view and the project page (section 40) at `/code/` (and
`/code` redirects there), built from the same sources as the desktop app's (`desktop/code`) by `npm run build:web`
(`desktop/scripts/build-code.mjs --web`, esbuild `define __CODE_TARGET__ = "web"`) into `dist/code-web`;
`TEKNIK_CODE_WEB_DIR` points Core elsewhere. The Docker image builds it in a stage of its own. Without a build,
`/code/` answers 503 with a page that says how to build it. The page has the app's CSP, `x-frame-options: DENY` and
links `/manifest.webmanifest`, so it installs as the same app.

Addresses:
- `/code/?computer=<name>&root=<id>[&path=<dir>]`: a folder a linked computer shares (section 34) as a project.
  Shown when the signed-in person owns that computer, it is online and shares that root; anything else (another
  person's computer, an unknown one, a root it does not share, `..` or an absolute path) shows the same sentence,
  "<name> is not one of your connected computers, or it does not share that folder.", and opens nothing. A person
  who is not the Core's owner sees "Only the owner of this Teknik Core can open folders on its computers."
- `/code/?local=<id>`: a folder on this computer the browser was given with the File System Access API (Chromium).
  The handle is kept in IndexedDB `teknik-web-folders` (store `handles`), keyed by a random id; it never leaves the
  browser. After a restart the page asks for permission again with one button.
- Recent projects (both kinds) are `localStorage['teknik.web.projects']`: `[{kind: computer|browser, computer, root,
  path, id, name}]`, at most 10, shared by `/code/` and the app's Projects list (`app/js/web-projects.js`).

The adapters (`desktop/code/src/adapter-web.js`) give the Code view what `adapter-tauri.js` gives it, through the
Core API with the signed-in cookie session (`x-teknik-app: 1` on writes); nothing else is reachable:
- A linked computer's folder: files, read, write (`base_sha256`, so a file changed on the computer meanwhile is never
  overwritten: the save says so and keeps the edit), new file, search (section 34); new folder, rename, delete and
  git (status, diff, stage, commit, branches) run as commands with `confirm:true` (section 34 `run`). The terminal is
  line by line: each line runs there in the project's folder, `cd` moves inside the root, type-ahead waits for the
  line before; full-screen programs need the desktop app or `teknik code`. No language servers.
- The coding agent on that computer is a coding session (section 36), asked for once with a sheet ("Start a coding
  session on <name>?"), then followed as a live session (section 35) and shown with the same panel, tool cards,
  diffs and approval card as the desktop agent (`desktop/code/src/agent/live-client.js`). Allow once, Always allow
  here and Refuse decide `live:<live id>:<request id>` (section 26). A computer with sessions off says how to turn
  them on there. `GET /api/computers/:name/sessions` items and the `POST` answer now also carry `root` and `path`, so
  the page finds its own project's sessions.
- A folder in this browser: files, search, edit and save in the page; no terminal, git or agent (a browser cannot
  run programs, and the page says so). The simple assistant works through the Core.

The Code view inside the desktop app is unchanged (`__CODE_TARGET__` unset).

**The app in a browser.** The Open a project sheet offers This computer (Chromium: "Choose a folder" opens
`/code/?local=`; other browsers say they cannot), On a linked computer (its files page, which has "Open as a project"
linking to `/code/?computer=...`) and Over SSH (says it needs the desktop app). Settings explains instead of hiding:
Notifications (an opt-in switch, `localStorage['teknik.web.notify'] = '1'` after the browser's own permission),
Quick ask (the installed app's icon menu), Startup (install from the browser), Editor (Open Code).

**Web platform** (`app/js/web-os.js`, no imports): notifications only after opt-in, only while the page is in the
background, at most 6 a minute, through the service worker when there is one; a click opens the page that waits.
The Badging API carries the Waiting for you count. Manifest shortcuts: New conversation `/`, Quick ask `/?do=ask`
(a new conversation, message box focused), Open a project `/?do=project` (the sheet). A browser has no background
hotkey; Ctrl+N and Ctrl+W belong to the browser in a tab and reach Teknik in the installed app's window.

**Width, not device; foldables.** The app's window size classes and hinge (WP-M1, `app/js/mobile.js`: `<html
data-size=compact|medium|expanded>`, `<html data-fold=book|tabletop>` with `--fold-start`, `--fold-end`,
`--fold-gap`) also drive `/code/`, which calls the same `setupMobile()`; `desktop/code/fold.css` (layout only) gives
it one pane with a drawer sidebar when compact (under 600px) and two panes from 600px (an unfolded foldable is about
673 to 884px). With a book hinge the sidebar fills the part left of it and the page the part right of it; with a
tabletop hinge the conversation stays above it and the editor or terminal below. Resizing moves panes and never
rebuilds them: drafts, open files and scroll positions stay.

**Parity.** `packages/features/registry.json` features that live in the app, the Code view or This computer carry
`web: {status: has, where}` or `web: {status: desktop-only, reason}`; `test/parity-web.test.js` checks them, that
the browser adapters cover the desktop adapter (except the desktop-only list there, with reasons), and the shortcuts.

## 43. The browser extension as a browser endpoint (2026-12-21, phase 18 B2)

Plan: [plans/browser-control.md](plans/browser-control.md). Code: `core/browser-endpoint.js`, `extension/lib/endpoint.js`.
A paired browser shows as "Chrome on <name>" or "Firefox on <name>" and runs the B0 `browser_*` tools for a Hands-on
chat set to the owner's own browser.

Pairing (public, rate limited like `/api/nodes/pair`):
- `POST /api/browser/pair` `{code, browser: "chrome"|"firefox"|"edge", name}` uses a code from
  `POST /api/nodes/pair-codes` (single use, 10 minutes) and answers `201 {token: "tb_...", name, id}`. The name is
  "<Browser> on <the code's name, else the given name, else 'this computer'>". The browser belongs to the user who made
  the code.
- With a key instead of a code (2026-12-22): `POST /api/browser/pair` with `Authorization: Bearer tk_...` and
  `{browser}` pairs the browser of the extension that just signed in by approval (section 25). Only a key a device
  link made for client `extension` may do this (any other key is 403 `forbidden`, a bad key 401). The name is
  "<Browser> on <this Core's computer name>" when asked over loopback, else "<Browser> on <name or 'this computer'>".
  Answer `201 {token, name, id}`, audit `browser.pair` with `via: 'extension_key'`. So one Allow in the Teknik app
  both signs the extension in and lets Teknik use that browser. An older Core answers 401 or 404 here; the
  extension then keeps the pairing code.

Browser token routes (`Authorization: Bearer tb_...`; a `tn_` or `tk_` is 401):
- `GET /api/browser/connect`: a server-sent event stream. Events: `hello {name}`, `cmd {id, tool, args}`,
  `cancel {id}`, `stop {via}`, `ping {}` (every 20 s). A second connection with the same token replaces the first.
- `POST /api/browser/result` `{id, ok, title?, url?, snapshot?, refs?, tabs?, image?, note?, site?, error?, code?}`.
  `refs`: `[{ref, role, name, type?, autocomplete?, href?, secret?, label?}]`, used by the approval rules. `image` is
  base64 PNG (a `data:` URL is accepted). Codes the extension sends: `no_site_permission` (with `site`), `not_web`,
  `no_tab`, `stale_ref`, `needs_all_sites`, `not_visible`, `not_editable`, `no_option`, `attach_failed`.
- `POST /api/browser/event` `{type: "stop"}`: the Stop button on the page.
- `POST /api/browser/unpair`: revokes this token.

Signed-in routes:
- `GET /api/browser/endpoints` (scope `tools` or `conversations`): `{data: [{id, name, connected, created_at, last_seen_at}]}`,
  the caller's paired browsers.
- `DELETE /api/browser/endpoints/:id` (scope `tools`): unpair one of the caller's browsers; it disconnects at once.
- `GET /api/browser/sites`, `PUT /api/browser/sites` `{sites: ["example.com", ...]}` (scope `tools`): sites where the
  browser may press risky controls without asking (subdomains included). Secret fields always ask.

**Side panel chats** (2026-12-22). A chat started in the extension's side panel names its own browser:
`meta: {browser: 'your-browser', browser_endpoint: '<id>'}` (the `id` from pairing; the browser's name also works),
set at create or with `PATCH /api/conversations/:id`. `browser_endpoint` is 1-120 printable characters, else 400.
Such a chat has the `browser_*` tools in chat mode too (`tools.defaultTools(mode, conv)`), every call goes to that
browser only (`ctx.browser`), and the chat's permission mode decides as in section 45 (passwords, cards and payments
always ask). When that browser is not connected the tools are unavailable and the system prompt says so; another
connected browser never stands in. When the owner presses Allow on a step that goes to a site, the side panel asks
the browser for that site (`*://host/*` and its `www.` twin) in the same click.

In Core: `execute(tool, args, ctx)` returns `{ok, result, file?}` and never throws; `ctx` is
`{userId, convId?, conv?, signal?, emit?, approve?, browser?}`; `browser` is an endpoint id or name (none: the browser
connected most recently). Results for page tools are the snapshot between random
`<<<page TAG>>>` and `<<<end page TAG>>>` markers with a line saying it is untrusted data. A screenshot is saved as the
user's file and returned as `file`. Approvals emit `approval_required` with `name` = the tool, `arguments` = the args
plus `why` and `site` (typed secrets shown as "(hidden, N characters)"), `computer` = the browser's name, and wait like
any other approval (`POST /api/conversations/:id/approvals`, the inbox).

## 44. Browser and computer control (2026-12-21, phase 18 B0, B1, B3)

Plan: `docs/plans/browser-control.md`. Code: `core/browser.js` (the B0 contract), `core/tools.js` (routing),
`node/engine/browser.js`, `node/engine/computer-use.js`.

**Tools.** Hands-on chats get `browser_open`, `browser_snapshot`, `browser_click`, `browser_type`, `browser_select`,
`browser_scroll`, `browser_back`, `browser_screenshot`, `browser_tabs`, and, when computer use is on at that computer,
`computer_screenshot`, `computer_click`, `computer_type`, `computer_key`, `computer_scroll`, `computer_move`. Args as in
the plan's table. Snapshots are text with refs like `[ref=e12]`, cut at 24,000 characters at a line end with a note.

**Which browser.** `conversations.meta.browser`: `computer` (default, the AI's own browser on the Hands-on computer)
or `your-browser` (the owner's browser through the extension, `core/browser-endpoint.js` when installed). `PATCH
/api/conversations/:id` with `{meta: {browser}}`; any other value is 400. `computer_*` always run on the Hands-on
computer.

**Core to engine (WebSocket).**
- `{t:'tool', id, name, args}` -> `{t:'tool_result', id, ok:true, result: JSON}` where the JSON is the raw result
  `{ok, url?, title?, snapshot?: {text, refs}, tabs?, image?: {mime, data, width, height}, preview?, note?, error?,
  code?}`. `args._install: true` (only after the owner approved the download) lets the engine fetch the browser first.
- `{t:'tool_cancel', id}`: Stop in the chat. The engine ends that action; Core answers the call with
  `{ok:false, code:'stopped'}` at once. Older engines ignore it.
- `{t:'browser_admin', id, op, args}` -> `{t:'browser_admin_result', id, ok, result?, error?}`; `op` is `status`,
  `install` (`args.window: true` fetches the full Chromium that can show a window), `clear`, `show_window` (`args.on`:
  true, false, or `'auto'`/null for the default) or `computer_use_off`. There is no way to turn computer use on from
  Core.
- `hello.capabilities.browser`: `{ready, engine, label, show_window, can_show_window, window, window_problem,
  window_download, local, sandbox, download: {name, size}}` or null when the browser is off. `show_window` is the
  effective choice; `window` is `'on'`, `'off'` or `'auto'`; `local` is true for the engine inside the desktop app's
  own Core (the computer the owner sits at); `window_problem` says why no window can be shown (no display, or only the
  headless build is there); `window_download` `{name, size}` is the full build to fetch for a window. `hello.capabilities.computer_use`: `{on, ready, platform, method, problem, hotkey,
  active}`. The engine sends a new hello when these change.

**HTTP.**
- `GET /api/computers/:name/browser` -> `{browser, computer_use}` (scope `computers`).
- `POST /api/computers/:name/browser` `{action: 'install'|'clear'|'show_window'|'computer_use_off', on?, window?,
  confirm: true}`; `on` for `show_window` is true, false or `'auto'`; `window: true` on install fetches the full
  build. Without `confirm` it is 400. Logged as `browser.<action>`.
- `GET /api/computers` items carry `browser` and `computer_use` (null when offline).
- Settings: `browser_sites` (list of hosts, at most 500). A site there skips the new-site and submit questions for
  that site; passwords and card numbers still ask.

**Approvals.** `approval_required` adds `reason` (a phrase that follows "Teknik wants to", for example "go to a new
site, shop.example"), `decisions` (`['once','refuse']` for passwords, card numbers and the browser download;
`['once','always','refuse']` otherwise), `site` and `sensitive`. The approvals inbox items carry `reason` and the same
`decisions`; "always" with a site adds it to `browser_sites`. "always" on a sensitive step is 400
`always_not_available`. For `your-browser` the endpoint asks itself (its card puts the reason in `arguments.why`,
which the app and the inbox read as the reason) and Core does not ask again.

**Results in the chat.** `tool_result` may carry `file` (a saved screenshot) and `preview: true` (a small picture
after an action, for the owner only). A screenshot the AI asked for also goes to the model as an image after the
round's tool results. When the model's server refuses images, Core emits `notice {kind:'no_vision', message}` and
retries without them.

**Audit.** `browser.action` and `computer.action`: `{tool, where, computer, host, ref, chars, x, y, ok, approved}`.
Typed text is never stored.

**Engine settings** (`teknik-core settings set <name> on|off`, engine.json): `browser` (on by default), `browser-window`
(`on`, `off` or `auto`; auto, the default since 2026-12-22, shows the window on the computer the owner sits at, which
is the desktop app's own Core, and stays hidden elsewhere; with no display it is always hidden), `computer-use` (off by default; only at the computer). The desktop app's engine has
no engine.json: these live in the app's settings.json (`browserWindow`, `computerUse`), and `computer_use_off` from
Core lands there too (`startNode` `opts.onSwitch`).

**Turning computer use on at the computer** (2026-12-21, `node/engine/computer-use-setup.js`). Only on the object
`startNode` returns (`node.computerUse`), never through a frame. The desktop runtime's control API (127.0.0.1,
per-run token, the This computer page only):
- `GET /computer-use[?recheck=1]` -> `{on, platform, state, message, reason?, action?, command?, missing?, panes?,
  hotkey?}`. `state`: `off`, `installing`, `checking` (macOS asking), `ready`, `needs_permission` (`action: 'install'`
  with `command` to copy, `action: 'open_settings'` with `panes: [{id, label, url}]`, or `action: 'check'`),
  `unsupported` (`reason: 'wayland' | 'no_desktop'` or the engine's problem). `recheck=1` asks macOS again.
- `POST /computer-use` `{on: true|false}`, `{action: 'install'}` or `{action: 'pane', pane: 'accessibility'|'screen'}`.
  409 when the engine is not running.
- Linux install: `pkexec <path of the manager> <fixed args> <packages>`: `apt-get install -y xdotool imagemagick
  xinput`, `dnf install -y xdotool ImageMagick xinput`, `pacman -S --needed --noconfirm xdotool imagemagick
  xorg-xinput`, `zypper --non-interactive install xdotool ImageMagick xinput` (only the missing ones). pkexec exit 126
  or 127 is "cancelled". Nothing is installed on Wayland or without a desktop.
- macOS: `AXIsProcessTrustedWithOptions` (prompt) and `CGRequestScreenCaptureAccess` so Teknik is listed, then
  `/usr/bin/open` with the fixed pane URL.
- `teknik-core settings set computer-use on` on Linux runs the same install in the terminal. Environment:
`TEKNIK_BROWSER_PATH` (a browser to use), `TEKNIK_PLAYWRIGHT_CORE` (a playwright-core to use), `TEKNIK_BROWSER_ARGS`
(extra Chromium flags).

## 45. Permission modes (2026-12-21, docs/plans/permission-modes.md)

One decision for every surface: `packages/permissions` `decide(mode, {tool, args}, ctx) -> 'allow'|'ask'|'deny'`
(`explain()` adds `category`, `action`, `reason`). Modes: `ask`, `edits`, `auto` (default), `plan`, `bypass`.

- **Where it lives.** A chat in a project uses `projects.permission_mode`; a chat outside one uses
  `conversations.meta.permission_mode`; otherwise `settings.permissions.default_mode`. Migration 021 sets existing
  projects and chats to `ask`.
- **Settings.** `settings.permissions = {default_mode:'auto', model_check:false, bypass_ok:false}`; `PATCH
  /api/settings {permissions:{...}}` validates the mode (400 otherwise).
- **Conversations.** Responses carry `permission:{mode, source:'project'|'chat'|'default', project_id}`. `PUT
  /api/conversations/:id/permission {mode}` -> 200 `permission` (sets it on the project for a chat in one; audit
  `permission.mode`). `POST /api/conversations/:id/plan {mode?='auto'}` -> 200 `permission`; 409 `conflict` when
  the chat is not in Plan, 400 when `mode` is `plan` (audit `permission.plan_approved`).
- **Projects.** `permission_mode` on list, get, create and `PATCH` (null or a mode, otherwise 400).
- **Browser and computer steps.** `core/permissions.js` `handsDecision(P, mode, tool, args, base)` combines the step's
  own rules (`core/browser.js` classify for the computer's browser and computer use, `core/browser-endpoint.js` gate
  for the owner's browser, which gets the mode as `ctx.permission`) with the mode. Passwords, card numbers and payments
  ask in every mode, Bypass included, and Plan refuses them. Plan reads, looks and opens pages and refuses the rest.
  Bypass runs the rest. Auto asks only where the step's own rules ask (a new site, a control that submits, a browser
  download). Ask and Accept edits ask before every action.
- **Stream.** `tool_call` events add `permission:{mode, decision, category, reason}`. A step refused in Plan returns
  `ok:false` with the text of `PLAN_DENIED`; `approval_required` is only sent for `ask`.
- **OpenCode.** The Code view runs OpenCode with `opencodeRules('auto')` and answers `permission.asked` itself:
  allow -> `once`, deny -> `reject`, ask -> the approval card. Plan uses OpenCode's `plan` agent. `teknik code
  --mode <m>` appends `opencodeRules(m, {answer:false})` to `OPENCODE_CONFIG_CONTENT` and adds `--agent plan` for
  Plan.
- **Browser and computer tools.** `browser_<verb>` and `computer_<verb>` names are classified by verb (read,
  navigate, act, submit; look, act). `ctx.sensitive` (`password|card|payment`) and `ctx.submits` come from the side
  that knows the page. Sensitive steps ask in every mode, Bypass included, and are refused in Plan.

## 46. Phone link: a phone reaches a computer with no address (2026-12-21, phase 19, docs/plans/phone-link.md)

### 46.1 Core API (session sign-in only for anything that adds or changes a link)

| Method and path | What |
|---|---|
| `GET /api/phone-link` | `{name, fingerprint, direct:[url], network, relay:{url,id,connected,error}\|null, devices:[{id,name,platform,via,created_at,last_seen_at,last_via,online}], asks:[{id,name,platform,code,expires_at}], cloud}` |
| `POST /api/phone-link/offers` | a one-time code: `{id, link, qr, expires_at, direct, relay}`. `link` is `teknik://link?...`; `qr` is the `https://<relay>/link#...` form when a relay is set. 128-bit secret, single use, 10 minutes, at most 3 live per user. Audit `phone.offer` |
| `GET /api/phone-link/offers/:id` | `{id, status: waiting\|linked\|expired, device, expires_at}` |
| `DELETE /api/phone-link/offers/:id` | cancel |
| `POST /api/phone-link/asks/:id/allow`, `/deny` | answer a signed-in phone (both screens show the same six digits) |
| `DELETE /api/phone-link/devices/:id` | unlink: revokes the phone's API key, ends its sessions with `{t:'error', code:'unlinked'}`. Audit `phone.unlink` |
| `PUT /api/phone-link/relay` `{url\|'default'\|null}` | the relay for away from home; the address must answer `GET <url>/v1/relay` with `relay:true` (else 400 `not_a_relay`). `'default'` = the default relay (46.5), `null` = same Wi-Fi only. Audit `phone.relay` |

An API key gets 403 `session_required` on the POST, PUT and DELETE routes. A new phone is audited as `phone.link`.
The desktop runtime's control API mirrors these as `/phone-link`, `/phone-link/offers`, `/phone-link/offers/:id`,
`/phone-link/relay`, `/phone-link/asks/:id/(allow|deny)`, `/phone-link/devices/:id` (This computer page).

Migration `022_phone_link.sql`: `phone_link_identity` (the computer's P-256 key pair, private half and relay token
encrypted with `TEKNIK_SECRET_KEY`, relay URL) and `phone_links` (one row per phone: its public key, `via`
`scan|sign-in`, the encrypted API key made for it, last seen, revoked).

### 46.2 Protocol (`packages/phone-link`, copied to `app/js/phone-link.js` by `bin/sync-providers.sh`)

P-256 ECDH, HKDF-SHA256, AES-256-GCM (WebCrypto). Link: `teknik://link?v=1&n=<name>&k=<computer pub>&s=<secret>&d=<host:port,...>&r=<relay url>&i=<relay id>`;
the `https://<relay>/link#<same query>` form is a landing page with "Open in Teknik" (the part after `#` never reaches
the server). First frames: `claim` (QR, key from ECDH and the secret), `ask` (signed in, held until Allow), `hello`
(a linked phone; the device id is encrypted). The computer answers `welcome` with its own ephemeral key; session keys
come from both ephemeral and both static pairs, one key per direction, counter nonces, replays refused. Errors:
`{t:'error', code: used|expired|denied|unlinked|...}`.

Inside a session (`{t:'f', n, x}` frames): `req {id, method, path, headers}`, `body {id, data}` (base64url, 192 KB
chunks), `end`, `abort`, `ping`; answers `res {id, status, headers}`, `data`, `end`, `fail`, `pong`. The gateway
allows `/api/*` and `/v1/*` except `/api/auth/desktop` and `/v1/relay`, passes a short list of headers, and replays
the request on Core at 127.0.0.1 with the phone's own API key (`x-teknik-phone-link: 1`). The phone never holds that
key or the password.

### 46.3 Mailbox transport (relay and the computer's own listener)

- `POST /v1/relay/<id>/up {ch, m}`: phone to computer. 503 `offline` when the computer is not listening.
- `GET /v1/relay/<id>/down?ch=<ch>`: computer to phone, `text/event-stream`, `data: <m>`.
- `GET /v1/relay/<id>/listen`, `POST /v1/relay/<id>/send {msgs:[{ch,m}]}`: the computer only, `Authorization: Bearer
  <token>`, where `id = base64url(SHA-256(token))[0..32]`.
- `GET /v1/relay`: `{relay:true, version}`. `m` is always ciphertext; nothing is stored.

Where it runs: the Teknik Cloud server (`cloud/server.js`, `CLOUD_RELAY`, default on, also serves `GET /link`), and
Core itself for its own id: the main server and, with `TEKNIK_LINK_LAN=1` (set by the desktop runtime), a listener on
`TEKNIK_LINK_HOST:TEKNIK_LINK_PORT` (default `0.0.0.0:47325`) that serves only this API. `TEKNIK_COMPUTER_NAME` names
the computer. The phone tries the addresses in the link first and the relay last, on every connection.

### 46.4 Sign in instead, and the phone app

- Core publishes `computers/<fingerprint>` (encrypted, `{name, pub, direct, relay, updated_at}`) to the Teknik Cloud
  account it backs up to. `packages/cloud-client` 1.1.0 `RESERVED = ['computers']`: `sync()` leaves reserved
  collections alone unless the adapter lists them.
- The phone keeps `teknik.phoneLink.v1` `{computers:{<device_id>: record}}` (its key pair, the computer's public key,
  addresses, relay) and `teknik.coreUrl = 'link:<device_id>'`. `app/js/api.js` `setTransport(fn)` sends every Core
  request through the link; `linked()` says whether it does.
- First run on a phone (`teknikNative.platform` `android`/`ios`): the choice `link` ("Link to your computer") replaces
  "type an address", which moves under Advanced.
- Android: `teknik://link?...` opens the app (intent filter); `MainActivity` hands it to the page as `{link}`
  (`window.teknikPendingLink`, event `teknik-phone-link`). Camera permission is requested by the WebView when Scan is
  tapped.

### 46.5 The default relay (owner exception, 2026-12-21: "Preselect Teknik Cloud")

- `packages/phone-link/default-relay.cjs` `DEFAULT_RELAY = 'https://cloud.teknik.sh'` is the only hosted default in
  the repo (`test/no-hosted-defaults.test.js` allows this one file, and only `core/phone-link.js` reads it), so a phone
  links from mobile data with no choices. `TEKNIK_LINK_RELAY=<url>` changes the default for a self-hosted install,
  `TEKNIK_LINK_RELAY=off` turns it off. Under `NODE_ENV=test` there is no default unless the variable is set.
- `phone_link_identity.relay_url`: `NULL` = the default relay, `''` = same Wi-Fi only, a URL = the owner's pick.
  `GET /api/phone-link` adds `default_relay` and `relay.default` (true while the default is in use).
- Core opens the relay stream only when needed: a live code, a linked phone, or a phone that signs in.
- The picker lists the default first ("Used unless you pick another"), then the other servers, "Another relay" and
  "Only on the same Wi-Fi" last.

### 46.6 Pictures and downloads over the link (`app/js/link-media.js`)

While the app runs over a link, a `MutationObserver` rewrites `img`, `video`, `audio` and `source` `src` (and
`poster`) that point at `/api/*` or `/v1/*` to `blob:` URLs fetched through the link. Each path is fetched once and
shared; a blob URL is revoked 30 s after the last element that uses it is gone. A click on `a[href^="/api/"]`
downloads through the link (`a[download]` keeps its name). `startLinkMedia(fetch)` on link, `stopLinkMedia()` on unlink.

### 46.7 The Code view on a linked phone

`/code/index.html?link=1&computer=<id>&root=<path>&path=<file>` in the app bundle (desktop-target Code view build)
runs the web adapters (Core's computer files, terminal, git) with `window.fetch` for same-origin `/api/*` and
`/v1/*` sent through the link (`installLinkFetch` in `desktop/code/src/web-host.js`). `web-projects.js`
`projectUrl()` makes these addresses when `teknik.coreUrl` is `link:<id>`. Leaving the Code view keeps `link=1` for
Code addresses and goes back to `/index.html#/...` for the app. Not linked: "This phone is not linked to a computer.
Open Teknik and link it first." The gateway replays requests only on the port Core is listening on; while Core is
starting it answers `fail` "Teknik Core on the computer is still starting. Try again in a moment."

### 46.8 The phone's link key in the OS's secure storage (`app/js/link-vault.js`)

The private half of the phone's link key pair (a JWK) is kept by the OS; the record in `teknik.phoneLink.v1` then has
`key: {pub, vault: true}` and no `jwk`. Vault entry name: `phone-link-<device_id>`. Kinds:

- `keystore` (Android): the `teknikAndroid` channel, `{"vault": {id, op: "put"|"get"|"delete", name, value}}` with
  the answer `{"vault": {id, ok, value?, error?}}`. `MainActivity.kt` encrypts the value with AES-256-GCM using a key
  that lives in the Android Keystore (alias `teknik-phone-link`, never exportable) and keeps the ciphertext in the
  app's private preferences (`teknik-vault`). Only pages on `http://tauri.localhost` get an answer. A value the key
  cannot open (restored from a backup onto another phone) counts as missing.
- `keychain` (iPhone, iPad): Tauri commands `vault_put {name, value}`, `vault_get {name}`, `vault_delete {name}`
  (`desktop/src-tauri/src/vault.rs`, generic passwords of service `sh.teknik.phone-link`), granted by
  `capabilities/vault.json` (main window, iOS and Android) and refused by the mobile invoke gate for any page that is
  not bundled.
- `app` (desktops, browsers, and phones where neither answers): the JWK stays in the app's storage, as before.
  Settings > the linked computer shows where the key is kept.

The key is moved to the vault right after linking (`secureRecord`: put, read back, then drop the JWK). A vault that
answers but has lost the key gives `key_missing`: "This phone's link key is gone (a new phone, or the app was
reinstalled). Link it again." Forgetting a computer deletes its vault entry.

## 47. Teknik Core on an Android phone (2026-12-21, docs/plans/android-core.md)

### 47.1 What the app offers the page (CoreBridge.kt)

- `window.teknikAndroidCore = {supported, engine, abi}` on every page (document-start script, frozen, no secrets).
  `supported`: libnode.so, libteknikcore.so and `assets/teknik-core.json` are in this APK. `engine`: the model server
  is too (`libllama-server.so`; arm64 builds only, never the x86_64 smoke build).
- `window.teknikCore`, a WebMessageListener channel offered to `http://tauri.localhost` only (the app's own page, main
  frame). A Teknik Core page (127.0.0.1 or elsewhere) and remote pages never get it, so they never see the token. The
  existing `teknikAndroid` channel is unchanged.
- Messages are JSON strings `{do, id}`; each reply is `{id, ...}`:

| `do` | Reply |
|---|---|
| `hello` | `{hello: true}`, plus `smoke: "core"` in the smoke build when started with the extra `sh.teknik.app.SMOKE=core`, to every page load until `smoke-done` (a page that reloaded while Teknik Core started goes on) |
| `status` | `{state: off\|starting\|ready\|stopping\|failed, supported, engine, message?, control?, token?}`; `control` (always `http://127.0.0.1:<port>`) and `token` only when `ready` |
| `start` | starts the foreground service (`sh.teknik.app.CORE_START`), then a status |
| `stop` | `POST <control>/quit` with the token, then the `:core` process ends (Node starts once per process) |
| `restart` | stop, wait up to 20 s for the `:core` process to go, start |
| `log` | `{log: [line]}`, the last 200 lines of `core.log` |
| `note` | no reply. `{text}`: how far the page got opening Teknik Core, written to logcat as `TeknikCore: page: <text>` (300 characters; the page never puts a token or sign-in address in it) |
| `smoke-done` | no reply. The smoke test's page is on its way to Teknik Core: `hello` stops saying `smoke` |

The page (`app/js/android-core.js`) maps the desktop app's `core_here_*` commands onto these (`here.js native()`), so
This phone uses the same pages as This computer. There is no autostart on a phone.

Opening this phone's Teknik Core (`openPhoneCore`: `openTeknik`, the app start with "On this phone" saved, and the
smoke test): wait for `ready` (starting it when off, up to 5 minutes), `GET <control>/state`, `POST /setup/local`
only in the smoke test when the mode is not `local` (elsewhere a phone that is not set up fails at once and the app
shows This phone), then `GET /open` every second until it has an address (its chats start after the database, up to
3 minutes), then go there. The model server plays no part: a stopped AI, or a build without one, still opens. Each
step goes to `note` and to `window.__teknikCoreSteps` (the last 30); a failure names its step
(`failed while <step>: <reason>`). Control calls have time limits and are tried again on a refused connection. After
"Start my AI" on a phone, a model server that does not start shows its error and the chats open anyway.

### 47.2 The service and its files (CoreService.kt, process `:core`)

- Foreground service, type `specialUse` (subtype: runs the person's own AI server on the phone), `exported=false`,
  notification channel `teknik-core` with Stop. `START_NOT_STICKY`: it runs while the person asks for it.
- `filesDir/teknik/`: the bundle, unpacked from `assets/teknik-core.zip` when its sha256 (in `teknik-core.json`)
  differs from `filesDir/teknik/.sha256`; entries outside the folder are refused. `filesDir/core/`: the data.
- `filesDir/core-state.json` `{state, pid, boot, at, message?}`, written by the service. `filesDir/core-ready.json`
  (mode 0600), written by the runtime. `filesDir/core.log`: Node's stdout and stderr (also logcat tag `TeknikCore`).
- Node: `node main.js --data <filesDir>/core --resources <filesDir>/teknik --bin <nativeLibraryDir> --ready-file
  <filesDir>/core-ready.json --no-stdin`, environment `HOME`, `TMPDIR`, `LD_LIBRARY_PATH=<nativeLibraryDir>`,
  `TEKNIK_DEVICE_NAME` (the phone's name), `TEKNIK_CORE_DATA`.
- Network: see 47.6 (plain http is permitted by the XML and limited by the app to the owner's own network).

### 47.3 Runtime additions (packages/core-runtime)

- `--bin <dir>`: llama-server and llama-swap are taken from there (`lib<name>.so` on Android, `binName()`); with
  `--bin` and no program there, installing the engine fails with `ENGINE_NOT_BUNDLED` instead of downloading.
- `--ready-file <file>`: `{event: "ready", control, token, data, core, pid, at}`, written whole then renamed, mode
  0600, rewritten on change, removed on quit; a stale file is removed at start. With it, the `ready` line on stdout
  carries no token.
- `--no-stdin`: no shell on stdin; `POST /quit` (control token) ends the runtime (404 when not offered, as on the
  desktop).
- On Android: hardware `{phone: true}`, the fit rule keeps max(4 GB, 40 percent) free, the phone defaults need an
  easy fit at 8K context (Qwen3 4B, 1.7B, 0.6B by memory; none on 4 GB), the LAN link listener is off by default.
- With `--ready-file`, the runtime's own log lines (not the model server's output) also go to stdout as
  `teknik: <line>`, with `t=`, `token=`, `key=` values, `hf_` keys and Bearer tokens cut, so logcat and `core.log`
  say why a set-up or a control call failed (control errors are `teknik: error: <message>`).
- The control API answers Chromium's Private Network Access preflight (`Access-Control-Request-Private-Network:
  true`) with `Access-Control-Allow-Private-Network: true`; every call still needs the control token.
- A device that may not list its network interfaces (`os.networkInterfaces()` throws) has no network address: status,
  set-up and the phone link go on without one.

### 47.4 Build and smoke test

- `desktop/scripts/android-core.mjs fetch` and `check-apk` (pins and checks in AC1 of the plan); Gradle property
  `teknikSmoke=true` (CI: `ORG_GRADLE_PROJECT_teknikSmoke`) sets `BuildConfig.TEKNIK_SMOKE`, which turns on the smoke
  start and WebView debugging. The release APK never sets it.
- `android-smoke.sh` scenario `core-ready`; `android-smoke-report.mjs` passes it only with `state: ready` and the page
  at `http://127.0.0.1:<port>/` with `GET /api/me` 200 (`android-smoke-page.mjs`, through DevTools, up to 4 minutes).
  When the page is still the app's own, the probe also reads `window.__teknikCoreSteps` and makes one plain request to
  the control address from the log (`reach`: an HTTP status, or the WebView's network error); the report adds the
  last step, whether the page could reach the control address, and annotations with the page's steps, the runtime's
  `teknik:` errors and the WebView console lines.
- Android builds in CI (`android-build-retry.sh`): Gradle's downloads are cached (`~/.gradle/caches/modules-2`) and
  retried by Gradle (`org.gradle.internal.repository.max.retries=6`); a build that fails resolving or downloading a
  dependency is run once more (annotation warning with the reason lines), any other failure is an error annotation
  at once. `android-setup.mjs` writes `buildSrc/settings.gradle.kts` (pluginManagement: Maven Central, Google, then
  the Gradle Plugin Portal), so Kotlin for Gradle's own build comes from Maven Central instead of only through the
  portal.

### 47.5 A phone serving other devices ("Let other devices use this phone's AI")

- Off by default. The runtime starts a phone's Core with `TEKNIK_LINK_SERVE=0` (or `1` when the runtime setting
  `linkOthers` is true) and `TEKNIK_LINK_LAN=0`. Computers and servers are unchanged (serving is always on there).
- Only the phone itself turns it on or off: control API `PUT /phone-link/serving {on: true|false}` (control token,
  so only the app's own page) -> `{linkOthers, serving, network: {on, port}}`; 400 on a computer. Core's own API has
  no route for it. `GET /phone-link` (control and `/api/phone-link`) gains `serving`.
- Off: `POST /api/phone-link/offers` answers 403 `link_off`; no network listener, no relay stream; every frame from
  another device is dropped without an answer. Turning it off ends every open link (frame `{t:'error', code:
  'link_off'}`), drops codes and waiting asks, and closes the listener and the relay. Stopping Teknik Core ends them
  too (the process ends). Linked devices stay in the list and reconnect when it is on again.
- On: the same as a computer (section 46): a code on the phone (This phone, Connections, Link a device), the network
  listener on port 47325 (on with the switch, whatever `TEKNIK_LINK_LAN` says), the relay when needed (default relay
  as on a computer).

### 47.6 Plain http from the phone apps

- `network_security_config.xml` now has `<base-config cleartextTrafficPermitted="true">` with the system's
  certificates only (no user-added CAs), and no domain list: Android cannot list address ranges.
- The app enforces the rule instead. `privateHost(host)` in `packages/phone-link` (the same rule in
  `packages/connect isPrivateHost`, kept equal by a test): localhost and `*.localhost`, 127/8, 10/8, 172.16/12,
  192.168/16, 169.254/16, 100.64/10, ::1, fc00::/7, fe80::/10, IPv4-mapped forms of these, `*.local`, `*.ts.net`.
  `plainOk(url)`: https and wss always; http and ws only to such a host.
- Where: `app/js/plain-http.js` wraps `fetch`, `EventSource` and `WebSocket` in the phone apps (Android and iPhone;
  the first line of `app/app.js`), rejecting with code `not_private`; the page's own origin is always allowed. The
  phone link drops public plain-http addresses and relays from codes, from what a computer reports on connect, and
  from saved records (`routesOf`, `Pipe`). The address typed under Advanced: `normalizeAddress` and the page's
  stand-in refuse it ("Use https, unless the Teknik Core is on your own network.").

