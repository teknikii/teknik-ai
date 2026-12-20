# Teknik plugin for OpenCode

Connects [OpenCode](https://opencode.ai) to your Teknik Core, or to your own AI with no Core at all. MIT licensed,
no dependencies.

- Terminal sessions show up in your Teknik history (source "cli"), with tool calls and results, as they happen.
  Subagent runs appear inside their parent conversation as collapsible `subagent` tool cards, not as separate chats.
  The folder you work in is sent with the conversation (`meta.folder`).
- If your Core can't be reached, the plugin keeps those writes in OpenCode's plugin storage and sends them the next
  time OpenCode starts with the plugin. Nothing is lost when you close the terminal while offline.
- Your Teknik instructions and memories are added to every request.
- Teknik tools: `teknik_web_search`, `teknik_fetch_url`, `teknik_remember`, `teknik_recall`, `teknik_generate_image`,
  plus `teknik_crew_ask` (ask your Crew), `teknik_project_files` (read your projects and their files) and
  `teknik_schedule` (list, create, run, pause, resume or delete schedules).
- Slash commands: `/teknik` (status and help), `/memory [words]`, `/remember <text>`, `/chats [words]`,
  `/crew [message]`, `/image <description>`, `/approvals [<number> allow|always|refuse]`. Their answers show up as a
  notice in the session and don't start the model.
- Web search: when your Core has web search, "Teknik" shows up as an OpenCode web search provider. OpenCode asks you
  which provider to use the first time it searches; the plugin never picks for you unless you set `websearch: "default"`.
- `teknik code --continue <conversation id>` (or `teknik-code --continue`) continues a Teknik app conversation in the
  terminal.

## Approvals for the outward tools

`teknik_crew_ask`, `teknik_project_files` and `teknik_schedule` go through OpenCode's own permission check
(`permission.assert`) before they reach your Core. The action is the tool name, so your OpenCode `permissions` rules
decide:

```json
{ "permissions": [
  { "action": "teknik_crew_ask", "resource": "*", "effect": "ask" },
  { "action": "teknik_schedule", "resource": "delete:*", "effect": "deny" } ] }
```

Resources are the crew member's name (or `crew`), `project/file` for project files, and `action:schedule` for
schedules (`list:*`, `create:Morning`, `delete:Morning`). A `deny` rule on the whole action hides the tool.

## Setup

`teknik code --setup` (or the older Teknik Code installer, `curl -fsSL https://YOUR-CORE/install/code.sh | bash`,
which now runs it) sets all of this up, and every `teknik code` run keeps it in step with your current profile.

Manual setup:

```bash
opencode plugin add 'git+https://github.com/teknikii/teknik-ai.git#path:packages/opencode-plugin'
```

then in `~/.config/opencode/opencode.json` give the entry its options:

```json
{ "plugins": [ { "package": "git+https://github.com/teknikii/teknik-ai.git#path:packages/opencode-plugin",
  "options": { "core": "https://YOUR-CORE", "keyEnv": "TEKNIK_API_KEY", "mirror": true, "tools": true, "context": true,
    "commands": true, "websearch": "auto" } } ] }
```

The plugin reads the API key from `$TEKNIK_API_KEY` or `~/.config/teknik/code.env`. For the model provider, the
installer puts the key in `~/.config/teknik/code.key` and sets `"apiKey": "{file:~/.config/teknik/code.key}"`, so
OpenCode works without the env var too.

| Option | Default | What it does |
|---|---|---|
| `core` | `TEKNIK_CORE` or `code.env` | Your Core's address |
| `keyEnv` | `TEKNIK_API_KEY` | Environment variable (or `code.env` line) with the key |
| `mirror` | `true` | `false` keeps terminal sessions out of Teknik |
| `tools` | `true` | `false` skips the Teknik tools |
| `context` | `true` | `false` skips instructions and memories |
| `commands` | `true` | `false` skips the slash commands |
| `websearch` | `"auto"` | `"auto"` offers Teknik search when the Core has it, `true` always, `false` never, `"default"` also selects it |
| `mode` | `"core"` | `"local"` for your own AI without a Core (below) |
| `store` | | Local mode: path to the store adapter module |

## Own AI, no Core (`mode: "local"`)

With `"mode": "local"` the plugin needs no Core and no key. History, memories and instructions come from a store
adapter on your computer (the `teknik` command's local store). Only `teknik_remember` and `teknik_recall` are offered;
`/crew`, `/image` and `/approvals` say they need a Teknik Core.

`store` is a module whose `createStore(options)` (or default export) returns an object with
`linkConversation(externalId, {title?, conversation_id?, meta?})`, `getConversation(externalId, {messages})`,
`importMessages(conversationId, messages)`, `getSettings()`, `listMemories()`, `runTool(name, args)` and optionally
`listConversations({limit, q})`. The details are in `lib.js` next to `loadStore`.

Tested with OpenCode 2.6.4; a nightly CI job runs a real headless OpenCode (2.6.4 and the latest release) and checks
the mirror, the commands, web search and the offline queue. Design and details: `docs/code-cli.md`.
