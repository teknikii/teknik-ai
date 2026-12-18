# Example Teknik plugins

- `unit-converter/`: a tool served by the plugin's own HTTP endpoint (`node server.js`, port 3450).
  Install in Teknik: Settings, Tools, Plugins, add `/path/to/plugins/examples/unit-converter` (a folder on
  the Core server) or the URL of its `teknik-plugin.json`.
- `weather/`: no server at all. The tool is a templated HTTP request to Open-Meteo.

The manifest format is documented in `docs/plugins.md`.
