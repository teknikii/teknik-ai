#!/usr/bin/env bash
# Teknik Code CLI installer: the terminal coding agent (OpenCode) wired to Teknik Core.
#
#   curl -fsSL __TEKNIK_CORE_URL__/install/code.sh | bash
#   curl -fsSL __TEKNIK_CORE_URL__/install/code.sh | bash -s -- --key tk_xxx
#
# Installs OpenCode (official installer, pinned version, ~/.opencode/bin), adds a "teknik" provider and the
# Teknik plugin to ~/.config/opencode/opencode.json (keeps anything else you have there), stores your
# API key in ~/.config/teknik/code.env (mode 600) and adds the `teknik-code` command.
# The plugin puts terminal sessions in your Teknik history, shares Teknik memory and instructions, and adds
# Teknik tools (teknik_web_search, teknik_remember, ...). `teknik-code --continue <conversation id>` picks up
# a conversation from the Teknik app.
# Safe to run again (updates OpenCode, the provider and the plugin, keeps the key unless you pass a new one).
set -euo pipefail

CORE_URL="__TEKNIK_CORE_URL__"
KEY="${TEKNIK_API_KEY:-}"
# The OpenCode release the Teknik plugin was tested with. Override with TEKNIK_OPENCODE_VERSION=x.y.z.
OPENCODE_VERSION="${TEKNIK_OPENCODE_VERSION:-2.6.4}"
PLUGIN_SPEC="${TEKNIK_PLUGIN:-git+https://github.com/teknikii/teknik-ai.git#path:packages/opencode-plugin}"
while [ $# -gt 0 ]; do
  case "$1" in
    --key) KEY="$2"; shift 2;;
    *) echo "unknown option: $1"; exit 1;;
  esac
done

say()  { printf '\n\033[1;33m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[1;31m!!\033[0m %s\n' "$*"; }
ENV_FILE="$HOME/.config/teknik/code.env"
KEY_FILE="$HOME/.config/teknik/code.key"   # just the key; OpenCode reads it with {file:...}, so no env var is needed
OC_DIR="$HOME/.config/opencode"
OC_CFG="$OC_DIR/opencode.json"
BIN_DIR="$HOME/.local/bin"
mkdir -p "$HOME/.config/teknik" "$OC_DIR" "$BIN_DIR"

# ---------- 1. API key ----------
if [ -z "$KEY" ] && [ -f "$ENV_FILE" ]; then
  KEY="$(sed -n 's/^TEKNIK_API_KEY=//p' "$ENV_FILE" | head -1)"
fi
if [ -z "$KEY" ]; then
  if [ -r /dev/tty ]; then
    printf 'Teknik API key (tk_..., make one in the Teknik app under Settings > Keys): ' > /dev/tty
    read -r KEY < /dev/tty
  fi
fi
case "$KEY" in tk_*) ;; *) echo "A Teknik API key (tk_...) is needed: pass --key tk_... or set TEKNIK_API_KEY."; exit 1;; esac
say "Checking the key against $CORE_URL"
CODE="$(curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $KEY" "$CORE_URL/api/me" || true)"
case "$CODE" in
  200) echo "key works";;
  401) echo "The core rejected this key (401)."; exit 1;;
  *) warn "Could not check the key (HTTP $CODE); saving it anyway.";;
esac
( umask 077
  printf 'TEKNIK_API_KEY=%s\nTEKNIK_CORE=%s\n' "$KEY" "$CORE_URL" > "$ENV_FILE"
  printf '%s\n' "$KEY" > "$KEY_FILE" )

# ---------- 2. OpenCode ----------
say "Installing OpenCode $OPENCODE_VERSION"
curl -fsSL https://opencode.ai/install | bash -s -- --no-modify-path --version "$OPENCODE_VERSION"
OPENCODE="$HOME/.opencode/bin/opencode"
[ -x "$OPENCODE" ] || { echo "OpenCode did not install to $OPENCODE"; exit 1; }
"$OPENCODE" --version 2>/dev/null | head -1 || true

# ---------- 3. Teknik plugin (OpenCode's own plugin installer) ----------
say "Installing the Teknik plugin for OpenCode"
PLUGIN_OK=1
"$OPENCODE" plugin add "$PLUGIN_SPEC" || { PLUGIN_OK=0; warn "Could not install the Teknik plugin; Teknik Code CLI still works, without shared history and Teknik tools. Rerun this later."; }

# ---------- 4. provider + plugin config ----------
say "Adding the Teknik provider to $OC_CFG"
PROVIDER_JSON=$(cat <<EOF
{
  "name": "Teknik",
  "env": ["TEKNIK_API_KEY"],
  "package": "@opencode/ai/providers/openai-compatible",
  "settings": { "baseURL": "$CORE_URL/v1", "apiKey": "{file:~/.config/teknik/code.key}", "headerTimeout": 600000 },
  "models": {
    "coder": { "name": "Coder (coding model)",
      "capabilities": { "tools": true, "input": ["text"], "output": ["text"] },
      "limit": { "context": 65536, "output": 16384 } },
    "main": { "name": "Main (everyday model, sees images)",
      "capabilities": { "tools": true, "input": ["text", "image"], "output": ["text"] },
      "limit": { "context": 32768, "output": 8192 } },
    "quick": { "name": "Quick (fast replies)",
      "capabilities": { "tools": true, "input": ["text"], "output": ["text"] },
      "limit": { "context": 32768, "output": 8192 } }
  }
}
EOF
)
NODE_BIN="$(command -v node || true)"
[ -n "$NODE_BIN" ] || { [ -x "$HOME/.local/share/teknik/node/bin/node" ] && NODE_BIN="$HOME/.local/share/teknik/node/bin/node"; } || true
merge_with_node() {
  "$NODE_BIN" - "$OC_CFG" "$PROVIDER_JSON" "$PLUGIN_SPEC" "$CORE_URL" "$PLUGIN_OK" <<'JS'
const fs = require('fs');
const [file, providerJson, pluginSpec, coreUrl, pluginOk] = process.argv.slice(2);
let cfg = {};
if (fs.existsSync(file)) {
  const raw = fs.readFileSync(file, 'utf8');
  try { cfg = JSON.parse(raw); } catch {
    // Allow JSONC: strip comments and trailing commas, then try again.
    const loose = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:"\\])\/\/.*$/gm, '$1').replace(/,(\s*[}\]])/g, '$1');
    try { cfg = JSON.parse(loose); } catch {
      fs.copyFileSync(file, file + '.bak-teknik');
      console.log(`could not read ${file}; saved it as ${file}.bak-teknik and started fresh`);
      cfg = {};
    }
  }
}
cfg.$schema = cfg.$schema || 'https://opencode.ai/config.json';
cfg.providers = cfg.providers || {};
cfg.providers.teknik = JSON.parse(providerJson);
if (!cfg.model || String(cfg.model).startsWith('teknik/')) cfg.model = 'teknik/coder'; // old ids (teknik-code, ...) still work in Core
// One Teknik plugin entry with this core's address (replaces the bare entry `plugin add` writes).
const isTeknik = (p) => { const spec = typeof p === 'string' ? p : p && p.package; return spec === pluginSpec || /opencode-plugin/.test(String(spec)) && /teknik/.test(String(spec)); };
cfg.plugins = (Array.isArray(cfg.plugins) ? cfg.plugins : []).filter((p) => !isTeknik(p));
if (pluginOk === '1') cfg.plugins.push({ package: pluginSpec, options: { core: coreUrl, keyEnv: 'TEKNIK_API_KEY', mirror: true, tools: true, context: true } });
if (!cfg.plugins.length) delete cfg.plugins;
fs.writeFileSync(file, JSON.stringify(cfg, null, 2) + '\n');
console.log(`default model: ${cfg.model}`);
JS
}
if [ -n "$NODE_BIN" ]; then
  merge_with_node
else
  if [ -f "$OC_CFG" ]; then cp "$OC_CFG" "$OC_CFG.bak-teknik"; warn "Node.js not found: replaced $OC_CFG (old one saved as $OC_CFG.bak-teknik)."; fi
  PLUGINS_JSON=""
  [ "$PLUGIN_OK" = 1 ] && PLUGINS_JSON=$(printf ',\n  "plugins": [ { "package": "%s", "options": { "core": "%s", "keyEnv": "TEKNIK_API_KEY" } } ]' "$PLUGIN_SPEC" "$CORE_URL")
  printf '{\n  "$schema": "https://opencode.ai/config.json",\n  "model": "teknik/coder",\n  "providers": { "teknik": %s }%s\n}\n' "$PROVIDER_JSON" "$PLUGINS_JSON" > "$OC_CFG"
fi

# ---------- 5. teknik-code command ----------
say "Adding the teknik-code command"
cat > "$BIN_DIR/teknik-code" <<EOF
#!/usr/bin/env bash
# Teknik Code CLI: OpenCode using Teknik Core ($CORE_URL). Key lives in $ENV_FILE.
#   teknik-code                              start in the current folder
#   teknik-code --continue <conversation id> pick up a conversation from the Teknik app (id from its address bar)
# Every other option is passed to OpenCode as is.
set -a; . "$ENV_FILE"; set +a
if [ "\${1:-}" = "--continue" ] && [[ "\${2:-}" =~ ^[0-9a-fA-F-]{36}\$ ]]; then
  CODE=\$(curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer \$TEKNIK_API_KEY" "\$TEKNIK_CORE/api/conversations/\$2" || true)
  if [ "\$CODE" != 200 ]; then echo "Teknik has no conversation \$2 for this key (HTTP \$CODE)."; exit 1; fi
  export TEKNIK_CONTINUE="\$2"; shift 2
  # A private server so this run's plugin sees TEKNIK_CONTINUE (the shared background server would not).
  exec "$OPENCODE" --standalone "\$@"
fi
exec "$OPENCODE" "\$@"
EOF
chmod 755 "$BIN_DIR/teknik-code"

say "Done"
case ":$PATH:" in *":$BIN_DIR:"*) ;; *) warn "$BIN_DIR is not on your PATH. Add this to ~/.bashrc:  export PATH=\"\$HOME/.local/bin:\$PATH\"";; esac
cat <<EOF
Start it in any project folder:   teknik-code
Continue an app conversation:     teknik-code --continue <conversation id>
Models: teknik/coder (default), teknik/main, teknik/quick  (switch with /models)
The models run on a computer running Teknik Core (or a provider set up in your Core), so that must be online.
EOF
