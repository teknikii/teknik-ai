# Permission modes (2026-12-21)

Owner, 2026-12-21: the AI asks too often. There is now one permission picker, in the message box of Chat, the Code
view's AI dock and the terminal. Shift+Tab cycles the modes there, and the mode is kept per project and per chat.

| Mode | What it does |
|---|---|
| **Ask** | Asks before it edits files or runs commands (what Teknik did before) |
| **Accept edits** | Edits project files without asking, asks before commands |
| **Auto** (default) | Does safe steps on its own, asks before risky ones |
| **Plan** | Reads and plans, changes nothing until you approve |
| **Bypass** | Never asks, except for passwords, cards and payments |

Owner decisions: in Bypass only money and passwords still ask; Auto is the default for new chats and projects; the
mode is stored per project and per chat; the five modes above. "Always allow here" (`settings.auto_approve`) still
works on top of every mode.

## 1. One decision function

`packages/permissions/index.js` is an ES module with no dependencies. It is used by:

- Core, through `core/permissions.js`
- the app, through `app/js/permissions.js`, a byte-identical copy that `bin/sync-providers.sh` makes and
  `test/permissions.test.js` checks
- the Code view, through a relative import that esbuild bundles
- the terminal, through `packages/cli/permissions.js`, shipped as `vendor/permissions` in the CLI manifest,
  `install/teknik.sh`, `install/teknik.ps1` and `packages/cli/ssh/tar.js`

```js
decide(mode, call, ctx)  -> 'allow' | 'ask' | 'deny'
explain(mode, call, ctx) -> { decision, category, action, reason, verdict?, sensitive? }
```

`call` is `{tool, args}`. It may also be an OpenCode request: `{tool: 'opencode:<action>', resources}` or `ctx.source:
'opencode'`.

`ctx` takes these fields:

- `root`: the project folder
- `alwaysAllowed`: from "Always allow here"
- `needsApproval` and `readOnly`: hints that MCP, plugin, connector and Crew tools give about themselves
- `sensitive`: `'password' | 'card' | 'payment'` when the browser side knows the field
- `submits`: true when the browser side knows the control submits a form

### Categories and the matrix

| Category | Ask | Accept edits | Auto | Plan | Bypass |
|---|---|---|---|---|---|
| read (files, search, web search, page text) | allow | allow | allow | allow | allow |
| read of a secret (`.env`, keys, `.ssh`, `.aws`, ...) | ask | ask | ask | ask | allow |
| app (memory, images, todo) | allow | allow | allow | allow | allow |
| edit in the project | ask | allow | allow | **deny** | allow |
| edit outside the project, or of a secret | ask | ask | ask | **deny** | allow |
| outside (OpenCode `external_directory`) | ask | ask | ask | ask | allow |
| shell, lower-risk | ask | ask | allow | allow if it only reads, else **deny** | allow |
| shell, risky or unclear | ask | ask | ask (or the model check, below) | **deny** | allow |
| network send | ask | ask | ask | **deny** | allow |
| browser read | allow | allow | allow | allow | allow |
| browser navigate | ask | ask | allow | allow | allow |
| browser act (click, type) | ask | ask | allow | **deny** | allow |
| browser submit | ask | ask | ask | **deny** | allow |
| browser-sensitive (password, card, payment) | ask | ask | ask | **deny** | **ask** |
| computer look | allow | allow | allow | allow | allow |
| computer act (mouse, keyboard) | ask | ask | ask | **deny** | allow |
| other tools (MCP, plugins, Crew) | own needsApproval | own needsApproval | own needsApproval | allow if readOnly, else deny | allow |
| unknown tool | ask | ask | ask | deny | allow |

"Always allow here" turns an ask into allow. It never overrides a Plan refusal or a sensitive browser step.

### The shell classifier (Auto)

The classifier is rule-based. It never sees the conversation, so the model's own text cannot approve its own step.

It parses quoting, pipes, `&&`, `;`, redirects, `$( )`, subshells and here-documents. A command it cannot parse
cleanly is unclear, which means ask. It looks through `time`, `nice`, `timeout`, `env` and `xargs` to the real
command.

These count as lower-risk:

- reading and searching: `ls`, `cat`, `grep`, `rg`, `find`, and `git status`, `diff` and `log`
- builds, tests and formatters: npm, pnpm, yarn, cargo, go, make, pytest, tsc, eslint, prettier, black and ruff
- `git add` and `git commit`
- writers such as `mkdir`, `touch`, `cp`, `mv` and `sed -i` when every path is inside the project

These are risky:

- `sudo` and `su`
- system package managers, and npm or pip installs to the whole computer (`-g`, `--global`)
- `rm -r` and `rm -f`
- `git push`, `reset --hard` and `clean`
- curl or wget that send data
- ssh, scp, sftp, netcat, cloud command-line tools and mail
- `printenv`
- writes outside the project
- `find -exec` or `-delete` outside the project
- anything that touches a secret path
- a pipe into a shell

An interpreter running a file (`node x.js`, `python x.py`) is unclear.

**The optional model check** is off by default. It is the setting "Check unclear commands with the Quick model".
In Auto, an unclear command goes to the Quick model with only the command and the project folder. The answer must be
exactly `SAFE` to allow it; anything else, an error or a 15 s timeout means ask. Code: `core/permissions.js`
`modelCheck`, `modelCheckMessages` and `modelCheckSafe`.

### Passwords, cards and payments

`sensitiveStep({field, text, button, url, action})` flags three kinds of browser step:

- **password**: a `type=password` field, an `autocomplete` of current-password, new-password or one-time-code, or
  field words such as password, PIN, OTP or 2FA
- **card**: a `cc-*` autocomplete, field words such as card number, CVC or expiry, or typed text that passes the
  Luhn check as a 13 to 19 digit card number
- **payment**: pressing pay, buy, purchase, place order, checkout, subscribe, donate or transfer, or confirming on a
  `/checkout` or `/payment` page

## 2. Where the mode lives

- **A chat in a project** uses `projects.permission_mode`. Migration 021 adds that column.
- **A chat outside a project** uses `conversations.meta.permission_mode`.
- **Otherwise** it uses `settings.permissions.default_mode`, which is `auto`.

`settings.permissions` is `{default_mode: 'auto', model_check: false, bypass_ok: false}`. `bypass_ok` is set once
the owner has accepted the Bypass warning. Until then Shift+Tab skips Bypass and picking it shows the warning.

Migration 021 pins every project and chat that existed before it to `ask`, so nothing that existed changes
behaviour. New ones get Auto.

API:

- `GET /api/conversations/:id` (and create and update) returns `permission: {mode, source: 'project'|'chat'|'default',
  project_id}`.
- `PUT /api/conversations/:id/permission {mode}` sets the mode where it lives. That is the project for a chat in one.
  It writes the audit event `permission.mode`.
- `POST /api/conversations/:id/plan {mode?='auto'}` approves a plan. It returns 409 if the chat is not in Plan and
  400 if `mode` is `plan`. It writes the audit event `permission.plan_approved`.
- `PATCH /api/projects/:id {permission_mode}`, and the same field on create. It is null or a mode, otherwise 400.
- `PATCH /api/settings {permissions: {default_mode?, model_check?, bypass_ok?}}`.
- Each SSE `tool_call` event carries `permission: {mode, decision, category, reason}`.

## 3. Surfaces

- **Core** (`core/agent.js` `runTurn`) does the following:
  - Gets the mode from `permissions.modeFor(conv, settings)` and runs every tool call through `P.explain`.
  - In Plan, `PLAN_PROMPT` is added to the system message. A refused step returns `PLAN_DENIED`, so the model keeps
    exploring and presents a plan instead of retrying.
  - Crew's `approvalPolicy` is only consulted when the mode has not refused the step.
  - Unattended runs (schedules, non-stream API calls, crew without a stream) never wait. A step that would ask is
    refused at once, as before. In Auto, the safe steps now run.
- **App**: the chip and menu sit in the composer, with a name and a short line for each mode. Shift+Tab cycles the
  modes from the message box. The Bypass warning dialog appears before the first Bypass. While Bypass is on, the
  chip shows a "Bypass on" badge. In Plan, the Plan bar appears under the answer, with "Build in" (Auto, Accept edits
  or Ask) and an "Approve plan" button. The mode for new chats and projects is in Settings > Permissions, together
  with the Quick model check. In own-AI (local) mode the picker is hidden: the local core has no approval tools yet.
  Files: `app/js/permission-picker.js` (shared with the Code view), `app/app.js`, `app/js/settings.js` and
  `app/components.css`.
- **Code view AI dock** (`desktop/code/src/agent/`):
  - The panel uses the same picker, stored per folder in localStorage (`teknik.code.agent.perm:<folder>`).
  - OpenCode runs with `opencodeRules('auto')`: everything that changes things asks, and so do reads of secrets.
    The panel answers each `permission.asked` with `explain(mode, {tool: 'opencode:<action>', resources}, {source:
    'opencode', root})`: allow replies `once`, deny replies `reject`, ask shows the card. Auto-allowed steps leave a
    small "Allowed by Auto: reason" note.
  - Plan uses OpenCode's read-only `plan` agent. "Approve plan" switches the mode and sends "Go ahead with the
    plan.".
  - Remote agents keep the build agent and their own questions.
- **Terminal** (`packages/cli`):
  - `teknik chat --mode <m>` (or `--permission-mode`). Shift+Tab at the prompt cycles the mode; the key is taken
    before readline types it. A line holding only the key code (a terminal in line mode, or a script) does the same.
  - `/permissions [mode]` shows or switches the mode. `/approve [mode]` approves a plan and builds.
  - Each step the mode let through shows "allowed by Auto: reason" under the tool card.
  - `teknik ask --mode <m>`.
  - `teknik settings permissions mode <m>`, and `teknik settings permissions model-check on|off`. The terminal home
    (`teknik` alone) has the same under Settings.
  - `teknik code --mode <m>` adds `opencodeRules(m, {answer: false})` to `OPENCODE_CONFIG_CONTENT` for that run.
    Bypass allows everything. Auto allows OpenCode patterns for the known safe commands and asks for the rest. Plan
    denies edits and adds `--agent plan`. In OpenCode itself, Tab switches between its build and plan agents.

## 4. Hook points for the browser and computer tools (wp/browser-hands-on, wp/extension-v3)

Neither branch needs its own approval logic. Both go through `decide()`:

1. **Tools in `core/tools.js`** (B1 Hands-on browser, B3 computer use). Name them `browser_<verb>` and
   `computer_<verb>` as in docs/plans/browser-control.md B0 and B3, and add them to `DEFS` and the availability
   list. `core/agent.js` `runTurn` already runs every call through
   `P.explain(mode, {tool: call.name, args: call.arguments}, pctx)` (the `pctx` line is just above the `tool_call`
   emit). The verbs map as follows:
   - `snapshot`, `screenshot`, `tabs`, `scroll` and similar: read
   - `open`, `navigate`, `back`, `forward`, `reload`, `new_tab`, `switch_tab`: navigate
   - `click`, `type`, `select`, `hover` and similar: act
   - `submit`, `send`, `post`, or `type` with `submit: true`, or a control whose words send, post, delete or change
     settings: submit
   - `computer_screenshot`, `zoom`, `cursor_position` and similar: look. Every other `computer_*` verb: act.
   - When the engine knows a field is a password or card field, or that a control submits, it should send that in
     the call's arguments: `field: {type, autocomplete, name, label, placeholder}`, `button`, `url`. The classifier
     reads those itself. If the information arrives some other way, set `pctx.sensitive` (`'password' | 'card' |
     'payment'`) or `pctx.submits = true` before `P.explain`.
2. **The extension's browser endpoint** (B2, `core/browser-endpoint.js` or wherever it lands on wp/extension-v3).
   Before it sends a step to the extension:
   ```js
   const permissions = require('./permissions');
   const P = await permissions.load();
   const { mode } = await permissions.modeFor(conv, await settings.get(userId));
   const v = P.explain(mode, { tool: `browser_${verb}`, args }, { sensitive, submits, alwaysAllowed });
   // v.decision: 'allow' runs it, 'ask' shows the approval card (v.reason is the line to show), 'deny' refuses with
   // P.PLAN_DENIED in Plan.
   ```
   If the endpoint's tool calls already come through `runTurn`, as `extra` tools, they are covered by step 1. Give
   the extra tool `readOnly: true` for read verbs, so Plan allows them.
3. **The extension side panel**, if it ever runs tools itself without Core: import `packages/permissions` (it has no
   dependencies) and call `decide()` with the chat's mode from `GET /api/conversations/:id` `permission.mode`.

A sensitive step is always `ask`, Bypass included. The engine must never type a password or card number the owner
did not give in that approval.

## 5. Tests

- `test/permissions.test.js`: the matrix, the classifier, sensitive steps, mode names, the OpenCode rules, the model
  check and the sync of the app copy.
- `test/permission-modes-core.test.js`: settings, per-project and per-chat storage, the migration, each mode end to
  end through the agent with the mock model, Plan refusing writes, "Always allow here", unattended runs.
- `test/permission-modes-app.test.js` (Playwright): the picker, the menu, Shift+Tab, the Bypass warning and badge,
  the Plan bar, the Settings default, persistence after a reload.
- `test/permission-modes-code.test.js` (Playwright, fake OpenCode): the dock picker, Bypass answering OpenCode's
  question with no card, the Plan agent and approving the plan, the mode per folder.
- `test/permission-modes-cli.test.js`: `chat --mode`, Shift+Tab as a key on a terminal and as a line, `/permissions`,
  `/approve`, a project's mode, `ask --mode`, `settings permissions mode`, `code --mode` (rules and `--agent plan`).

## 6. Not verified

- `teknik code --mode plan` passes `--agent plan`. That flag was not run against a real OpenCode 2.6.4 here (no
  OpenCode on this machine; the tests use a fake). The rules in `OPENCODE_CONFIG_CONTENT` follow the format already
  used by `--review`.
- In `teknik code` (the terminal OpenCode), Auto is approximated by OpenCode glob patterns, not the full classifier.
  The Teknik OpenCode plugin does not answer `permission.asked` with `decide()` yet: it is installed from the plugin
  folder alone and would need `packages/permissions` vendored into it. The Code view AI dock does use the full
  classifier.
- Shift+Tab in `teknik chat` relies on Node's readline `_ttyWrite`, which is internal (tested on Node 18). If a
  future Node drops it, the key falls back to the line form and `/permissions` still works.
- The local core (own AI, no server) has no approval tools, so it has no modes yet. The app hides the picker there.
- The browser and computer tools themselves are on other branches. Their categories are tested here by name only.
