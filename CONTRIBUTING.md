# Contributing to Teknik

Thanks for helping. Teknik is one open-source AI ecosystem that anyone can use with their own AI: a
self-hostable Core, a web/desktop/phone app, a browser extension, Teknik Code (editor) and Teknik Code CLI (terminal),
plugins and MCP. Everything lives in this one repository and is MIT licensed.

Read [docs/PLAN.md](docs/PLAN.md) first (vision, decisions, current state, roadmap), then
[docs/contracts.md](docs/contracts.md) (the API every app speaks).

## The principles (please keep them)

1. **One repo, one contract.** New pieces live here and speak `docs/contracts.md`. If you add or change
   an endpoint, update the contract in the same pull request.
2. **Share code, never duplicate it.** One provider layer (`packages/providers`), one tool runtime,
   one UI. If you find yourself copying logic between the app, the extension and the core, move it
   into a shared package instead.
3. **Bring your own AI is the default.** Nothing may require a particular provider or a hosted service.
4. **Self-hosting stays one command.** If a change makes `install/self-host.sh` harder, it is not done.
5. **Extend, don't fork.** Prefer a plugin, an MCP server or a provider over a new app.
6. **Safe by default.** Anything that acts on a computer or sends something outward needs the owner's
   approval unless they turn it off, and runs sandboxed where possible.

## Repository layout

| Path | What |
|---|---|
| `core/` | Teknik Core: auth, model routing, conversations, tool loop with approvals, files, memory, schedules, providers, MCP, plugins, projects |
| `app/` | Teknik, the app: web/PWA (Core mode and browser-only "own AI" mode) |
| `extension/` | Teknik for Chrome and Firefox (one source, `bin/build-extension.sh` builds both zips) |
| `packages/providers/` | The one OpenAI-compatible + Anthropic client, shared by app, extension and core |
| `packages/opencode-plugin/` | Teknik Code terminal: plugin for OpenCode |
| `editor/` | Teknik Code desktop editor (Tauri 2 + CodeMirror 6) |
| `desktop/` | Native Teknik app for Windows, macOS, Linux and Android (Tauri 2) |
| `node/` | Teknik Core (headless) (`teknik-engine.js`; `teknik-node.js` is the old name): connects a computer with models to a Core |
| `computer/` | Installers for a headless Teknik Core (headless) and for Teknik Code CLI |
| `site/` | teknik.sh: public site, docs, downloads, code browser |
| `plugins/examples/` | Example plugins |
| `migrations/` | Postgres schema, applied in order on start |
| `docs/` | Plan, contracts, design docs |
| `test/` | All tests |

## Running it

```bash
npm install
# .env needs at least DATABASE_URL (all settings: core/config.js)
echo 'DATABASE_URL=postgres://teknik:teknik@127.0.0.1:5432/teknik' > .env
node bin/teknik.js migrate   # also creates TEKNIK_SECRET_KEY in .env
node bin/teknik.js password set
node core/server.js    # http://127.0.0.1:3420
```

Or run the whole stack with Docker: `docker compose up -d` (see [docs/self-host.md](docs/self-host.md)).

## Tests

Every change needs tests, and every test file must pass before and after your change:

```bash
npm test               # runs each test/*.test.js file on its own (they share a test database)
node --test test/core-v02.test.js   # one file
```

Tests that touch Postgres use their own test databases (never the real one). Browser tests use
Playwright or Puppeteer with Chromium and skip themselves when no browser is available.

A good habit we follow: after writing a test, break the code it guards on purpose once and check that
the test fails, then restore it. A test that cannot fail proves nothing.

## Style

- **Copy:** plain, short sentences. No emojis and no em dashes in UI text or docs.
- **Look:** dark `#0b0e0f`, teal accent `#4fc3ad`, light mode via `prefers-color-scheme`. Layouts must
  work at phone width (375 px) without sideways scrolling.
- **Logo:** only the Teknik logomark in `brand/teknik-logo.svg`, shown as one color with a CSS mask
  (`.logo-mark`, recolor with `--logo`). Never draw a new mark or put it on a white background.
- **Code:** plain JavaScript (CommonJS in `core/`, ES modules in the browser), no build step unless a
  component already has one. Keep dependencies few, permissively licensed (MIT/Apache/BSD), and pinned.
- **Secrets:** never commit them. `.env`, `secrets/` and `data/` are ignored; check `git status` before
  you commit.

## Pull requests

1. Open an issue first for anything bigger than a small fix, so we can agree on the shape.
2. Keep pull requests focused. Fill in the template: what changed, why, how you tested it.
3. Update `docs/contracts.md` and `docs/PLAN.md` when your change affects them.
4. Signing off your commits (`git commit -s`, Developer Certificate of Origin) is welcome but optional.

## Reference projects

We learn from other open-source projects (list in `docs/PLAN.md`, section 9). Code may only be copied
from MIT or Apache-2.0 sources, with their notices kept. GPL/AGPL projects (for example Zed) are
reference only: study the design, never copy or translate their code.

## License

By contributing you agree that your contributions are licensed under the [MIT License](LICENSE).
