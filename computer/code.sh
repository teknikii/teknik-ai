#!/usr/bin/env bash
# Teknik Code CLI installer: the terminal coding agent (OpenCode) wired to Teknik Core.
#
#   curl -fsSL __TEKNIK_CORE_URL__/install/code.sh | bash
#   curl -fsSL __TEKNIK_CORE_URL__/install/code.sh | bash -s -- --key tk_xxx
#
# Installs the `teknik` command when it is missing (from this Core's /install/teknik.sh), then runs
# `teknik code --setup`, which does what this script used to do itself: installs OpenCode (official installer, pinned
# version, ~/.opencode/bin), adds a "teknik" provider and the Teknik plugin to ~/.config/opencode/opencode.json (keeps
# anything else you have there, JSONC too, and saves the previous file as opencode.json.bak-teknik), stores your API
# key in ~/.config/teknik/code.env and code.key (mode 600) and adds the `teknik-code` command.
# `teknik code` (or `teknik-code`) starts it; `teknik-code --continue <conversation id>` picks up a conversation from
# the Teknik app. Plain `opencode` works too.
# Safe to run again (updates OpenCode, the provider and the plugin, keeps the key unless you pass a new one).
# Environment, as before: TEKNIK_API_KEY (the key), TEKNIK_OPENCODE_VERSION (default 2.6.4), TEKNIK_PLUGIN (plugin spec).
set -euo pipefail

CORE_URL="__TEKNIK_CORE_URL__"
KEY="${TEKNIK_API_KEY:-}"
while [ $# -gt 0 ]; do
  case "$1" in
    --key) KEY="${2:-}"; shift 2;;
    *) echo "unknown option: $1"; exit 1;;
  esac
done

say()  { printf '\n\033[1;33m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[1;31m!!\033[0m %s\n' "$*"; }
BIN_DIR="${TEKNIK_BIN_DIR:-$HOME/.local/bin}"
case "$CORE_URL" in __*) CORE_URL="";; esac   # run from a checkout without a Core address filled in

# ---------- 1. the teknik command ----------
TEKNIK=()
is_script() { [ -f "$1" ] && [ "$(head -c 2 "$1" 2>/dev/null)" = '#!' ]; }   # the desktop app's binary is not it
find_teknik() {
  TEKNIK=()
  if [ -n "${TEKNIK_BIN:-}" ]; then TEKNIK=("$TEKNIK_BIN"); return 0; fi
  if [ -x "$BIN_DIR/teknik" ]; then TEKNIK=("$BIN_DIR/teknik"); return 0; fi
  local t; t="$(command -v teknik || true)"
  if [ -n "$t" ] && is_script "$t"; then TEKNIK=("$t"); return 0; fi
  # A Teknik checkout next to this script.
  local here; here="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" 2>/dev/null && pwd || true)"
  if [ -n "$here" ] && [ -f "$here/../packages/cli/bin/teknik.js" ] && command -v node >/dev/null; then
    TEKNIK=(node "$here/../packages/cli/bin/teknik.js"); return 0
  fi
  return 1
}
if ! find_teknik; then
  [ -n "$CORE_URL" ] || { echo "The teknik command is not installed. Install it first (install/teknik.sh --cli), then run this again."; exit 1; }
  say "Installing the teknik command from $CORE_URL"
  curl -fsSL "$CORE_URL/install/teknik.sh" | bash -s -- --cli --no-login \
    || { echo "Could not install the teknik command from $CORE_URL/install/teknik.sh."; exit 1; }
  find_teknik || { echo "The teknik command did not install to $BIN_DIR."; exit 1; }
fi

# ---------- 2. teknik code --setup ----------
say "Setting up OpenCode with Teknik"
ARGS=(code --setup)
[ -n "$CORE_URL" ] && ARGS+=(--core "$CORE_URL")
# TEKNIK_API_KEY / TEKNIK_CORE would make a one-run profile; the key goes in on stdin and is saved instead.
if [ -n "$KEY" ]; then
  [ -n "$CORE_URL" ] || { echo "--key needs a Teknik Core address: run the copy of this script your Core serves at /install/code.sh."; exit 1; }
  printf '%s\n' "$KEY" | env -u TEKNIK_API_KEY -u TEKNIK_CORE "${TEKNIK[@]}" "${ARGS[@]}" --key-stdin
elif [ -r /dev/tty ] && { : < /dev/tty; } 2>/dev/null; then
  env -u TEKNIK_API_KEY -u TEKNIK_CORE "${TEKNIK[@]}" "${ARGS[@]}" < /dev/tty
else
  env -u TEKNIK_API_KEY -u TEKNIK_CORE "${TEKNIK[@]}" "${ARGS[@]}" < /dev/null
fi
