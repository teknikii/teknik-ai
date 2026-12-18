#!/usr/bin/env bash
# Teknik Code installer: the terminal coding agent (OpenCode) wired to Teknik Core.
#
#   curl -fsSL __TEKNIK_CORE_URL__/install/code.sh | bash
#   curl -fsSL __TEKNIK_CORE_URL__/install/code.sh | bash -s -- --key tk_xxx
#
# Installs OpenCode (official installer, ~/.opencode/bin), adds a "teknik" provider to
# ~/.config/opencode/opencode.json (keeps anything else you have there), stores your
# API key in ~/.config/teknik/code.env (mode 600) and adds the `teknik-code` command.
# Safe to run again (updates OpenCode and the provider, keeps the key unless you pass a new one).
set -euo pipefail

CORE_URL="__TEKNIK_CORE_URL__"
KEY="${TEKNIK_API_KEY:-}"
while [ $# -gt 0 ]; do
  case "$1" in
    --key) KEY="$2"; shift 2;;
    *) echo "unknown option: $1"; exit 1;;
  esac
done

say()  { printf '\n\033[1;33m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[1;31m!!\033[0m %s\n' "$*"; }
ENV_FILE="$HOME/.config/teknik/code.env"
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
  printf 'TEKNIK_API_KEY=%s\nTEKNIK_CORE=%s\n' "$KEY" "$CORE_URL" > "$ENV_FILE" )

# ---------- 2. OpenCode ----------
say "Installing OpenCode"
curl -fsSL https://opencode.ai/install | bash -s -- --no-modify-path
OPENCODE="$HOME/.opencode/bin/opencode"
[ -x "$OPENCODE" ] || { echo "OpenCode did not install to $OPENCODE"; exit 1; }
"$OPENCODE" --version 2>/dev/null | head -1 || true

# ---------- 3. provider config ----------
say "Adding the Teknik provider to $OC_CFG"
PROVIDER_JSON=$(cat <<EOF
{
  "name": "Teknik",
  "env": ["TEKNIK_API_KEY"],
  "package": "@opencode/ai/providers/openai-compatible",
  "settings": { "baseURL": "$CORE_URL/v1", "headerTimeout": 600000 },
  "models": {
    "teknik-code": { "name": "Teknik Code (Qwen3 Coder 30B, home PC)",
      "capabilities": { "tools": true, "input": ["text"], "output": ["text"] },
      "limit": { "context": 65536, "output": 16384 } },
    "teknik": { "name": "Teknik (Qwen3 VL 30B, sees images)",
      "capabilities": { "tools": true, "input": ["text", "image"], "output": ["text"] },
      "limit": { "context": 32768, "output": 8192 } },
    "teknik-fast": { "name": "Teknik Fast (gpt-oss 20B)",
      "capabilities": { "tools": true, "input": ["text"], "output": ["text"] },
      "limit": { "context": 32768, "output": 8192 } }
  }
}
EOF
)
NODE_BIN="$(command -v node || true)"
[ -n "$NODE_BIN" ] || { [ -x "$HOME/.local/share/teknik/node/bin/node" ] && NODE_BIN="$HOME/.local/share/teknik/node/bin/node"; } || true
merge_with_node() {
  "$NODE_BIN" - "$OC_CFG" "$PROVIDER_JSON" <<'JS'
const fs = require('fs');
const [file, providerJson] = process.argv.slice(2);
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
if (!cfg.model || String(cfg.model).startsWith('teknik/')) cfg.model = 'teknik/teknik-code';
fs.writeFileSync(file, JSON.stringify(cfg, null, 2) + '\n');
console.log(`default model: ${cfg.model}`);
JS
}
if [ -n "$NODE_BIN" ]; then
  merge_with_node
else
  if [ -f "$OC_CFG" ]; then cp "$OC_CFG" "$OC_CFG.bak-teknik"; warn "Node.js not found: replaced $OC_CFG (old one saved as $OC_CFG.bak-teknik)."; fi
  printf '{\n  "$schema": "https://opencode.ai/config.json",\n  "model": "teknik/teknik-code",\n  "providers": { "teknik": %s }\n}\n' "$PROVIDER_JSON" > "$OC_CFG"
fi

# ---------- 4. teknik-code command ----------
say "Adding the teknik-code command"
cat > "$BIN_DIR/teknik-code" <<EOF
#!/usr/bin/env bash
# Teknik Code: OpenCode using Teknik Core ($CORE_URL). Key lives in $ENV_FILE.
set -a; . "$ENV_FILE"; set +a
exec "$OPENCODE" "\$@"
EOF
chmod 755 "$BIN_DIR/teknik-code"

say "Done"
case ":$PATH:" in *":$BIN_DIR:"*) ;; *) warn "$BIN_DIR is not on your PATH. Add this to ~/.bashrc:  export PATH=\"\$HOME/.local/bin:\$PATH\"";; esac
cat <<EOF
Start it in any project folder:   teknik-code
Models: teknik/teknik-code (default), teknik/teknik, teknik/teknik-fast  (switch with /models)
The model runs on your home PC, so that PC must be on and connected.
EOF
