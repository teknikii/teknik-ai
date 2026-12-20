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
| `admin` | everything else under `/api` (`/api/keys`, `/api/settings`, `/api/providers`, `/api/admin/*`, new routes until mapped) |
| `conversations` | `/api/approvals*` (crew items inside it also need `crew`, section 26) |
| none | `/api/me`, `/api/status` (any signed-in caller) |
| public | `/api/device/start`, `/api/device/token` (section 25). The rest of `/api/device/*` needs a browser session |

A key without the scope gets `403 {error:{type:'insufficient_scope'}}`. `/api/security/*` always needs a browser session.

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
None. Found models are preselected first. Installed extras start checked; an installed Chroma1-HD is the
preselected image model. Nothing downloads before the review is confirmed. The picker's choices JSON may carry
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
{ "id":"conv:<conversation_id>:<call_id>" | "task:<task_id>",
  "kind":"conversation"|"crew_task",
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

The existing per-place routes (`POST /api/conversations/:id/approvals`, `/api/crew/tasks/:id/decide`,
`/api/crew/approvals`) stay unchanged. Polling: clients poll `GET /api/approvals` no more than every 5 s. A later
`GET /api/events` (SSE) may replace polling; it is not part of this contract yet.

## 27. Conversations from the Code view: `source: "editor"` and `meta.folder` (2026-12-20, one-app plan)

Code view conversations join chat history the same way terminal sessions do (section 14). Built by WP-D4
(`core/api/cli.js`, migration `018_conversation_meta.sql`).

- Migration `018_conversation_meta.sql`: `ALTER TABLE conversations ADD COLUMN IF NOT EXISTS meta jsonb NOT NULL
  DEFAULT '{}'`. Every conversation answer (list, get, create, patch, external) includes `meta`.
- `meta` keys: only `folder` for now: the project folder on the user's computer as an absolute path, 1-1024
  characters, no NUL or control characters (400 `invalid_request` otherwise). Core never opens it; it is shown in the
  app ("Open in Code" on the desktop, the folder name elsewhere). Unknown keys are ignored. Updates merge key by key;
  `null` removes a key.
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
  changeServer(),                  // unchanged: start page with ?change=1
  openCode(folder?),               // folder: string path suggestion, optional
  openRecent(index),               // index into recentFolders
  openComputer(section?),          // 'home'|'models'|'context'|'extras'|'connections'|'memory'|'health'|'logs'|'settings'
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
