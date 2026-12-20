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
