# Teknik Code, terminal (Phase 5)

**Now `teknik code` (2026-12-20, one-app plan).** The coding agent is a command of the one `teknik` terminal command
(`packages/cli`): `teknik code [dir] [--continue <id>] [--desktop] [--review]`. Install the command with
`install/teknik.sh` (Linux, macOS) or `install/teknik.ps1` (Windows), or from your Core at
`<core>/install/teknik.sh`; `<core>/install/code.sh` still works and installs the same. `teknik-code` stays as an
alias, `--continue <id>` behaves as before, and plain `opencode` keeps working with the `teknik` provider. Without a
Core, `teknik code` uses your own provider. `--desktop <dir>` opens the folder in the Code view of the Teknik desktop
app ([desktop.md](desktop.md)). Config files: contracts section 30. The design and as-built notes below still
describe the plugin; where they say `code.sh` or `teknik-code`, `teknik code` now does the same.

**Permission modes (2026-12-21).** `teknik code --mode ask|edits|auto|plan|bypass` runs OpenCode with that mode's
rules. Plan starts OpenCode's plan agent; Tab in OpenCode switches back to build. In `teknik chat`, Shift+Tab and
`/permissions` switch the mode. See [plans/permission-modes.md](plans/permission-modes.md).

## Remote work (2026-12-20)

Coding on other computers with your own AI ([plans/remote.md](plans/remote.md), contracts sections 31 to 36). Every
address is one you typed or your own Core; nothing goes through a Teknik server. Security notes:
[security.md](security.md) section 5c.

| Command | What it does |
|---|---|
| `teknik code --ssh <target>[:/path] [--install] [-- opencode options]` | Runs OpenCode on another computer over your own `ssh`. The AI key stays here: the remote gets a one-off token for a reverse tunnel to a proxy on this computer that forwards only an allowlist (section 32). `<target>` is `[user@]host[:port]`, an ssh config alias, `ssh://user@host:port/path` or `[IPv6]`. Works with a Core profile and with an own-AI profile (remote sessions then land in this computer's own history). The remote must be Linux or macOS; this computer may be Windows. |
| `teknik remote install <target> [--yes] [--node-from-nodejs-org]` | Copies this `teknik` to the other computer over ssh (`~/.local/share/teknik/cli`, `~/.local/bin/teknik`). Asks first. Node 20+ is needed there; it is fetched from nodejs.org only after a second yes. `--ssh` offers the same step when `teknik` is missing. |
| `teknik remote --version [--json]`, `teknik remote --stdio` | Run on the remote by the two commands above and by the desktop app. `--stdio` is the helper behind remote folders in the Code view (JSON-RPC over ssh, section 33). |
| `teknik code --share[=view]` | Shares this session with your Core: the app (phone, web, desktop) can watch it and, unless `view`, send messages, interrupt and answer OpenCode's questions. `/share`, `/share view` and `/unshare` work inside OpenCode. Needs a Core profile. |
| `teknik chat --share[=view]` | The same for a `teknik chat` session. |
| `teknik live [list \| watch <id> \| send <id> <text> \| interrupt <id> \| stop <id>]` | Watch or steer a shared session from another terminal. |
| `teknik computers files <pc> [root:path]`, `cat`, `edit`, `run <pc> -- <cmd>` | Folders a linked computer shares (section 34): list, read, edit in `$EDITOR` (saved only if nobody changed the file meanwhile), git status (`--git`), run a command (asks first). The computer chooses its folders with `teknik core settings folders add <path> [--read-only]`. |
| `teknik computers session <pc> <root:path> [--prompt text]` | Starts a coding session on that computer (section 36); `--list` and `--stop <id>`. It runs `teknik code --headless` there with a 24 h key Core minted for it and shares itself, so `teknik live watch <id>` or the app follows it. Off until that computer runs `teknik core settings set sessions on`. |
| `teknik code --headless [dir]` | What a computer runs for such a session: `opencode serve --stdio` with no terminal, shared in full with the Core, prints `{"live_id"}`, sends the first message and stops when the live session ends. `--headless --probe` prints the `teknik` and OpenCode versions. Not meant to be typed by hand. |

Not tested for real yet: the ssh paths run against a fake `ssh` in the tests, never a real `sshd`; the Windows ssh
parts (ssh.exe without ControlMaster, the Node ustar writer) are unit tests only. The nightly OpenCode workflow runs
`--headless` against real OpenCode (the pinned 2.6.4 and the latest); the other tests use a fake `opencode serve`.

Design for making the terminal half of Teknik Code part of the one Teknik ecosystem: a session started in the
terminal shows up in Teknik (the app) with the same history, memory and tools, and can be continued there.

Status: **built 2026-12-18** (option (a)): `packages/opencode-plugin`, Core endpoints in `core/api/cli.js` (contracts
section 14), `computer/code.sh` pins OpenCode **2.6.4** and installs the plugin. Verified with the real OpenCode 2.6.4
binary against a local Core (see section 7). Researched against OpenCode **v2.6.4** (repo `anomalyco/opencode`, formerly
`sst/opencode`, MIT; local clone in `/srv/apps/teknik-ai-refs/opencode`). What ships today: `computer/code.sh`
installs the official OpenCode and adds a `teknik` provider pointing at a Teknik Core; `teknik-code` is a wrapper.

## 1. How OpenCode v2 works (the parts that matter to us)

| Area | How it works in v2.6.4 | Where |
|---|---|---|
| Process model | A background **server** (`opencode service ...`) owns sessions; the TUI, desktop app and SDK are clients over an HTTP API (`HttpApi`, optional password auth). The same server can be reached remotely (pairing / remote access). | `packages/server/src/{api,auth,pairing,remote-access}.ts`, `packages/client`, `packages/tui` |
| Layering | `schema` then `core` and `protocol` then `server`; `client` may only use `schema` and `protocol`; `sdk` composes client, core and server. Built on Effect 4. | `AGENTS.md` (repo root) |
| Storage | SQLite (bun:sqlite / node), drizzle schema, event-sourced: every session change is a durable event (`aggregate: sessionID`). | `packages/core/src/database/*`, `packages/schema/src/session-event.ts` |
| Config | `opencode.json(c)` per user/project. Relevant keys: `providers`, `model`, `plugins`, `mcp`, `permissions`, `policies`, `agents`, `instructions`, `skills`, `websearch`. | `packages/schema/src/config.ts` |
| Providers | `providers.<id> = { name, env[], package, settings{baseURL,...}, models{...} }`; the package `@opencode/ai/providers/openai-compatible` covers any OpenAI-compatible endpoint (what `code.sh` already writes). | `packages/core/src/plugin/provider/*`, `computer/code.sh` |
| Tools and permissions | Built-in tools (read, write, edit, shell, ...) gated by an ordered `permissions` ruleset; the session asks the user when a rule says so (`session.permission.*`). | `packages/schema/src/permission.ts`, `packages/core/src/shell/permissions.ts` |
| MCP | `mcp` config block; servers become tools; plugins can also transform the MCP set (`ctx.mcp.transform`). | `packages/core/src/config/plugin/mcp.ts` |
| Plugins | `plugins: ["pkg-or-path", { "package": "...", "options": {...} }]`, installed with `opencode plugin add '<npm or git+https://...#path:dir>'`. A plugin exports `Plugin.define({ id, setup(ctx) })`. `ctx` exposes domains: `event.subscribe`, `session.hook("context" | "retry" | "experimental.idle")`, `session.synthetic`, `tool.transform`, `provider.transform`, `model.transform`, `mcp.transform`, `storage`, `rpc`, and more. Effect must be a peer dependency (host instance shared). | `packages/plugin/README.md`, `packages/plugin/src/README.md`, `packages/plugin/src/promise/*.ts`, examples in `packages/plugins/*` |
| Events a plugin can read | Durable: `session.created`, `session.renamed`, `session.inbox.enqueued` (user prompt item), `session.text.ended` (full assistant text), `session.reasoning.ended`, `session.tool.input.started` (`id`, `name`), `session.tool.called` (`input`), `session.tool.success` / `session.tool.failed` (`content`), `session.usage.recorded`, `session.execution.{succeeded,failed,interrupted}`, `session.deleted`. Deltas are ephemeral. | `packages/schema/src/session-event.ts` |

Size and pace (why this matters for the decision): about **846k lines of TypeScript and 1.39M lines of Rust**
in the repo, and **30 GitHub releases between 2026-10-30 (v2.2.5) and 2026-12-18 (v2.6.4)**.

## 2. Options

### (a) Keep OpenCode upstream + a Teknik plugin (recommended)

OpenCode stays an unmodified dependency installed by its official installer. We add one small MIT package in our
repo, `packages/opencode-plugin/` (`@teknik/opencode-plugin`), that does four things:

1. **Mirror sessions into Core.** `ctx.event.subscribe()` and, per OpenCode session, create or find a Core
   conversation (`source: "cli"`, `external_id: "opencode:<sessionID>"`), then append messages as they complete:
   - `session.inbox.enqueued` -> user message (prompt text and image parts),
   - `session.text.ended` -> assistant text (with `session.reasoning.ended` as `reasoning`),
   - `session.tool.input.started` + `session.tool.called` -> assistant `tool_calls` (`id`, `name`, `input`),
   - `session.tool.success` / `failed` -> `tool` message with `ok`,
   - `session.usage.recorded` -> usage on the assistant message,
   - `session.renamed` -> conversation title; `session.deleted` -> nothing (Core keeps history unless the owner deletes it).
   Writes are batched and retried from a small local queue (`ctx.storage`) so an offline Core never blocks the terminal.
2. **Share memory and instructions.** `ctx.session.hook("context")` prepends the owner's Teknik instructions and
   memories (from `GET /api/settings`, `GET /api/memories`, cached for 60 s) to `event.system`.
3. **Share Teknik tools.** `ctx.tool.transform` adds `teknik_web_search`, `teknik_remember`, `teknik_recall`,
   `teknik_generate_image` that call Core (`POST /api/tools/:name/run`). OpenCode's own permission rules still apply.
4. **Continue from the app.** `teknik-code --continue <conversation_id>` (wrapper flag) starts an OpenCode session
   and injects the Core history with `ctx.session.synthetic` before the first prompt.

Config the installer writes (in addition to the existing `teknik` provider):

```jsonc
{
  "plugins": [
    { "package": "@teknik/opencode-plugin",
      "options": { "core": "https://YOUR-CORE", "keyEnv": "TEKNIK_API_KEY", "mirror": true, "tools": true } }
  ]
}
```

Install line in `computer/code.sh`:
`opencode plugin add 'git+https://github.com/teknikii/teknik-ai.git#path:packages/opencode-plugin'`
(same mechanism OpenCode uses for its own plugins in `packages/plugins/*`).

### (b) Vendor or fork OpenCode into `packages/code-cli`

Rejected for now. Keeping a fork of ~2.2M lines that ships several releases a week is not maintainable for this
team, it would split the ecosystem the moment we diverge (the exact fragmentation Teknik exists to avoid), and the
plugin API already reaches every integration point we need. Revisit only if a needed hook is missing and upstream
refuses it.

## 3. Core API additions (to add to `docs/contracts.md`)

| Change | Detail |
|---|---|
| Conversation `external_id` | New nullable unique column per user. `POST /api/conversations` accepts `external_id`; if one exists it returns it (200) instead of creating (201). `GET /api/conversations?external_id=` finds it. |
| Import messages without running the model | `POST /api/conversations/:id/import` with `{ messages: [{ external_id, role, content, reasoning?, tool_calls?, tool_call_id?, name?, ok?, model?, usage? }] }`. Idempotent per `external_id` (new nullable unique column on `messages`). Does not call the model. |
| Run a Core tool directly | `POST /api/tools/:name/run` `{ args }` -> `{ ok, result, file? }` for `web_search`, `fetch_url`, `remember`, `recall`, `generate_image` only (never PC tools; those belong to the terminal itself). Same SSRF guard and limits as the tool loop. |
| App badge | Conversations with `source: "cli"` show a "Terminal" badge. Continuing one in the app runs normal Core turns on the imported history (computer tools act in the Teknik workspace, not the CLI's repo; the app says so). |

## 4. Effort

| Piece | Size | Time |
|---|---|---|
| Core additions + tests | ~300 lines | 1 day |
| `packages/opencode-plugin` + tests against a pinned OpenCode in CI | ~700 lines TS | 2 to 3 days |
| `code.sh` update, `--continue`, docs on teknik.sh | small | 0.5 day |

## 5. Risks and mitigations

- **Upstream churn.** The v2 plugin API is new and some hooks are marked experimental. Use only `event.subscribe`,
  `session.hook("context")`, `tool.transform` and `session.synthetic`; pin a tested OpenCode version in `code.sh`;
  a nightly CI job runs the plugin tests against the pinned and the latest OpenCode and opens an issue on breakage.
- **Event schema versions.** Events carry `durable.version` (for example `session.tool.success` is v2); the plugin
  checks versions and skips unknown shapes rather than mirroring garbage.
- **Effect peer dependency.** Declare `effect` as a peer dependency and never bundle it (required by OpenCode).
- **Privacy.** Mirroring sends terminal prompts and tool output to the owner's own Core only; `mirror: false` turns
  it off; secrets in tool output are not filtered by OpenCode, so the plugin truncates tool results to 8 KB.
- **License.** OpenCode is MIT; we install it, we do not copy its code. If we ever redistribute OpenCode binaries
  (for example inside a desktop bundle), include its LICENSE notice.

## 6. Done when

Start a task with `teknik-code` in a repo, see it appear live in Teknik (the app) with its tool calls, ask the app a
follow-up, and run `teknik-code --continue <id>` to pick it back up in the terminal, with the same memories in both.

## 7. As built (2026-12-18)

What changed from the design after running the real OpenCode 2.6.4:

- **Plugin shape.** `Plugin.define` is an identity function, so the plugin is a plain ES module exporting
  `{ id: 'teknik', setup(ctx) }` with no dependencies at all (no `effect`, no `@opencode/plugin`). Tools use JSON Schema
  inputs, which OpenCode accepts.
- **Tools need `options: { codemode: false }`.** Without it OpenCode folds plugin tools into its `execute` code-mode tool
  and the model never sees `teknik_*` directly.
- **Event order.** A tool runs and `session.tool.success` fires *before* the assistant step's `session.step.ended`.
  The mirror buffers each assistant step (text, reasoning, tool calls, results) and writes it, then its tool results,
  when the step ends. Prompts are written on `session.inbox.enqueued`; `session.created` is not delivered to plugins.
  Real event shapes are recorded in `test/cli-plugin.test.js`.
- **Core API.** Instead of extending `POST /api/conversations`, linking uses `PUT|GET /api/conversations/external/:id`
  (find, create, or link with `conversation_id`), plus `/import` and `/api/tools/:name/run` as designed.
- **Context.** The `context` session hook appends one system part: Teknik instructions, memories (cached 60 s) and,
  for continued conversations, the messages that did not come from this terminal session (last 40, about 20 KB max).
- **`--continue`.** `teknik-code --continue <id>` checks the id with Core, sets `TEKNIK_CONTINUE` and runs OpenCode with
  `--standalone` (a private server), because a shared background server would not see the variable. The first session
  of that run links to the app conversation; later messages land in the same conversation in the app.
- **Key.** The plugin reads the key from the env (`keyEnv`, default `TEKNIK_API_KEY`) or `~/.config/teknik/code.env`.
  OpenCode's `teknik` provider reads it from `~/.config/teknik/code.key` (just the key, mode 600, written by `code.sh`)
  through `"apiKey": "{file:~/.config/teknik/code.key}"` in its settings, so plain `opencode`, a background server
  started outside the wrapper, and editors launching OpenCode all work without `TEKNIK_API_KEY` in the environment.
  Verified with OpenCode 2.6.4 installed by the real `code.sh`: no env var, request authenticated; removing the setting
  gives Core's 401. (`{file:}` is OpenCode's own config substitution; a missing file substitutes empty.)
- **Install.** `opencode plugin add 'git+https://github.com/teknikii/teknik-ai.git#path:packages/opencode-plugin'`
  (works against the public repo; local folders are only accepted as config entries), then `code.sh` rewrites the entry
  to `{ package, options: { core, keyEnv, mirror, tools, context } }`. If the plugin cannot be installed, Teknik Code
  still works without it. Override the source with `TEKNIK_PLUGIN=...` and the version with `TEKNIK_OPENCODE_VERSION`.
- **Sync.** Writes are queued and retried (1 s, 3 s, 9 s, then every 30 s) on network errors; 4xx errors other than 408
  and 429 are dropped with a warning. The queue is kept in OpenCode's plugin storage, so messages from a session that
  ends while Core is unreachable are sent the next time the plugin starts against the same Core (jobs older than 14 days
  are dropped).
- **Subagents.** OpenCode's `subagent` tool runs child sessions (with `parentID`) in the background. The plugin asks
  `ctx.session.get` for each new session (cached, walks up to the root for grandchildren) and does not give children
  their own conversation. Each finished child round (an assistant step with no tool calls) is imported into the ROOT
  conversation as one pair: an assistant message with a `subagent` tool call (`{agent, session, task}`) and its `tool`
  result (the child's answer first, then the full transcript, capped at 30 KB). The app already renders that as a
  collapsible tool card, and the pair keeps the history valid for models (no orphan tool results). External ids:
  `oc:<root>:sub:<child>:<round>:call|result`. Children get instructions and memories but no conversation history in
  their context. If `session.get` is unavailable or fails, a session is mirrored as before (its own conversation).
  Recorded real events: `test/cli-subagent.test.js`.
- **Nightly CI.** `.github/workflows/opencode-nightly.yml` (06:17 UTC + manual) installs the latest `@opencode/cli`,
  runs the plugin unit tests, starts Core (Postgres service) with `test/cli-mock-model.js` as the model, runs a real
  headless `opencode run` through the plugin with no `TEKNIK_API_KEY` in the env, and checks the session was mirrored.
  Scheduled failures open or comment on one issue labeled `opencode-compat`; a later pass closes it.
  (`app/dev/mock-providers.js` ends streams without `finish_reason`, which OpenCode 2.6.4 rejects, hence the own mock.)
- **Not done yet:** the app's "Terminal" badge (part of the one-app plan, docs/plans/one-app.md, WP-D3).

Verification (real OpenCode 2.6.4 + Teknik Core on a test database + a scratch OpenAI-compatible model):
the session appeared as a `cli` conversation with prompt, assistant, tool call, tool result and answer in order;
instructions and memories reached the model; `teknik_remember` saved a memory in Core and `teknik_recall` read it back;
`teknik-code --continue <id>` (installed by the real `code.sh`, plugin installed through `opencode plugin add`) gave the
model the app conversation's history and appended the new turns to it.
