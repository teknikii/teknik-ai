# Remote: coding on your other computers with your own AI

Plan for `docs/plans/remote.md`, dated 2026-12-20. It covers R1 to R5 from the owner, plus R6: starting a session on a linked computer from the phone.

**Status: built (2026-12-20).** WP-R0 to WP-R7 are merged, plus R1b (MCP and `/api/engines` on your own computers), R1c (model serving follows ownership) and R4b (shared folders in the desktop app). Every R entry in `packages/features/registry.json` is `has` (R302 is `n/a`). Not tested for real yet: no run against a real `sshd` (the tests use `test/fixtures/fake-ssh.js` and a fake remote helper), the desktop remote folders have not run on a real desktop (Rust compiled in CI, the window tested in a browser against the fake helper), and the Windows ssh parts have unit tests only. User docs: `docs/security.md` section 5c, `docs/code-cli.md`, `docs/desktop.md`, `packages/cli/README.md`.

I worked this out by reading the repo: `core/nodes.js`, `core/agent.js`, `core/tools.js`, `node/teknik-engine.js`, `node/engine/admin.js`, `packages/cli/{router,home}.js`, `packages/cli/commands/{code,chat,computers}.js`, `packages/cli/local/*`, `packages/opencode-plugin/{index,lib}.js`, `desktop/src-tauri/src/{lib.rs,code/*.rs}`, `desktop/code/src/{adapter-tauri,main}.js`, `app/app.js` (`renderBanner`), `core/auth.js` (`SCOPE_BY_PREFIX`), `core/api/{device,engines,pair}.js`, `test/parity-surfaces.test.js`, and the OpenCode refs (`permission.asked`, `permission.reply`, `session.prompt`, `session.interrupt`).

---

## 0. Findings that shape the plan

1. **Hands-on uses whichever computer comes first.** `nodes.pickToolNode(name)` returns the first connected node that has the tool. It is called in three places: `core/tools.js` `run()` default branch, `core/tools.js` `availability()`, and `core/agent.js` `buildSystem()`. The app does the same thing: `app/app.js` `renderBanner()` uses `state.status.nodes[0]`.
2. **Any user on a multi-user Core can reach the owner's computers. This is a security gap that should be fixed whatever else happens.**
   - `node_tokens` has no `user_id` column (`migrations/001_init.sql`). `auth.checkNodeToken` returns only `{id, name}`.
   - So `pickToolNode` lets any user's Hands-on chat run `pc_shell` on the owner's computer.
   - `/api/engines` is already owner-only (`TEKNIK_OWNER`). WP-R1 closes the gap.
3. **Core cannot accept a new WebSocket endpoint without changes.** `nodes.attach()` destroys every HTTP upgrade except `/node/connect`. Live sessions (R5) therefore use SSE plus POST. Core already streams SSE, and `auth.trackKeyRequest` already closes streams when a key is revoked.
4. **OpenCode 2.6.4 already has the pieces R5 needs.** The plugin context has `event.subscribe` (including `permission.asked` / `permission.replied`), `permission.reply({requestID, reply: once|always|reject})`, `session.prompt`, `session.interrupt` and `command.transform`. So R5 for `teknik code` lives in `packages/opencode-plugin`, and the terminal itself is not changed.
5. **The Code view already goes through one adapter.** `desktop/code/src/adapter-tauri.js` holds the native boundary, and every panel, including the project AI tools in `project-ai.js`, calls it. A second adapter with the same interface (`adapter-remote.js`) makes the whole Code view work on a remote folder. The AI and the key stay in the local webview.
6. **The parity guard needs to learn about this plan.** `test/parity-surfaces.test.js` only accepts refs matching `/^[ASEKCTMX]\d+$/`, read from `docs/plans/one-app.md` section 2. WP-R0 adds the letter `R` and also reads section 2 of this file. New commands go in `PENDING`, and new "gains" entries go in `NOT_BUILT`, until they are built.
7. **OpenCode 2.6.4 has no `serve` command.** It has a background `service` and a private `--standalone` server. R6 starts with a short spike to pick the headless mode (section 9, WP-R6). (Spike result, WP-R6: 2.6.4 does have `opencode serve`; `serve --stdio` is the headless mode. See section 9.)

---

## 1. Goals and non-goals

### Goals

- **R1.** Hands-on runs on a computer you chose: per chat, with a default. Every tool card says which computer ran it. This works in Core, the web and phone app, the desktop app (same app) and `teknik chat --computer`.
- **R2.** `teknik code --ssh user@host[:/path]` runs OpenCode on the remote computer while the AI key stays on this one. It works with a Core profile and with an own-AI profile, on Linux, macOS and Windows (OpenSSH client).
- **R3.** "Open remote folder" in the desktop Code view, like VS Code Remote-SSH. Files, search, git, terminal and language servers run on the remote. The AI and the key stay in the app. There is a "Recent remotes" list.
- **R4.** From the phone or web app, through the Core, you can use a folder on a linked computer: browse, view and edit files, run commands, and see git status. This works on Android and the iPhone web app.
- **R5.** Remote control of a running `teknik code` or `teknik chat` session. The app (phone, web or desktop) can watch it, send messages, interrupt it and answer approvals. Sharing is started explicitly, can be stopped from either side, and is limited to your own Core account.
- **R6.** From the phone: "start a `teknik code` session on my VPS in folder X". You then watch and steer it through R5.

### Non-goals

- **No hosted relay, account, or default teknik.sh address.** `test/no-hosted-defaults.test.js` stays green. Every address is one the user typed, an ssh target, or their own Core.
- **No SSH client of our own.**
  - Teknik always runs the system `ssh` binary, so the user's `~/.ssh/config`, keys, agent, ProxyJump and known_hosts all apply.
  - Teknik never reads, copies or stores SSH keys or passwords.
  - Teknik never edits `~/.ssh/*` and never passes `StrictHostKeyChecking=no`.
- **Nothing is installed on a remote without a yes** (a prompt, or an explicit `--install` flag).
- **No live sharing with other people.** Sessions are visible only to the same Core user.
- **Windows as the remote side** of R2 and R3 is out of scope for v1. The remote must be POSIX. Windows as the local side is in scope.
- **No interactive terminal (PTY) over the Core for the phone.** R4 runs commands; for an interactive shell, use R5 or ssh.

---

## 2. Feature inventory (rows read by `test/parity-surfaces.test.js`)

Refs are `R<part><nn>`. For example, R101 is part R1, item 1.

| Ref | Feature | Lives | Terminal |
|---|---|---|---|
| R101 | Hands-on picks which computer (per chat, with a default) | chat | gains: `teknik chat --computer <name>`, `/computer` in the REPL |
| R102 | Tool cards and approvals show which computer ran the call | chat | gains: `teknik chat` prints `[on <computer>]` |
| R103 | Default computer for Hands-on | chat | gains: `teknik computers default [name]` |
| R201 | Code on another computer over SSH, the AI key stays here | terminal | gains: `teknik code --ssh <target>` |
| R202 | Install `teknik` on another computer over SSH (asks first) | terminal | gains: `teknik remote install <target>` |
| R301 | Open a remote folder over SSH in the Code view | code | gains: `teknik code --ssh <target>` |
| R302 | Recent remotes in the Code view | code | n/a: the terminal's list is `~/.ssh/config` and shell history |
| R303 | `teknik remote --stdio`, the helper behind remote folders | terminal | gains: `teknik remote --stdio` |
| R401 | Files on a linked computer from the app: browse, view, edit | chat | gains: `teknik computers files <pc> [path]` |
| R402 | Run a command and see git status on a linked computer from the app | chat | gains: `teknik computers run <pc> -- <cmd>` |
| R403 | Folders a computer allows (set only on that computer) | computer | gains: `teknik core settings folders` |
| R501 | Share a running terminal session with your Core (full or view-only, revocable) | terminal | gains: `teknik code --share` |
| R502 | Watch and steer a shared session from the app: messages, approvals, interrupt, stop | chat | gains: `teknik live` |
| R503 | Share a `teknik chat` session | terminal | gains: `teknik chat --share` |
| R601 | Start a coding session on a linked computer from the app | chat, computer | gains: `teknik computers session <pc> <folder>` |

---

## 3. Security model

### 3.1 What crosses which wire

| Feature | Wire | What crosses | What never crosses |
|---|---|---|---|
| R1 | App to Core (HTTPS, cookie or `tk_`); Core to node (WSS `/node/connect`, `tn_`) | The chosen computer name (`conversations.meta.computer`, `settings.default_computer`); tool frames to that one node | Nothing new |
| R2 | Local `ssh -R` tunnel; local proxy to Core or provider (HTTPS) | Remote OpenCode gets **T**, a 32-byte random per-run token, and a tunnel URL `http://127.0.0.1:<P>`. Requests come back through the tunnel. The local proxy checks T, swaps in the real key, and forwards only allowlisted paths. | The `tk_` key, the provider key, and the Core address (the remote only sees `127.0.0.1:<P>`) |
| R3 | `ssh -T host teknik remote --stdio` (NDJSON JSON-RPC); `ssh -t` in a local PTY for the terminal | File contents, search hits, git output, LSP frames | Any AI key, any prompt or AI traffic (the AI runs in the local webview) |
| R4 | App to Core (`/api/computers/:name/*`, scope `computers`, owner only); Core to node (`files` frames) | Paths relative to an allowed root, file text (2 MB cap), commands, output (100 KB cap) | Anything outside the roots the computer itself allows |
| R5 | Terminal (plugin or REPL) to Core: POST events and an SSE command stream. App to Core: SSE and POST. | Session events (text, tool calls with a 4000-char preview, permission requests), messages from the app, approval replies | The terminal's AI key (it stays in the terminal), file contents beyond the previews |
| R6 | Core to node frame `session_start` | A short-lived scoped API key minted for that session, the folder, an optional first prompt | Long-lived keys. The session key is revoked when the session ends. |

### 3.2 Auth and scopes

These go into `core/auth.js` `SCOPES` / `SCOPE_BY_PREFIX` (WP-R0).

- **New scope `computers`**: "Browse, edit and run commands in folders on your computers (owner only)". It covers `/api/computers*`. Routes also require `req.user.userName === TEKNIK_OWNER`, like `/api/engines`. Browser sessions have it. The device link may ask for it. `teknik login` asks for full access, which includes it.
- **`/api/live*` maps to `conversations`**: the same scope as `/api/approvals`. Host routes also require the **same key id** that created the session.
- **Node ownership (WP-R1, migration `019_node_token_owner.sql`)**:
  - Add `node_tokens.user_id bigint NULL REFERENCES users(id)`.
  - `core/api/pair.js` fills it from `node_pair_codes.user_id`.
  - Old rows get the owner.
  - `checkNodeToken` returns `user_id`. `nodes.list({userId})` and target selection only see that user's nodes.
- **The computer decides its own reach.** Extra folders for R4 and the R6 session switch live only in that computer's `~/.config/teknik/engine.json` (`folders`, `sessions`). Core can never widen them, so a compromised Core cannot reach more than Hands-on already can.

### 3.3 Approvals

- **R1.** Tool calls still need approval as today. "Always" from a Hands-on approval now stores `pc_shell@<computer>` in `settings.auto_approve`. A plain `pc_shell` keeps meaning every computer, so old settings still work. `APPROVABLE` in `core/settings.js` accepts `<tool>@<name>` where the name matches `/^[\w.@-]{1,80}$/`.
- **R2 and R3.** OpenCode's own permission prompts run on the remote TTY, as they do locally. There is no new approval path.
- **R4.**
  - Writes and runs are direct owner actions in the UI. The app shows a confirm dialog before each run.
  - The API needs `confirm:true` for `run` and for writes that overwrite.
  - Everything is audit-logged: `computer.files.write`, `computer.run` (with the command and exit code, not the output).
- **R5.**
  - OpenCode permission requests appear in the approvals inbox as kind `live`.
  - Decisions map as: `once`→`once`, `always`→`always`, `refuse`→`reject`.
  - Whoever answers first wins: the terminal or the app.
  - `--share=view` sessions accept no input and no approvals (409 `view_only`).
- **R6.** Off by default on every computer. It is turned on locally (`teknik core settings set sessions on`), and the app asks for confirmation before each start.

### 3.4 Revocation

| Feature | How it ends |
|---|---|
| R2 | The tunnel and T die with the `ssh` process; the proxy exits with it. |
| R3 | Closing the window kills `ssh` (owner label, like `Ptys::kill_owned_by`). |
| R5 | `/unshare` in OpenCode, Ctrl+C, "Stop sharing" in the app (`DELETE /api/live/:id`), or revoking the terminal's key. Key revocation closes the host SSE through `trackKeyRequest`, and the hub ends the session. |
| R6 | Ending the session revokes its minted key (`auth` revoke plus pg NOTIFY, as in section 17 of `docs/contracts.md`). An hourly sweep revokes keys past `expires_at`. |

### 3.5 SSH hygiene

These rules are shared by R2 (JS, `packages/cli/ssh/ssh.js`) and R3 (Rust, `desktop/src-tauri/src/remote/ssh.rs`).

- **Target syntax.** Accept `[user@]host[:port]`, an ssh config alias, `ssh://user@host[:port][/path]`, or IPv6 in brackets.
  - Refuse anything starting with `-`, containing whitespace, control characters, `'`, `"` or `;`, or longer than 255 characters. This blocks `-oProxyCommand=` injection.
  - Always put `--` before the target.
- **Options always passed:** `-o ServerAliveInterval=15 -o ServerAliveCountMax=3`.
  - R3 and the probe also pass `-o BatchMode=yes`: no password prompt the app cannot show. The error message suggests a key or agent, or running `ssh <target>` once in a terminal to accept the host key.
  - R2 runs in a terminal and keeps prompts.
- **POSIX only:** `-o ControlMaster=auto -o ControlPath=<TEKNIK_HOME>/run/ssh/%C -o ControlPersist=60`, with the folder at mode 0700. Windows OpenSSH has no ControlMaster, so expect two authentications; an agent or key avoids prompting twice.
- **Remote command.** Always this, with the path quoted for POSIX sh:
  `sh -lc 'T=$(command -v teknik || echo "$HOME/.local/bin/teknik"); exec "$T" <args>'`
- **Banners.** The helper prints a sentinel line `\x1eTEKNIK <kind> 1\n` before any protocol output. Callers drop every byte before it, so login-shell banners on stdout cannot corrupt the stream.
- **Override.** `TEKNIK_SSH_BIN` replaces `ssh`, for tests and for non-standard installs.

---

## 4. R1: which computer Hands-on uses (contract section 31)

Built by WP-R1 (2026-12-20). Tests: `test/hands-on-target-core.test.js`, `test/hands-on-target-app.test.js`, the last test in `test/teknik-cli-chat.test.js`.

**Data.** No new table.
- `conversations.meta.computer` is a string matching `/^[\w.@-]{1,80}$/`, or null. Section 27 of the contracts gains the key.
- `settings.default_computer` is a string or null.
- `PATCH /api/settings` validates it with the same regex. A name that is not connected is allowed; it may be offline.

**Resolution.** New `nodes.resolveTarget({userId, conv, settings})`. It returns `{node|null, name|null, reason}`:
1. `conv.meta.computer`, then `settings.default_computer`, if set: use that node if it is online with tools. Otherwise return `{node:null, name, reason:'offline'}`. **Never fall back** to another computer.
2. Nothing set: if exactly one of this user's computers has tools, use it. Otherwise return `reason:'ambiguous'`. The model is told to ask the owner to pick a computer, and the app shows the picker.

**Code changes.**
- `core/nodes.js`: `pickToolNode(name, {userId, target})` (the old signature keeps working for crew templates, filtered by user); `list({userId})`.
- `core/tools.js`: `availability({node})`, `schemaFor(enabled, {node})`, and `run(name, args, ctx)` uses `ctx.node`. Results that fail say "your computer \<name> is offline".
- `core/agent.js`:
  - `runTurn` resolves the target once per turn.
  - `buildSystem` names the computer and its workspace.
  - `tool_call` and `tool_result` SSE events gain `computer`.
  - Stored `tool_calls[i].computer` lives in the jsonb, so no migration is needed.
  - The `waitApproval` info gains `computer`.
- `GET /api/approvals` items gain `computer`.

**API (`core/api/computers.js`, new, scope `computers` for writes).**
- `GET /api/computers` returns `{data:[{name, online, version, workspace, sandbox, tools:bool, files:bool, roots:[{id,label}], sessions:bool, connected_at}], default}`. It is readable with `conversations` scope too, so the chat picker works with a Code-view key.
- `PUT /api/computers/default {name|null}` is the same as patching the setting.

**App.**
- The Hands-on banner (`renderBanner`) becomes "Hands-on on [computer select]". Choosing patches `conv.meta.computer`, or `state.draftComputer` for a new chat.
- Offline and ambiguous states are shown in the banner.
- Tool cards (`app/js/render.js`) show an "on \<name>" chip.
- Approvals show "Run on \<name>?".

**CLI.**
- `teknik chat --computer <name>` and `/computer [name]` in the REPL.
- `teknik computers default [name]`.
- `teknik computers` shows the default and the tools state.
- `packages/cli/render.js` prints `[on vps]` on tool lines.

**Own-AI mode.** Hands-on needs a Core. No change: it already exits 4.

---

## 5. R2: `teknik code --ssh` (contract section 32)

```
teknik code --ssh user@host[:/path] [--install] [--share[=view]] [-- opencode args]
teknik remote install <target> [--yes] [--node-from-nodejs-org]
teknik code --tunnel <id> [dir] [-- opencode args]     (remote side, hidden; run by the local side)
```

### Local side (`packages/cli/ssh/{target,ssh,proxy,tar,install,run}.js`)

1. Resolve the profile. With none, exit 3.
2. **Probe the remote.** Run `ssh <target> sh -lc '…teknik remote --version --json; uname -sm; node -v; echo $HOME'`. Parse after the sentinel. The remote needs `protocol.tunnel >= 1`.
   - If the remote has no `teknik` (or an old one), offer to install it (WP-R2 `install.js`).
     - The prompt asks: "Install teknik \<version> on \<host> into ~/.local/share/teknik/cli and ~/.local/bin/teknik?"
     - With no TTY, exit 2 naming `--install`.
   - **How it installs:** a ustar stream written in Node (no `tar.exe` needed on Windows) of this CLI's own files (`$TEKNIK_HOME/cli`, or `packages/cli` plus vendor from a checkout), piped to `ssh <target> sh -c 'umask 022; mkdir -p …/cli.partial && tar -xf - -C …/cli.partial && mv … && write wrapper'`.
   - **Node 20+ on the remote:**
     - If found, use it.
     - If missing, tell the user. Offer, only on a second explicit yes or `--node-from-nodejs-org`, to fetch Node on the remote from nodejs.org, using the same step as `install/teknik.sh`.
     - Never anything from teknik.sh.
   - OpenCode on the remote: the existing `ensureOpencode` prompt runs on the remote TTY, so it is asked there.
3. **Start the local proxy** on `127.0.0.1:0` (port L) with token T (`crypto.randomBytes(32)`, base64url).
4. **Upload the ticket.** Run `ssh <target> sh -c 'umask 077; mkdir -p ~/.config/teknik/tunnels; cat > ~/.config/teknik/tunnels/<id>.json'`, with stdin = `{"v":1,"url":"http://127.0.0.1:<P>","token":"<T>","kind":"core"|"local","models":{…},"expires_at":…}`.
   - `<id>` is 16 hex characters.
   - `<P>` is a random port in 49152–65535.
5. **Start the session.** Run `ssh -t -o ExitOnForwardFailure=yes -R 127.0.0.1:<P>:127.0.0.1:<L> -- <target> "<remote cmd> code --tunnel <id> <path> -- <args>"`.
   - If the forward fails (exit 255 with "remote port forwarding failed"), pick a new P, rewrite the ticket and retry, up to 5 times.
   - stdio is inherited, so the remote TUI and window resizes work natively.
6. When `ssh` exits: stop the proxy, best-effort delete the ticket, and return ssh's exit code.

### Remote side (`teknik code --tunnel <id>`)

- Read and **delete** the ticket. Refuse it if expired (2 minutes) or if its mode is not 0600.
- Build a one-off profile: `{kind:'core', core:url, api_key:T, oneOff:true}`.
- `launchPlan` sets `TEKNIK_CORE`, `TEKNIK_API_KEY=T` and `OPENCODE_CONFIG_CONTENT`. That content holds the `teknik` provider (`baseURL: <url>/v1`, `apiKey: "{env:TEKNIK_API_KEY}"`, and the models from the ticket) plus the plugin entry with `core:<url>`.
- **The remote user's `opencode.json` is never rewritten** (one-off path).
- The banner prints "AI from \<local hostname> through ssh".

### Proxy (`proxy.js`)

- **Token check.** Constant-time compare of `Authorization: Bearer T`. Otherwise 401.
- **Body limits.** At most 25 MB in. Responses stream (SSE pass-through).
- **Core profile.** Forward to `profile.core` with `Authorization: Bearer <tk_>`. Allowlist, with method and path:
  - `/v1/chat/completions`, `/v1/models`
  - GET `/api/status`, `/api/me`, `/api/settings`, `/api/memories`
  - `/api/conversations*` (GET, PUT external, POST import, POST messages)
  - POST `/api/tools/{web_search,fetch_url,remember,recall,generate_image}/run`
  - GET `/api/files/*`
  - `/api/projects*` (GET), `/api/schedules*`, `/api/crew*`
  - `/api/approvals*`, `/api/live*`
  - Everything else gets 403 `not_through_tunnel`. In particular: `/api/keys`, `/api/settings` PATCH, `/api/engines`, `/api/computers`, and `pc_*` tools.
- **Own-AI profile.**
  - `/v1/chat/completions` and `/v1/models` go to `provider.base_url`, with `Authorization: Bearer <provider key>`. Anthropic kind uses `/v1/messages` with `x-api-key`.
  - The `/api/*` subset the plugin uses is answered **locally** from `packages/local-store`, with the same `STORE_METHODS` mapping as `clientFromStore` in `packages/opencode-plugin/lib.js`. Remote sessions therefore land in this computer's own-AI history (`source:'cli'`, `meta.folder`, `meta.remote = "<target>"`).
- The proxy only ever connects to the profile's Core URL or provider base URL.

**Contract 27 addition.** `meta.remote`: an ssh target string, 1 to 255 characters, shown as "on \<host>". Core never uses it.

**Windows (local).**
- Uses `ssh.exe` from PATH (`%SystemRoot%\System32\OpenSSH`), with no ControlMaster.
- The ustar is written in JS. The proxy is plain Node `http`.
- A CI job on `windows-latest` runs the argument and proxy unit tests.

---

## 6. R3: `teknik remote --stdio` JSON-RPC (contract section 33)

**Transport.**
- `ssh -T [hygiene opts] -- <target> "<remote cmd> remote --stdio"`.
- The helper prints the sentinel `\x1eTEKNIK RPC 1\n`. After it, stdout carries NDJSON JSON-RPC 2.0, one message per line, each line at most 64 MB.
- stderr is the helper's log. The desktop keeps the last 50 lines to show on failure.
- stdin closing means the helper kills its language servers and exits.

**Method list.** Derived from the `code_*` Tauri commands in `desktop/src-tauri/src/code/*.rs`. Parameters keep the camelCase that `adapter-tauri.js` already sends. Results and error strings must match the Rust ones exactly.

| Tauri command (`invoke`) | RPC method | Params | Result | Parity rules (from the Rust source) |
|---|---|---|---|---|
| (new) | `hello` | `{client, version, protocol:1}` | `{protocol:1, version, platform, hostname, home, features:{fs,search,git,lsp,pty:false}}` | `hostname` replaces `code_host_name` for the window title |
| `list_dir` | `fs.listDir` | `{dir}` | `[{name, path, dir}]` | Symlinks to folders count as `dir`. Sorted: folders first, then case-insensitive name. |
| `read_file` | `fs.readFile` | `{path}` | string | Over 20 MB: "This file is too large to open in the editor (over 20 MB)." Not UTF-8: "This file is not text (or not UTF-8), so it cannot be opened here." |
| `write_file` | `fs.writeFile` | `{path, text}` | null | |
| `create_file` | `fs.createFile` | `{dir, name}` | path | `check_name` rules. "\<name> already exists". `create_new`. |
| `create_dir` | `fs.createDir` | `{dir, name}` | path | Same as above |
| `rename_path` | `fs.rename` | `{path, newName}` | path | Same parent. "\<name> already exists". |
| `remove_path` | `fs.remove` | `{path}` | null | Recursive for folders; a symlink is removed, not followed |
| `search` | `search` | `{root, query, caseSensitive, max}` | `[{path, line, col, text}]` | Follows the Rust `ignore` crate's defaults (corrected by WP-R0 against `search.rs`): hidden files and folders skipped; `.gitignore` applies only inside a git repo; `.ignore` files apply everywhere. Files over 2 MB skipped. Binary means a NUL byte in the first 8000. Empty query gives `[]`. One hit per line. `max` capped at 10000. `text` 300 characters. `col` counts characters, starting at 1. Implementation: a walk with a `.gitignore` parser (no rg dependency). Cancellable. |
| `git_run` | `git.run` | `{cwd, args}` | `{code, stdout, stderr}` | Same `GIT_ALLOWED` (`status diff show add restore commit branch switch log rev-parse`) and `git_check_args`. `-c core.quotepath=off -c color.ui=false`. `GIT_TERMINAL_PROMPT=0`, `GIT_OPTIONAL_LOCKS=0`. stdin null. |
| `lsp_start` | `lsp.start` | `{command, args, cwd}` | id | "could not start \<cmd>: \<err>" |
| `lsp_send` | `lsp.send` | `{id, message}` | null | The helper adds the `Content-Length` framing. "language server is not running". |
| `lsp_stop` | `lsp.stop` | `{id}` | null | |
| event `lsp-message` | notification `lsp.message` | `{id, message}` | | Body only, unframed |
| event `lsp-exit` | notification `lsp.exit` | `{id}` | | |
| `pty_*` | not over RPC in v1 | | | See the terminal note below |
| (new) | `$/cancel` | `{id}` | | Cancels a running `search` |
| (new) | `shutdown` | `{}` | null | Stops language servers, then exits |

**Errors.**
- `-32000` with `message` set to the exact Rust error string.
- `-32601` for an unknown method; the desktop hides the feature.
- `-32602` for bad parameters.

**Versioning.** `protocol` is an integer. New methods are additive. `features` tells the desktop what to show.

**Terminal in remote folders.**
- The desktop starts a **local** PTY (reusing `pty.rs`) that runs `ssh -t [opts] -- <target> "cd '<cwd>' && exec \"${SHELL:-sh}\" -l"`.
- Resize, colours and job control then work through ssh's own window-change handling, with no native module on the remote.
- `pty.*` method names are reserved for a later helper.

**Desktop side (`desktop/src-tauri/src/remote/`).**
- Remote windows use the label `code-<sha256("ssh:" + target + "\n" + path)[0..8]>` and the URL `code/index.html?remote=<target>&folder=<path>`. The existing `code-*` capability covers them.
- New commands, all owned by the window that calls them:
  - `remote_connect(target) -> {hello}`, which spawns ssh per window.
  - `remote_call(method, params) -> Value`.
  - `remote_disconnect()`.
  - `remote_pty_spawn(cwd, cols, rows) -> id`, which uses the existing `pty-data` / `pty-exit` events and `pty_write/resize/kill`.
  - `remote_recent() -> [{target, path, opened_at}]`.
  - `code_open_remote(target, folder)`.
- Events `remote-lsp-message`, `remote-lsp-exit` and `remote-closed {reason, log}` go to the owner window.
- `on_window_destroyed` also kills that window's ssh.
- Recents go in `<app config>/code-remotes.json`, at most 10, newest first. Full targets stay in Rust; the chat-side `teknikNative` is unchanged in v1.
- **Installing from the desktop:** if the helper is missing, the window offers "Install teknik on \<host>". On yes, it runs the local `teknik remote install <target> --yes --json` when a local `teknik` exists. Otherwise it shows the one-line instruction. The desktop never installs anything silently.

**Code view.**
- `desktop/code/src/adapter-remote.js` has the same interface as `adapter-tauri.js`:
  - `listDir`, `readFile`, `search`, `git` (via `makeGit`) and `lsp` call `remote_call`.
  - The terminal uses `remote_pty_spawn`.
  - `pickFolder` opens a remote folder browser built on `fs.listDir` from `hello.home`.
  - `fileUri` gives `file://<remote path>`, which is right because the language server runs remotely.
  - `credentials`, `hostName` and updates stay local.
- `main.js` chooses the adapter from `?remote=`.
- The welcome page gets "Open remote folder…" (target and path) and a "Recent remotes" list.
- The AI panel and project AI use the adapter unchanged. Their conversations carry `meta.folder` (remote path) and `meta.remote`.

---

## 7. R4: a linked computer's folders from the phone (contract section 34)

**Node protocol (contract section 10 additions).**
- core → node: `{t:'files', id, op, args}`.
- node → core: `{t:'files_result', id, ok, result, error?, code?}`.
- `hello.capabilities` gains `files:bool` (follows `tools`), `roots:[{id, label, write}]` and `sessions:{on, opencode:'2.6.4'|null}`.

**Roots.**
- `workspace` (the existing workspace) is always present.
- Extra roots come from `engine.json` `folders:[{path, label?, write?:bool}]`, edited only on that computer: `teknik core settings folders add <path> [--read-only]`, or "This computer" > Settings.
- Every path is resolved with `resolveInside(rootReal, rel)`; realpath checks block symlink escape.

**Ops (`node/engine/files.js`).**

| Op | Behaviour | Limits |
|---|---|---|
| `roots` | List the roots | |
| `list {root, path}` | Directory entries | At most 2000 entries |
| `read {root, path}` | `{text|null, binary, size, mtime_ms, sha256}` | 2 MB |
| `write {root, path, text, base_sha256?}` | Conflict if the file changed since `base_sha256`. Refused on a read-only root. | |
| `search {root, path, query, case_sensitive, max}` | Same rules as RPC `search` (shared module `packages/cli/remote/search.js` copied into `node/engine`, kept in sync by `test/remote-search-sync.test.js`) | |
| `git_status {root, path}` | `git status --porcelain=v2 -b`, parsed to `{branch, ahead, behind, files:[{path, index, work}]}` | |
| `git_diff {root, path, file, staged}` | Diff text | 200 KB |
| `run {root, cwd, command, timeout_s}` | `runShell` with cwd inside the root. bwrap binds that root read-write. | Output 100 KB, timeout up to 600 s |

**Core API (`core/api/computer-files.js`, scope `computers`, owner only, audited).**
- `GET /api/computers/:name/roots`
- `GET .../files?root=&path=`
- `GET .../file?root=&path=`
- `PUT .../file {root, path, text, base_sha256, confirm?}` returns 409 `changed` on a conflict
- `POST .../search`
- `GET .../git?root=&path=`
- `GET .../git/diff?…`
- `POST .../run {root, cwd, command, timeout_s, confirm:true}`

Errors: 404 if the computer is not connected, 409 `not_supported` for an old engine, 403 if not the owner.

**App.**
- New page `#/computers/<name>`, in `app/js/computer-files.js` and `app/computer.css`. Mobile-first (390×844), it shows:
  - a root picker and breadcrumbs;
  - a file list;
  - a viewer and editor (a monospace textarea with save and the conflict message);
  - a git panel (branch, changed files, tap for the diff);
  - a "Run" box with a confirm dialog and the output.
- Entry points: Settings > Computers row "Open files", and the Hands-on banner "Browse".
- The iPhone web app and Android (the desktop crate's Android build shows the same Core page) need nothing native.

**CLI.** `teknik computers files <pc> [root:path]`, `teknik computers cat|edit <pc> <root:path>` (`edit` uses `$EDITOR` on a temp copy, then PUT with `base_sha256`), and `teknik computers run <pc> [--root r] -- <cmd>`.

---

## 8. R5: live sessions (contract section 35)

**Hub.** `core/live.js` keeps sessions in memory, like approvals. A Core restart ends them; the conversation mirror (sections 14 and 27) keeps the transcript.

| Method | Path | Who | Body / result |
|---|---|---|---|
| POST | `/api/live` | Host: a key with `conversations` | `{kind:'code'|'chat', mode:'full'|'view', title, folder?, host?, remote?, computer?, conversation_id?, agent:{name, version}}` returns 201 `{id, mode, expires_idle_s:120}` |
| GET | `/api/live/:id/host` | Host (same key id) | SSE of commands. Each `event: command`, data `{seq, type, …}`. `: ping` every 15 s. |
| POST | `/api/live/:id/events` | Host | `{events:[…]}` (at most 200 events / 256 KB per call) returns `{ok, last_seq}` |
| GET | `/api/live` | Viewer (same user) | `{data:[{id, kind, mode, title, folder, host, remote, computer, conversation_id, state, waiting:n, started_at, last_event_at}]}` |
| GET | `/api/live/:id` | Viewer | The session plus `events` (the last 500) |
| GET | `/api/live/:id/stream` | Viewer | SSE `event: <type>`, `id: <seq>`. `Last-Event-ID` resumes. `ended` is final. |
| POST | `/api/live/:id/input` | Viewer, mode full | `{type:'message', text}` (at most 32 KB) or `{type:'interrupt'}` returns 202. 409 `view_only`. |
| DELETE | `/api/live/:id` | Host or viewer | Ends sharing. The terminal session keeps running locally. |

**Approvals inbox (section 26).**
- New kind `live`, with id `live:<sid>:<request_id>`.
- Fields: `{tool: action, arguments:{resources, metadata}, title, live_id, computer?, host}`.
- `decide` sends a `permission_reply` command. The item is also removed when the host reports `permission_resolved`.

**Events, host → Core.** Text fields are capped at 16 KB; tool output previews at 4000 characters.
- `hello {agent, version, folder, host, model}`
- `user_message {text, from:'terminal'|'app'}`
- `text {part_id, delta}`, `text_end {part_id}`, `reasoning {part_id, delta}`
- `tool {call_id, name, input_preview, status:'running'|'ok'|'error', output_preview?, subagent?}`
- `permission {request_id, action, resources, metadata_preview}`, `permission_resolved {request_id, reply, by}`
- `status {state:'idle'|'busy', step?}`
- `end {reason}`

**Commands, Core → host.**
- `message {id, text}`
- `permission_reply {request_id, reply:'once'|'always'|'reject'}`
- `interrupt {}`
- `stop {reason}`

**Limits and lifecycle.**
- At most 5 live sessions per user.
- A ring buffer of 2000 events or 2 MB per session.
- The host must open `/host` within 30 s and post an event (at least `status`) every 60 s.
- With no host stream for 120 s, the session ends.
- Key revocation ends it (`trackKeyRequest` closes `/host`).
- Audit: `live.start`, `live.input` (length only), `live.decide`, `live.stop`.

**Host implementations.**
- **`teknik code --share[=view]`** passes `share:{mode}` in the plugin options (via `TEKNIK_PLUGIN_OPTIONS` merge in `launchPlan`). The OpenCode plugin then:
  - POSTs `/api/live`;
  - opens `/host` with a streaming fetch;
  - subscribes to `SESSION_EVENTS` plus `permission.asked` and `permission.replied` and maps them to events;
  - handles commands with `ctx.session.prompt({sessionID: root, …})`, `ctx.permission.reply({requestID, reply})` and `ctx.session.interrupt({sessionID})`;
  - offers `/share`, `/share view` and `/unshare` slash commands through `command.transform`.
  - Before launch, the terminal prints a notice: "Shared with \<core> (your account). The app can send messages and approve. /unshare stops."
  - Through R2, the `/api/live*` calls go through the tunnel proxy.
- **`teknik chat --share[=view]`** (Core profile; own-AI exits 4):
  - The REPL registers a `kind:'chat'` session with `conversation_id`.
  - It reads `/host`, and an app `message` is submitted as if typed, so the terminal renders the reply.
  - Hands-on approvals already use the inbox (conversation kind), so the REPL's existing prompt and the app both work.
- **`teknik live [list|watch <id>|send <id> <text>|stop <id>]`** watches or steers from another terminal.

**App.**
- New page `#/live/<id>`, in `app/js/live.js`. It shows:
  - the streamed transcript (reusing `render.js` tool cards);
  - approval buttons inline;
  - a composer (hidden for view-only);
  - Interrupt and "Stop sharing" buttons;
  - a header showing folder, host and computer.
- The sidebar shows a "Live" badge listing `GET /api/live`, polled every 10 s, or the stream while the page is open.
- The desktop gets this for free; the main window is the app.

---

## 9. R6: start a session on a linked computer (contract section 36)

- **On the computer.** `engine.json` `sessions:true` is off by default, and the computer must have `teknik` and OpenCode. The capability says which.
- **API.** `POST /api/computers/:name/sessions {root, path, prompt?, mode:'full'}` (scope `computers`, owner, `confirm:true`). Core then:
  1. mints a key with scopes `chat, conversations, tools`, named "Session on \<pc> (\<folder>)", with `expires_at` = now + 24 h. Migration `020_api_key_expiry.sql` adds `api_keys.expires_at` and the hourly revoke sweep.
  2. sends `{t:'session_start', id, cwd, core, key, prompt}`.
- **Engine** (`node/engine/sessions.js`):
  - runs `teknik code --headless --share=full <cwd>`, with `TEKNIK_CORE` / `TEKNIK_API_KEY` in the child environment only (never on disk);
  - reports `{t:'session_started', id, live_id}` or `session_failed`;
  - `{t:'session_stop', id}` kills it. Core revokes the key when the live session ends.
- **`--headless`.** Spike first: confirm with OpenCode 2.6.4 which mode keeps the plugin loaded and accepts `session.prompt` with no TTY. Candidates are the background `service` or a `--standalone` private server driven by `run`. The nightly workflow then pins it.
- **App.** On the computer's files page, a "Start a coding session here" button opens `#/live/<id>`. **CLI:** `teknik computers session <pc> <root:path> [--prompt]`.
- **Built by WP-R6 (2026-12-20).** Spike: `teknik code --headless` runs `opencode serve --stdio --port 0`, waits for the plugin to share the folder, prints `{"live_id"}`, and sends the first message as live input. The nightly OpenCode workflow runs it against the pinned and latest OpenCode. Details and deviations are in contract section 36.

---

## 10. Registry entries to add (`packages/features/registry.json`, WP-R0)

| id | ref | lives | terminal | app |
|---|---|---|---|---|
| `chat.hands-on-computer` | R101 | chat | gains `teknik chat --computer` | none (the mode is already on `chat.hands-on`) |
| `chat.tool-computer` | R102 | chat | gains `teknik chat` | |
| `computers.default` | R103 | chat | gains `teknik computers default` | |
| `cli.ssh` | R201 | terminal | gains `teknik code --ssh` | |
| `cli.remote-install` | R202 | terminal | gains `teknik remote install` | |
| `code.remote` | R301 | code | gains `teknik code --ssh` | |
| `code.remote-recent` | R302 | code | n/a ("the terminal's list is ~/.ssh/config") | |
| `cli.remote-helper` | R303 | terminal | gains `teknik remote --stdio` | |
| `computer.files` | R401 | chat | gains `teknik computers files` | `pages:["computers"]`, added by WP-R4 with the route |
| `computer.run` | R402 | chat | gains `teknik computers run` | |
| `computer.folders` | R403 | computer | gains `teknik core settings` | |
| `live.share` | R501 | terminal | gains `teknik code --share` | |
| `live.watch` | R502 | chat | gains `teknik live` | `pages:["live"]`, added by WP-R5a with the route |
| `live.chat-share` | R503 | terminal | gains `teknik chat --share` | |
| `computer.sessions` | R601 | chat, computer | gains `teknik computers session` | |

**Changes to `test/parity-surfaces.test.js` (WP-R0):**
- `REF = /^[ASEKCTMXR]\d+$/`.
- `planRefs()` also reads section 2 of `docs/plans/remote.md`.
- `PENDING` gains `remote` (WP-R2/R3a) and `live` (WP-R5b).
- `NOT_BUILT` lists every R ref (every one except R302, which is n/a). An entry in `NOT_BUILT` is exempt from the "command lists the feature" and "home reaches it" checks; its base command must still exist or be in `PENDING`. `test/teknik-cli-unit.test.js` likewise only requires commands to claim `has` entries.
- Each work package deletes its own lines and flips its entries to `has` when built.
- Each work package adds its home entries in `packages/cli/home.js`:
  - Code section: "Code on another computer (ssh)", "Share this session".
  - Chats section: "Live sessions".
  - Computers section: "Files", "Run", "Session".

---

## 11. Work packages

Every package works in its own worktree and branch, ends with `npm test` green, breaks each new check once on purpose, and keeps `no-hosted-defaults` and `parity-surfaces` passing.

### Wave 0 (sequential, small)

**WP-R0 Contracts, registry, scopes**
- Files:
  - `docs/contracts.md`: new sections 31–36, plus additions to sections 10, 26 and 27.
  - `docs/plans/remote.md`: this plan.
  - `packages/features/registry.json`
  - `test/parity-surfaces.test.js`
  - `core/auth.js`: the `computers` scope, `/api/computers` → `computers`, `/api/live` → `conversations`.
  - `test/security-scopes.test.js`
- Done:
  - The contracts are reviewed.
  - `parity-surfaces` passes with every R ref in `NOT_BUILT` / `PENDING`.
  - Scope mapping is tested: `/api/live` needs `conversations`, `/api/computers` needs `computers`, and a key without `computers` gets 403.

### Wave 1 (five packages in parallel)

**WP-R1 Hands-on picks the computer** (owns `core/nodes.js`, `core/agent.js`, `core/tools.js`, `app/app.js`, `packages/cli/commands/chat.js`, `packages/cli/commands/computers.js`)
- Files:
  - `migrations/019_node_token_owner.sql`
  - `core/auth.js`: `checkNodeToken` returns `user_id` (after R0)
  - `core/api/pair.js`
  - `core/nodes.js`: `resolveTarget`, the user filter, `list({userId})`
  - `core/tools.js`, `core/agent.js`, `core/settings.js` (`default_computer`, `tool@computer`)
  - `core/api/conversations.js` (`meta.computer`)
  - `core/api/computers.js` (new: list and default)
  - `core/api/approvals.js` (the `computer` field)
  - `core/api/system.js` (`/api/status` nodes filtered)
  - `core/server.js` (one line)
  - `app/app.js` (`renderBanner`, `draftComputer`), `app/index.html` (the banner select), `app/js/render.js` (chip), `app/js/settings.js` (default computer row)
  - `packages/cli/{commands/chat.js, commands/computers.js, render.js, home.js}`
  - `crew/templates` callers if they use `pickToolNode`
- Tests:
  - `test/hands-on-target-core.test.js`: two fake nodes over `ws` with `tn_` tokens. It checks routing by `meta.computer`; that an offline target errors with no fallback; that ambiguous asks the owner to pick; that a non-owner user sees no computers and gets no `pc_*` tools; the `computer` field in SSE and stored `tool_calls`; and `pc_shell@vps` auto-approve.
  - `test/hands-on-target-app.test.js`: the picker and the chip.
  - An extension of `teknik-cli-chat.test.js`.
- Done: two computers online, each chat runs on its chosen one, and the phone shows "on vps" on every card.

**WP-R2 `teknik code --ssh` and `teknik remote install`** (owns `packages/cli/commands/code.js` and `packages/cli/ssh/*`)
- Files:
  - `packages/cli/ssh/{target.js, ssh.js, proxy.js, tar.js, install.js, run.js}`
  - `packages/cli/commands/code.js` (`--ssh`, `--install`, `--tunnel`, the one-off `OPENCODE_CONFIG_CONTENT` builder)
  - `packages/cli/commands/remote.js`: **only** the `install` and `--version` actions. WP-R3a adds `--stdio` in a separate file (`packages/cli/remote/stdio.js`) and wires it with one line.
  - `packages/cli/home.js` (the Code section entry)
  - `test/fixtures/fake-ssh.js`: it emulates `-R` with a local TCP forward, runs the "remote" command with `sh -c` under a temporary `HOME`, and records argv.
  - `test/teknik-cli-ssh.test.js`
  - `packages/cli/README.md`
- Tests:
  - Target parser: rejects `-oProxyCommand=x`, `host;rm`, and anything else unsafe.
  - The argv per platform: ControlMaster on POSIX only; `--` always before the target; `ExitOnForwardFailure`.
  - Proxy: 401 without T; 403 on `/api/keys`, `/api/engines` and `/api/tools/pc_shell/run`; SSE streams pass through.
  - **No secret on the remote:** scan the fake remote HOME, the recorded argv and the child environment for `tk_` and the provider key; there must be none.
  - Own-AI: the session lands in the local store.
  - Ticket: deleted after read, and refused when expired or with the wrong mode.
  - Install: without a TTY, exit 2 naming `--install`; with `--install`, the files unpack; the Node prompt is separate.
  - Port retry.
  - A Windows CI job runs the unit subset.
- Done: from this computer, `teknik code --ssh me@vps:/srv/app` opens OpenCode on the VPS using a local Core key and, separately, a local own-AI key. Neither key exists anywhere on the VPS.

**WP-R3a `teknik remote --stdio` helper** (owns `packages/cli/remote/*`)
- Files:
  - `packages/cli/remote/{stdio.js, rpc.js, fs.js, search.js, git.js, lsp.js, gitignore.js}`
  - one line in `packages/cli/commands/remote.js` (coordinate with R2: R2 creates the file and R3a adds the `--stdio` branch; merge R2 first)
  - `test/teknik-remote-stdio.test.js`
  - `test/fixtures/fake-lsp.js`
- Tests:
  - Conformance with the table in section 6: the sentinel; the sort order; exact Rust error strings, using `git_check_args` and `check_name` cases ported from the `cargo test` in `git.rs` and `fs.rs`; the 20 MB and non-UTF-8 messages.
  - `search` respects .gitignore inside a git repo and not outside one (as the Rust `ignore` crate does), skips hidden files and folders, and cancels.
  - The LSP framing round trip.
  - stdin EOF kills language servers.
  - Unknown method gives -32601.
- Done: the helper passes the suite on Linux and macOS in CI.

**WP-R3b Desktop remote folders** (owns `desktop/src-tauri/src/{lib.rs, remote/*, code/pty.rs, code/mod.rs}`, `capabilities/code.json`, `desktop/code/src/*`)
- Files:
  - `desktop/src-tauri/src/remote/{mod.rs, ssh.rs, rpc.rs, recent.rs}`
  - `code/pty.rs`: split out `spawn_with(CommandBuilder, …)` for `remote_pty_spawn`
  - `code/mod.rs`: remote window label and URL, `on_window_destroyed`
  - `lib.rs`: handler list
  - `capabilities/code.json`
  - `desktop/code/src/{adapter-remote.js, main.js, remote-dialog.js}`
  - `desktop/code/index.html`
  - `test/desktop-capabilities.test.js`
  - `test/code-remote-adapter.test.js`
  - `test/fixtures/fake-remote-helper.js` (used through `TEKNIK_SSH_BIN` until R3a lands)
- Tests:
  - `cargo test`: target validation, argv (`BatchMode`, no StrictHostKeyChecking override, ControlPath only on non-Windows), remote-command quoting, sentinel skipping, NDJSON framing with partial lines, label stability, recent list cap.
  - JS: the adapter maps every method of `adapter-tauri.js` (an interface-parity check); a browser run of the Code view against the fake helper (tree, open, save, search, git status, LSP message).
- Done: "Open remote folder" on `me@vps:/srv/app` edits, searches, commits and runs a terminal and a language server. A capture of the Code window's traffic shows no AI key and no prompt going to ssh.

**WP-R5a Live sessions: Core, app and OpenCode plugin** (owns `core/live.js`, `core/api/live.js`, `packages/opencode-plugin/*`, `app/js/live.js`)
- Files:
  - `core/live.js`, `core/api/live.js`
  - `core/api/approvals.js` (kind `live`; R1 also adds a field here, so merge R1 first)
  - `core/server.js` (one line)
  - `packages/opencode-plugin/{index.js, lib.js, README.md}` (share option, event mapping, commands, slash commands)
  - `packages/cli/commands/code.js`: one `--share` case and the plugin-options merge (after R2)
  - `app/js/live.js`, `app/app.js` (route `live` and sidebar badge hook only), `app/index.html` (page container), `app/live.css`
  - `packages/features/registry.json` (`pages:["live"]` on `live.watch`)
  - `.github/workflows/opencode-nightly.yml` (a real 2.6.4 run: `permission.asked` → reply from the API)
- Tests:
  - `test/live-core.test.js`: create, host SSE, fan-out, `Last-Event-ID` resume, approvals of kind `live`, decide sends a command, another user gets 404, view-only gives 409, key revoke ends the session, idle timeout, limits.
  - `test/cli-plugin.test.js` extension with a fake ctx: `permission.asked` becomes an event; a reply calls `ctx.permission.reply`; a message calls `session.prompt`; interrupt; `/unshare`.
  - `test/live-app.test.js` in a phone viewport.
- Done: the phone watches a laptop `teknik code --share` session, approves an edit, and sends a follow-up message that OpenCode runs.

### Wave 2 (parallel, after the wave-1 package each depends on)

**WP-R4 Computer files from the app** (after R1; owns `node/teknik-engine.js` and `node/engine/files.js`)
- Files:
  - `node/engine/files.js`
  - `node/teknik-engine.js` (`files` frame, capabilities, `folders` config)
  - `node/engine/cli.js` / settings (`folders add|rm|list`)
  - `core/nodes.js` (append `files()` and the `files_result` case only)
  - `core/api/computer-files.js`, `core/server.js` (one line)
  - `app/js/computer-files.js`, `app/computer.css`, `app/app.js` (route and menu hook), `app/index.html`
  - `packages/cli/commands/computers.js` (`files`, `cat`, `edit`, `run`)
  - `packages/features/registry.json` (`pages:["computers"]`)
  - `core-app` / "This computer" settings UI row for folders (via `packages/core-ops`)
- Tests:
  - `test/node-files.test.js`: escape attempts (`..`, absolute paths, symlinks), a read-only root, caps, the write conflict.
  - `test/computer-files-core.test.js`: owner-only, the `computers` scope, `confirm` required, audit.
  - `test/computer-files-app.test.js` at 390×844.
- Done: on an iPhone browser, the owner opens `~/TeknikWork/site` and an added `~/src/app` on the VPS, edits a file, sees `git status` and runs `npm test`.

**WP-R5b `teknik chat --share` and `teknik live`** (after R1 and R5a)
- Files: `packages/cli/commands/{chat.js, live.js}`, `packages/cli/home.js`, `test/teknik-cli-live.test.js`
- Done: a REPL shared to the phone shows the phone's messages and their replies live. `teknik live watch` mirrors a session in a second terminal.
- Built (2026-12-20): `createChatShare` in `packages/cli/commands/live.js`, the REPL wiring in `chat.js`, `teknik live` (also `interrupt <id>`), home entries, `test/teknik-cli-live.test.js`. Details in `docs/contracts.md` section 35.

**WP-R6 Start a session on a linked computer** (after R2, R4 and R5a; begins with the `--headless` spike)
- Files:
  - `migrations/020_api_key_expiry.sql`, `core/auth.js` (expiry sweep)
  - `core/api/computer-files.js` (`sessions` route)
  - `core/nodes.js` (`session_*` cases)
  - `node/engine/sessions.js`, `node/teknik-engine.js` (one switch line plus the capability)
  - `packages/cli/commands/code.js` (`--headless`)
  - `packages/cli/commands/computers.js` (`session`)
  - `app/js/computer-files.js` (button)
  - `test/computer-sessions-core.test.js`, `test/engine-sessions.test.js` (fake `teknik` binary)
- Done:
  - From the phone: "start in /srv/app" opens a live session that runs on the VPS.
  - Stopping it revokes the minted key, checked with `GET /api/keys`.
  - The feature is refused while `sessions` is off on that computer.

### Wave 3

**WP-R7 Docs and guards**
- Files: `docs/security.md` (a remote section: the wires table, the tunnel allowlist, roots), `docs/code-cli.md`, `packages/cli/README.md`, `README.md`, site Code page; `test/no-hosted-defaults.test.js` (also scans `packages/cli/ssh`, `packages/cli/remote` and `desktop/src-tauri/src/remote`).
- Done: the parity entries are flipped to `has` and `NOT_BUILT` is empty for R.
- Built (2026-12-20): the docs above and the site's Code page; `test/no-hosted-defaults.test.js` must cover the three remote folders and checks that remote code (those folders plus the files, sessions and live modules) names no Teknik server at all. Also: a session started from the app gets the owner's custom instructions in `session_start` (contract section 36, "Session context").

### Dependency order

```
R0 ─┬─ R1 ──┬─ R4 ──┐
    ├─ R2 ──┼───────┼─ R6 ─ R7
    ├─ R3a  │       │
    ├─ R3b (fake helper until R3a)
    └─ R5a ─┴─ R5b ─┘
```

---

## 12. Shared files and who owns them

| File | Owner | Others (append-only, merge order) |
|---|---|---|
| `docs/contracts.md`, `docs/plans/remote.md` | R0 | Each WP adds only "Built by" notes to its own section |
| `packages/features/registry.json` | R0 | R4 and R5a add `app.pages` to their own entry; every WP flips its own entries |
| `test/parity-surfaces.test.js` | R0 | Each WP removes its own `PENDING` / `NOT_BUILT` lines |
| `core/auth.js` | R0 (scopes) | R1 (`checkNodeToken`), then R6 (expiry) |
| `core/server.js` | none | One `register` line each from R1, R5a, R4 |
| `core/nodes.js` | R1 | R4 (`files`), then R6 (`session_*`); each a new function plus a `case` |
| `core/api/approvals.js` | R5a | R1 adds the `computer` field (R1 first) |
| `node/teknik-engine.js` | R4 | R6 (one switch line plus capability) |
| `app/app.js`, `app/index.html` | R1 | R5a (route `live`, badge), then R4 (route `computers`, menu) |
| `packages/cli/commands/code.js` | R2 | R5a (`--share`), then R6 (`--headless`) |
| `packages/cli/commands/chat.js` | R1 | R5b (`--share`, `/share`) |
| `packages/cli/commands/computers.js` | R1 | R4 (`files/run`), then R6 (`session`) |
| `packages/cli/commands/remote.js` | R2 | R3a (one line wiring `--stdio`) |
| `packages/cli/home.js` | none | Each WP appends entries in its own section |
| `packages/opencode-plugin/*` | R5a | nobody |
| `desktop/src-tauri/**`, `desktop/code/**` | R3b | nobody |

Wave 1 has five packages in parallel. Their real overlaps are `code.js` (R2 then R5a, one parse case) and `approvals.js` (R1 then R5a, one field). Everything else is new files or append-only one-liners.

---

## 13. Risks and decisions

- **Password-only SSH in the desktop.** BatchMode is used in v1, with a clear message. Later: an askpass dialog through a tiny bundled helper (not the app binary, which single-instance would capture).
- **Login-shell output.** Handled by the sentinel and by dropping everything before it.
- **`{env:...}` substitution in OpenCode config.** Verified in nightly against 2.6.4. Fallback: `{file:<0600 temp file>}` deleted on exit.
- **R2 opens two SSH connections on Windows.** This is documented; an agent or key makes it seamless.
- **The token T sits in OpenCode's environment on the remote** and could be read there by root. It is worthless once the tunnel closes and is limited by the proxy allowlist; the real key never leaves the local computer. Later hardening for POSIX on both ends: a unix-socket `-R` (mode 0600) instead of TCP.
- **Live sessions are lost when Core restarts.** That is accepted. The mirrored conversation keeps the history, and the host re-registers on its next event (404 makes it create a new session, which shows "resumed" in the app).

---

### Critical Files for Implementation
- /srv/apps/teknik-ai/core/nodes.js
- /srv/apps/teknik-ai/core/agent.js
- /srv/apps/teknik-ai/packages/cli/commands/code.js
- /srv/apps/teknik-ai/desktop/code/src/adapter-tauri.js (and /srv/apps/teknik-ai/desktop/src-tauri/src/code/*.rs, the source of the RPC parity table)
- /srv/apps/teknik-ai/packages/opencode-plugin/index.js
- /srv/apps/teknik-ai/node/teknik-engine.js
- /srv/apps/teknik-ai/test/parity-surfaces.test.js