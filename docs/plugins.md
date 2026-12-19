# Teknik plugins

A plugin adds tools, quick prompts and settings to Teknik without forking it. It is one JSON file,
`teknik-plugin.json`. Install it in the app (Settings, Tools, Plugins) from a URL or from a folder on the
Core server. Examples: `plugins/examples/`.

## Manifest

```json
{
  "schema": 1,
  "id": "unit-converter",
  "name": "Unit Converter",
  "version": "1.0.0",
  "description": "What it does, shown in Settings.",
  "base_url": "https://my-plugin.example.com/",
  "settings": { "fields": [
    { "key": "api_key", "label": "API key", "type": "string", "secret": true, "required": true, "help": "From your account page." },
    { "key": "decimals", "label": "Decimal places", "type": "number", "default": 4 }
  ] },
  "prompts": [
    { "name": "convert", "title": "Convert units", "description": "Shown in the / menu", "prompt": "Convert this exactly: " }
  ],
  "tools": [ ... ],
  "mcp": { ... }
}
```

| Field | Rules |
|---|---|
| `id` | lowercase letters, digits, `-` or `_`, max 40. Installing the same id again upgrades the plugin and keeps its settings. |
| `name`, `version`, `description` | shown in Settings |
| `base_url` | where relative tool endpoints resolve. Optional when installed from a URL (defaults to the manifest's folder). |
| `settings.fields` | `key`, `label`, `type` (`string`, `number`, `boolean`), `secret`, `required`, `default`, `help`. Stored encrypted. Secret values are never shown again. |
| `prompts` | quick prompts: the owner types `/` in the message box and picks one; its `prompt` text replaces the box. |
| `tools` | see below |
| `mcp` | optional: an MCP server that provides the tools instead (see below) |

A plugin needs at least one tool, prompt or MCP server.

## Tools

Every tool has `name` (same rules as `id`), `description`, `parameters` (JSON Schema for the arguments) and
`read_only` (true = it only reads, so it runs without asking; otherwise the owner approves each call unless they
turn on "No asking" for it). The model sees it as `plugin__<id>__<name>`. Then one of:

### `endpoint`: your own HTTP server

```json
{ "name": "convert", "description": "...", "read_only": true,
  "parameters": { "type": "object", "properties": { "value": { "type": "number" } } },
  "endpoint": "convert" }
```

Teknik Core sends `POST <base_url>/convert` with header `x-teknik-plugin: <id>` and body:

```json
{ "tool": "convert", "arguments": { "value": 100 }, "settings": { "decimals": 4, "api_key": "..." } }
```

Answer with JSON `{ "result": "text or any JSON" }`, or `{ "error": "message" }` (shown to the model as a
failed tool call), or plain text. 30 second timeout, 100 KB maximum. Settings, including secret ones, are sent
to your endpoint, so only install plugins whose server you trust.

### `request`: no server needed

```json
{ "name": "forecast", "description": "...", "read_only": true,
  "parameters": { "type": "object", "properties": { "latitude": { "type": "number" }, "longitude": { "type": "number" } } },
  "request": {
    "method": "GET",
    "url": "https://api.open-meteo.com/v1/forecast?latitude={{args.latitude}}&longitude={{args.longitude}}&current=temperature_2m",
    "headers": { "authorization": "Bearer {{settings.api_key}}" },
    "body": null
  } }
```

`{{args.<name>}}` and `{{settings.<key>}}` are filled in. In the URL they are URL-encoded; in headers and in a
JSON `body` they are inserted as text. A relative `url` resolves against `base_url`. The response (JSON
pretty-printed, or text) is the tool result.

## `mcp`: tools from an MCP server

```json
"mcp": { "transport": "http", "url": "https://mcp.example.com/mcp", "headers": { "Authorization": "Bearer {{settings.token}}" } }
```

or, to run a command on the owner's computer through its Teknik Core (headless):

```json
"mcp": { "transport": "stdio", "command": "npx", "args": ["-y", "some-mcp-server"], "env": { "TOKEN": "{{settings.token}}" } }
```

Installing the plugin adds the MCP server (listed in Settings, Tools, marked "Added by a plugin"); changing the
plugin's settings updates it; removing the plugin removes it.

## Security notes

- Plugins and MCP servers can only be installed by the signed-in owner.
- Tools that change things ask before every call unless the owner turns that off per tool.
- `{path}` installs only ever read a file named `teknik-plugin.json`.
- Plugin endpoints and MCP servers are called from the Core server, so they can reach addresses that server can.
  Self-hosters can point them at services on their own machine on purpose.
