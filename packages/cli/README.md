# teknik (terminal command)

`packages/cli` is the `teknik` command: Teknik in the terminal. Node 18+, no dependencies, CommonJS. It talks to a
Teknik Core you choose (signed in with the device link) or to your own AI provider. Nothing here has a built-in
server address. Conventions and config files: `docs/contracts.md` section 30. Device link: section 25.

Run it from a checkout with `node packages/cli/bin/teknik.js`, or `npm link` in the repo root (the root
`package.json` has a `teknik` bin entry).

## Layout

| File | What |
|---|---|
| `bin/teknik.js` | entry point, Ctrl+C handling |
| `router.js` | loads every file in `commands/`, parses options, `--help`, `--json`, exit codes, `--features --json`; plain `teknik` on a terminal opens the home |
| `home.js` | the full-screen home (below), built on `packages/tui` (`vendor/tui` in an installed copy) |
| `config.js` | `cli.json`, `credentials.json` (600), import of the old `code.env` / `code.key`, compatibility files |
| `core.js` | Core client (Bearer key, Core error format, server-sent events reader) |
| `render.js` | colour rules, tables, key/value lists, messages and tool cards |
| `prompt.js` | numbered prompts on stderr; without a terminal a prompt is a usage error naming the option to pass |
| `admin.js` | shared by the account and admin commands: Core for the profile, `--yes` confirmations, raw byte requests, a one-command password session for Security and device approvals |
| `image-preview.js` | pictures in the terminal: kitty, iTerm2 or sixel when detected (`TEKNIK_IMAGE_PREVIEW` overrides), else the caller prints a file path |
| `providers.js` | loads `packages/providers` (or `vendor/providers/index.js` in an installed copy) |
| `passthrough.js` | finding and running another program with this terminal and its exit code (`teknik core`, `teknik server`) |
| `local/index.js` | own-AI mode: `clientFor(ctx)` (below), the store, `packages/local-core` |
| `local/opencode.js` | `teknik code` in own-AI mode: the opencode.json provider and plugin entries |
| `local/sync.js` | own-AI sync: Teknik Cloud, WebDAV folder, push into a Core |
| `ssh/*.js` | `teknik code --ssh` and `teknik remote install` (below): `target.js` (ssh targets), `ssh.js` (the system ssh, its options and the remote command), `proxy.js` (the local end of the tunnel), `tar.js` (a ustar writer), `install.js` (probe, install), `keys.js` (`teknik remote key-setup`), `run.js` (both ends of a session) |
| `commands/*.js` | one file per area |
| `subcommands.js` | shared pieces for commands with subcommands: the backend for a feature (Core, or the own-AI store from `local/` when it offers `client(profile, env)` answering the same `/api` paths), dispatch, `--yes` confirmations, stdin text, lookups by id or name |

## Adding a command

Add `commands/<area>.js` exporting a command, or an array of them:

```js
module.exports = {
  name: 'chats',
  summary: 'List, search and open conversations',
  usage: 'teknik chats [search] [--limit n]',
  flags: { limit: { type: 'string', value: 'n', desc: 'how many' } },
  features: ['chats.manage'],            // ids from packages/features/registry.json
  async run(ctx) { /* return a JSON-able result; lists as {data:[...]} */ },
  human(result, ctx) { /* text for people; omit to print inside run with ctx.say */ },
  complete(ctx, words) { /* optional shell completion candidates */ },
};
```

`ctx` has `args`, `flags`, `rest` (after `--`), `json`, `env`, `config` (`require()` gives the profile or exits 3),
`paint` and `render`, `prompt`, `signal`, `stdin`, `say()` (stdout, silent with `--json`), `write()` (stdout without a
newline, for streaming; silent with `--json`), `out()` (stdout even with `--json`, for live feeds that print one JSON
line per event), `note()` (stderr), `stdout` / `stderr` (the streams, for isTTY checks and picture previews),
`interactive`, and `exitCode`. A string flag with `multiple: true` collects every use into an array (`-f a -f b`).
Throw `CliError` / `usage()` / `notSetUp()` / `needsCore(feature)` from `errors.js` for the exit codes.
The unit test checks that every feature id a command lists exists in the registry and that every registry entry
naming the command is listed by it.

## Own AI, no Core

An own-AI profile (`teknik setup --own-ai`) has only a provider and a key. Commands that do not need a Core work the
same way with it, through one client:

```js
const { clientFor } = require('../local');
const client = await clientFor(ctx);          // the Core client, or a LocalCore for an own-AI profile
const conv = await client.post('/api/conversations', { title: null });
for await (const { event, data } of client.sse('POST', `/api/conversations/${conv.id}/messages`, { content: 'hi' }, { signal: ctx.signal })) {
  // start, delta, reasoning, tool_call, tool_result, error, done: the same events as a Core
}
```

`client.local` is true for own AI. `get/post/patch/del/request/sse` take the Core's paths and give its answers:
conversations (list, search with `?q=`, get, rename, delete), messages, memories, projects (with their files, kept in
the project), settings and status. Anything else throws `needsCore` (exit 4, "Crew needs a Teknik Core"). History lives
in `$TEKNIK_HOME/local` (`packages/local-store`), so `teknik chat`, `teknik ask`, `teknik chats`, `teknik memory`,
`teknik projects` and `teknik code` (through the OpenCode plugin's local mode) share it. `chat.js` has
`clientOf(ctx)` for the chat commands, and `subcommands.js` `backend(ctx, feature, {local: true})` opens the own-AI
client on first use. `teknik sync` and `teknik export` / `teknik import` work on it with any profile.

## The home screen

Plain `teknik` on a terminal opens a full-screen home: one section per area (Chats, Code, Crew, Approvals, Projects,
Memory, Schedules, Images, Voice and web, Computers, This computer, Tools, connectors, Settings, Sync and backup,
Server). Each entry is a `teknik` command line (`sectionList()` in `home.js`); Enter hands the terminal to that
command (questions it needs first come up as small boxes) and takes it back after a key press, so the home can never
do less than the commands. Drawn by the home itself: recent chats (Enter continues one), the approvals waiting for
your OK with their count on the menu, and deciding one. `:` runs any command line, `r` checks again, `q` leaves.
Entries for commands this copy does not have are left out. Without a terminal (a pipe, `TEKNIK_NO_TUI=1`,
`TERM=dumb`) plain `teknik` prints help. A new command needs an entry there: `test/parity-surfaces.test.js` checks
that every command and every registry entry with a terminal command is reachable from the home.

## Passthroughs

`teknik core ...` runs `teknik-core` (Teknik Core on this computer: PATH, then `$TEKNIK_HOME/teknik-engine`, then a
checkout; `TEKNIK_CORE_BIN` overrides). `teknik server ...` runs the Core admin tool `bin/teknik.js` where the Core
runs (`TEKNIK_SERVER_DIR`, this folder and above, the checkout teknik runs from, `/opt/teknik`), through
`docker compose exec core` when a compose file's `core` service is running (`TEKNIK_SERVER_MODE=docker|node`
overrides). Words after the command name go through unparsed (a command sets `passthrough: true`); only a leading
`--help` is answered by `teknik`. The exit code is the program's (128 + signal number if it was killed).

## `teknik code`

`commands/code.js` runs OpenCode (upstream, pinned to 2.6.4; `TEKNIK_OPENCODE_VERSION` or `prefs.opencode.version`
picks another) with the Teknik plugin. Words it does not know go to OpenCode unchanged. Its own options:
`--continue <conversation id>` (a private OpenCode server, `--standalone`, with `TEKNIK_CONTINUE`), `--review`
(an `edit` rule set to `ask` through `OPENCODE_CONFIG_CONTENT`, also `--standalone`), `--desktop [dir]` (starts the
desktop app with `--code <dir>`; `TEKNIK_DESKTOP_BIN` overrides where it looks) and `--setup` (install or update
OpenCode, `opencode plugin add`, the config merge, and `~/.local/bin/teknik-code`; `--core`, `--key`/`--key-stdin`,
`--json`). `computer/code.sh` installs `teknik` when it is missing and runs `teknik code --setup`.

Every run merges the current profile into `~/.config/opencode/opencode.json` (or an existing `opencode.jsonc`;
JSONC is read, comments are not kept): the `teknik` provider (a Core's coder/main/quick with
`{file:~/.config/teknik/code.key}`; own AI writes `teknik-own` from `local/opencode.js`, key by `provider.key`) and
one Teknik plugin entry, keeping
every other setting and any plugin option the user set. The previous file goes to `opencode.json.bak-teknik`, and
nothing is written when nothing changed. An unreadable file is left alone on a run; `--setup` saves it as
`opencode.json.bak-teknik-unreadable` and starts fresh. Own AI runs the plugin with `mode: "local"` and `store` set
to `packages/local-store` (`TEKNIK_LOCAL_STORE` overrides); without one the plugin entry is left out. `model`
follows the current profile (`teknik/coder` or `teknik-own/<model>`) unless the user picked one the provider has. `TEKNIK_PLUGIN` (spec, or a local folder that
needs no install), `TEKNIK_PLUGIN_OPTIONS` (JSON merged into the options) and `TEKNIK_OPENCODE_BIN` (this OpenCode,
never installed or updated) are for testing and mirrors.

`teknik-code` is `teknik code --compat`: only a leading `--continue <uuid>` is read, everything else (even `--help`)
goes to OpenCode, exactly like the wrapper `code.sh` used to write. Plain `opencode` keeps working with the same
config.

### Permission modes in the terminal

Same modes and the same `decide()` as the app ([docs/plans/permission-modes.md](../../docs/plans/permission-modes.md)),
loaded from `packages/permissions` by `permissions.js` (shipped as `vendor/permissions`).

- `teknik chat --mode ask|edits|auto|plan|bypass` (or `--permission-mode`) sets the mode of the chat, or of its
  project. In the chat, Shift+Tab cycles the modes (Bypass only after its warning was accepted once). `/permissions
  [mode]` shows or switches the mode, and `/approve [auto|edits|ask]` approves a plan and builds. A step the mode let
  through shows "allowed by Auto: reason" under its tool card.
- `teknik ask --mode <m>` does the same for one question.
- `teknik settings permissions mode <m>` sets the mode for new chats and projects, and
  `teknik settings permissions model-check on|off` turns the Quick model check on or off.
- `teknik code --mode <m>` adds the mode's OpenCode rules (`opencodeRules(m, {answer: false})`) to
  `OPENCODE_CONFIG_CONTENT` for that run (`--standalone`). Plan also starts OpenCode's `plan` agent (`--agent plan`,
  unless you pass your own `--agent`).

## `teknik code --ssh` and `teknik remote` (the AI key stays here)

`teknik code --ssh user@host[:/path] [--install] [--node-from-nodejs-org] [-- opencode options]` runs OpenCode on
another computer while the AI stays on this one (docs/contracts.md section 32). Targets are `[user@]host[:port]`, an
ssh config alias, `ssh://[user@]host[:port][/path]` or `[IPv6]`; a path after `:` starts with `/` or `~/`. Anything
starting with `-` or holding spaces, quotes or shell characters is refused (exit 2), and the target always comes after
`--`, so it can never become an ssh option.

How a session runs:

1. `ssh/install.js` probes the remote (`sh -lc`, BatchMode): `teknik remote --version --json` after its sentinel line
   `\x1eTEKNIK VERSION 1`, then `uname -sm`, the Node version and `$HOME`. Login banners before the sentinel are
   dropped. On a terminal a refused BatchMode login is tried once more with ssh's own prompts.
2. No `teknik` there (or one without `protocol.tunnel`): it asks "Install teknik <version> on <host> ...?". `--install`
   says yes; with no terminal and no flag it stops with exit 2 naming `--install`. The CLI's own files (the same set as
   `/install/cli-manifest.json`) go over as a ustar written in Node (`ssh/tar.js`, no tar.exe needed on Windows) into
   `~/.local/share/teknik/cli`, with the wrapper `~/.local/bin/teknik` and `source.json` `{url:null, from:"ssh"}`.
   The remote needs Node 20+; without it, Node 22 is fetched there from nodejs.org only after a second yes or
   `--node-from-nodejs-org`. Nothing is fetched from a Teknik server.
3. `ssh/proxy.js` listens on `127.0.0.1:0` with a random token T (32 bytes). It checks T in constant time
   (`Authorization: Bearer` or `x-api-key`), takes at most 25 MB in, streams answers back (SSE too) and only forwards
   an allowlist: for a Core profile `/v1/chat/completions`, `/v1/models` and the `/api` paths the Teknik plugin uses,
   with the real `tk_` key put on; never `/api/keys`, `/api/engines`, `/api/computers`, `PATCH /api/settings` or a
   `pc_*` tool (403 `not_through_tunnel`). For an own-AI profile chat goes to the provider with its key (an
   Anthropic provider is translated, as Core's upstream does) and the plugin's `/api` calls are answered from the
   local store, so remote sessions land in this computer's own-AI history. The plugin's conversation PUT gets
   `meta.remote` (the target as typed).
4. A ticket `{v:1, url:"http://127.0.0.1:<P>", token:T, kind, models, from, expires_at (2 minutes)}` is written on the
   remote under `~/.config/teknik/tunnels/<id>.json` with umask 077, then
   `ssh -t -o ExitOnForwardFailure=yes -R 127.0.0.1:<P>:127.0.0.1:<L> -- <target> "sh -lc '... teknik code --tunnel <id> <path> -- <args>'"`
   runs with this terminal. A busy P (exit 255, "remote port forwarding failed") gets a new P and ticket, at most 5
   tries.
5. On the remote, `code --tunnel` reads and deletes the ticket at once (refused when missing, expired, of another
   version or readable by others), then runs OpenCode with `TEKNIK_CORE=<tunnel url>`, `TEKNIK_API_KEY=T` and
   `OPENCODE_CONFIG_CONTENT` (the `teknik` provider with `apiKey: "{env:TEKNIK_API_KEY}"` and the ticket's models,
   and the Teknik plugin with `core:<tunnel url>`). The remote user's `opencode.json` and `cli.json` are not written.
   It prints "AI from <this computer> through ssh".
6. When ssh exits the proxy stops, the tickets are removed (best effort) and the exit code is ssh's.

The Core key, the provider key and the Core or provider address never reach the remote: not in a file, argv or the
environment. T is useless once the tunnel closes and is limited by the allowlist.

ssh is always the system `ssh` (`TEKNIK_SSH_BIN` overrides; a `.js` file there runs with this Node). It always gets
`-o ServerAliveInterval=15 -o ServerAliveCountMax=3`; on Linux and macOS also `ControlMaster=auto`,
`ControlPath=$TEKNIK_HOME/run/ssh/%C` (folder mode 700; left out when that path is too long for a socket) and
`ControlPersist=60`, so you sign in once. Windows OpenSSH has no ControlMaster, so expect two sign-ins without a key or
agent. Teknik never reads or stores private keys or passwords, never passes `-i` or `StrictHostKeyChecking=no`, and
changes `~/.ssh` only in `teknik remote key-setup`, when you say yes. The remote must be Linux or macOS. On a terminal,
a refused BatchMode probe is tried once more with ssh's own prompts (password, host key). When `SSH_ASKPASS` is set
with `SSH_ASKPASS_REQUIRE=force` (the desktop app does this when it runs `teknik remote install`), BatchMode is left
out and ssh asks through that program instead. Failures are explained in plain words (`explainSsh` in `ssh.js`:
wrong password, key refused, unknown or changed host key, host unreachable).

`teknik remote key-setup <target> [--yes] [--json]` signs you in with a key instead of a password. With no key in
`~/.ssh` (only `.pub` files are read) it offers to make one with the system `ssh-keygen` (ed25519,
`~/.ssh/id_ed25519`, never over an existing file; ssh-keygen asks for the optional passphrase on the terminal, and
with no terminal the key gets none and you are told). It prints the public key, then offers to add it to
`~/.ssh/authorized_keys` on the target: `ssh-copy-id` when you have it (and the system ssh is used), else one
`sh -c` over ssh that makes `~/.ssh` (700) and `authorized_keys` (600), skips a key that is already there and appends
it otherwise. ssh asks for the password there once. `--json`: `{key_setup, key, created, public_key, host, added,
already, method}`. `TEKNIK_SSH_KEYGEN_BIN` and `TEKNIK_SSH_COPY_ID_BIN` override the programs (tests).

`teknik remote install <target> [--yes] [--node-from-nodejs-org] [--json]` is step 2 on its own (`--yes` instead of
`--install`; `--json`: `{installed, version, host, path}`). `teknik remote --version [--json]` prints the sentinel
and `{version, protocol:{tunnel:1, rpc}, platform, arch, node, home, opencode}`; `rpc` is 1 once
`remote/stdio.js` (`teknik remote --stdio`, the Code view's remote folders) is in the install. Tests:
`test/teknik-cli-ssh.test.js` with `test/fixtures/fake-ssh.js` (a fake ssh that forwards `-R` locally and runs the
remote command under a temporary HOME with a clean environment).

## Live sessions: `--share` and `teknik live`

`teknik code --share[=view]` puts `share:{mode}` in this run's `TEKNIK_PLUGIN_OPTIONS` (never in `opencode.json`) and
runs a private OpenCode server; the plugin registers the session with the Core (`POST /api/live`), streams its events
and acts on what the app sends: messages (`session.prompt`), approvals (`permission.reply`) and interrupts
(docs/contracts.md section 35). Before OpenCode starts it prints "Shared with <core> (your account). The app can send
messages and approve. /unshare stops." `/share`, `/share view` and `/unshare` work inside OpenCode. Through
`--ssh` these calls go through the tunnel proxy.

`teknik chat --share[=view]` does the same for the chat REPL (`createChatShare` in `commands/live.js`): a session of
kind `chat` with the conversation id. `/share [view]` and `/unshare` work in the REPL, and `/new` moves sharing to the
new conversation. A message from the app waits until the REPL is at its prompt and is sent as if typed; Hands-on
approvals stay in the approvals inbox, so the terminal's question goes away once the app answers it.

`teknik live` lists shared sessions (`--all`: also ones that ended in the last 10 minutes); `watch <id>` mirrors one
here (resumes with `?after=<seq>` after a dropped stream; `--json` prints one line per event); `send <id> <text>`,
`interrupt <id>` and `stop <id>` steer it. Ids may be a unique start of 4 or more characters. All of it needs a Core
profile (own AI exits 4). Tests: `test/teknik-cli-live.test.js`.

## A linked computer's folders: `teknik computers files|cat|edit|run|session`

`teknik computers files <pc> [root:path]` lists the folders a linked computer shares (`workspace`, then `f1`, `f2`,
...), or one folder; `--git` shows its git status. `cat` prints a file; `edit` opens a temp copy in `$EDITOR` and saves
it with the hash it was read at, so a change made meanwhile is refused instead of overwritten. `run <pc> [--root r]
[--cwd path] [--timeout s] -- <cmd>` runs a command there after asking (`--yes`). The computer chooses what it shares
(`teknik core settings folders add <path> [--read-only]`, on that computer); Core cannot add a folder
(docs/contracts.md section 34). Owner only.

`teknik computers session <pc> <root:path> [--prompt text]` asks Core to start a coding session there
(section 36); `--list` and `--stop <id>`. Core mints a key for it (scopes `chat`, `conversations`, `tools`, 24 h) and
the computer runs `teknik code --headless --share=full <folder>` with that key in the child's environment only. The
result names the live session, so `teknik live watch <id>` or the app follows it. Sessions are off until that
computer runs `teknik core settings set sessions on`.

`teknik code --headless [dir]` is that child: `opencode serve --stdio --hostname 127.0.0.1 --port 0` with a random
`OPENCODE_PASSWORD`, the `teknik` provider and plugin through `OPENCODE_CONFIG_CONTENT` (the key as
`{env:TEKNIK_API_KEY}`), and the plugin sharing in full. It prints `{"live_id"}` on its first stdout line, sends
`TEKNIK_SESSION_PROMPT` as the first message, and stops OpenCode when the live session ends or the key stops working.
The computer passes the owner's custom instructions in `TEKNIK_PLUGIN_OPTIONS` (`{instructions}`), because the
session key cannot read the settings. `--headless --probe` prints `{teknik, opencode}`. Tests:
`test/teknik-cli-sessions.test.js` (fake `opencode serve`), `test/engine-sessions.test.js`.

## `teknik update` feed

A JSON manifest at a user-chosen address (`--url`, `TEKNIK_UPDATE_URL`, `prefs.updates.url`, or `source.json` written
by the installer):

```json
{ "version": "0.8.0", "changelog": "...", "files": [ { "name": "cli-router.js", "dest": "router.js", "sha256": "...", "size": 1234 } ] }
```

A combined feed may put this under `"cli"`. Each file comes from its `url`, else from `files/<name>` next to the
manifest (a Core serving `/install/cli-manifest.json` would serve files at `/install/files/<name>`). Every file must
match its sha256 and stay inside the command's folder. Files are staged, checked, then swapped in; on error the old
files are put back (the previous copies stay in `.update-backup/`).
