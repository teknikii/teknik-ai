# Teknik plugin for OpenCode

Connects [OpenCode](https://opencode.ai) to your Teknik Core. MIT licensed, no dependencies.

- Terminal sessions show up in your Teknik history (source "cli"), with tool calls and results, as they happen.
- Your Teknik instructions and memories are added to every request.
- Teknik tools: `teknik_web_search`, `teknik_fetch_url`, `teknik_remember`, `teknik_recall`, `teknik_generate_image`.
- `teknik-code --continue <conversation id>` continues a Teknik app conversation in the terminal.

The Teknik Code installer sets all of this up: `curl -fsSL https://YOUR-CORE/install/code.sh | bash`.

Manual setup:

```bash
opencode plugin add 'git+https://github.com/teknikii/teknik-ai.git#path:packages/opencode-plugin'
```

then in `~/.config/opencode/opencode.json` give the entry its options:

```json
{ "plugins": [ { "package": "git+https://github.com/teknikii/teknik-ai.git#path:packages/opencode-plugin",
  "options": { "core": "https://YOUR-CORE", "keyEnv": "TEKNIK_API_KEY", "mirror": true, "tools": true, "context": true } } ] }
```

The API key comes from `$TEKNIK_API_KEY` or `~/.config/teknik/code.env`. Set `mirror: false` to keep terminal sessions
out of Teknik, `tools: false` to skip the Teknik tools, `context: false` to skip instructions and memories.
Tested with OpenCode 2.6.4. Design and details: `docs/code-cli.md`.
