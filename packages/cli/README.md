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
| `router.js` | loads every file in `commands/`, parses options, `--help`, `--json`, exit codes, `--features --json` |
| `config.js` | `cli.json`, `credentials.json` (600), import of the old `code.env` / `code.key`, compatibility files |
| `core.js` | Core client (Bearer key, Core error format, server-sent events reader) |
| `render.js` | colour rules, tables, key/value lists, messages and tool cards |
| `prompt.js` | numbered prompts on stderr; without a terminal a prompt is a usage error naming the option to pass |
| `providers.js` | loads `packages/providers` (or `vendor/providers/index.js` in an installed copy) |
| `passthrough.js` | finding and running another program with this terminal and its exit code (`teknik core`, `teknik server`) |
| `commands/*.js` | one file per area |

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
`paint` and `render`, `prompt`, `signal`, `say()` (stdout, silent with `--json`), `note()` (stderr), and
`exitCode`. Throw `CliError` / `usage()` / `notSetUp()` / `needsCore(feature)` from `errors.js` for the exit codes.
The unit test checks that every feature id a command lists exists in the registry and that every registry entry
naming the command is listed by it.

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
`{file:~/.config/teknik/code.key}`, or the own-AI provider with `provider.key`) and one Teknik plugin entry, keeping
every other setting and any plugin option the user set. The previous file goes to `opencode.json.bak-teknik`, and
nothing is written when nothing changed. An unreadable file is left alone on a run; `--setup` saves it as
`opencode.json.bak-teknik-unreadable` and starts fresh. Own AI runs the plugin with `mode: "local"` and `store` set
to the local store's adapter (`TEKNIK_LOCAL_STORE`, else `packages/local-store/opencode-store.js` or an `index.js`
exporting `createStore`); without one the plugin entry is left out. `TEKNIK_PLUGIN` (spec, or a local folder that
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
