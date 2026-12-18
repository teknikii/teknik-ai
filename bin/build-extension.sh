#!/usr/bin/env bash
# Builds dist/teknik-chrome.zip from extension/ (dev files left out).
# The core serves it at /install/teknik-chrome.zip. Load it in Chrome: unzip, then
# chrome://extensions, Developer mode on, Load unpacked, pick the folder.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SRC="$ROOT/extension"
OUT="$ROOT/dist/teknik-chrome.zip"
mkdir -p "$ROOT/dist"
rm -f "$OUT"
node -e "JSON.parse(require('fs').readFileSync('$SRC/manifest.json','utf8'))"
for f in "$SRC"/*.js "$SRC"/lib/*.js; do node --check "$f"; done
"$ROOT/bin/sync-providers.sh" >/dev/null
(cd "$SRC" && zip -q -r -X "$OUT" . -x 'dev/*' -x '*.map' -x '.*' -x '*/.*' -x '*.test.js')
echo "built $OUT ($(du -h "$OUT" | cut -f1), $(unzip -Z1 "$OUT" | wc -l) files)"
