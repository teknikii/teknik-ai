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
- `stdio`: a command started **on the home PC** by teknik-node (in the workspace folder, no shell). Never on the
  Core server. Offered only while a node with `capabilities.mcp: true` is connected.

Header values (`http`) and env values (`stdio`) are encrypted at rest with `TEKNIK_SECRET_KEY`; responses only carry
their names. Every MCP tool needs approval unless the owner sets `auto` for it. Results: text parts joined, the first
image saved as a file (`file` on the tool event), capped at 100 KB. Tool calls time out after 120 s.

| Method | Path | Body | Result |
|---|---|---|---|
| GET | `/api/mcp/servers` | | `{data:[server]}` |
| POST | `/api/mcp/servers` | `{name, transport:'http', url, headers?}` or `{name, transport:'stdio', command, args?, env?}` | server (it connects once and lists tools; `last_error` says why if it could not) |
| PATCH | `/api/mcp/servers/:id` | any of the above, `enabled`, `tools:{<tool>:{enabled?, auto?}}` | server |
| DELETE | `/api/mcp/servers/:id` | | `{deleted:true}` (stops a stdio process on the PC) |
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

## 14. Teknik Code (terminal): OpenCode sessions in Core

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
