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
| `admin.js` | shared by the account and admin commands: Core for the profile, `--yes` confirmations, raw byte requests, a one-command password session for Security and device approvals |
| `image-preview.js` | pictures in the terminal: kitty, iTerm2 or sixel when detected (`TEKNIK_IMAGE_PREVIEW` overrides), else the caller prints a file path |
| `providers.js` | loads `packages/providers` (or `vendor/providers/index.js` in an installed copy) |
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
`paint` and `render`, `prompt`, `signal`, `stdin`, `say()` (stdout, silent with `--json`), `out()` (stdout even with
`--json`, for live feeds that print one JSON line per event), `stdout` (for picture previews), `note()` (stderr), and
`exitCode`. Throw `CliError` / `usage()` / `notSetUp()` / `needsCore(feature)` from `errors.js` for the exit codes.
The unit test checks that every feature id a command lists exists in the registry and that every registry entry
naming the command is listed by it.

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
