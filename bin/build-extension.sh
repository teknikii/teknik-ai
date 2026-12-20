#!/usr/bin/env bash
# Builds the browser extension from extension/ (dev files left out):
#   dist/teknik-chrome.zip   Chrome/Edge/Brave: chrome://extensions, Developer mode, Load unpacked
#   dist/teknik-firefox.zip  Firefox: about:debugging, This Firefox, Load Temporary Add-on (manifest.json),
#                            or submit to addons.mozilla.org for signing
# Same source; the Firefox copy gets a transformed manifest (sidebar_action instead of side_panel,
# background scripts instead of a service worker, gecko id). The core serves the Chrome zip at
# /install/teknik-chrome.zip.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SRC="$ROOT/extension"
OUT="$ROOT/dist/teknik-chrome.zip"
FF_OUT="$ROOT/dist/teknik-firefox.zip"
mkdir -p "$ROOT/dist"
rm -f "$OUT" "$FF_OUT"
node -e "JSON.parse(require('fs').readFileSync('$SRC/manifest.json','utf8'))"
"$ROOT/bin/sync-providers.sh" >/dev/null
# The shared first-run choices and device link sign-in (packages/connect); test/extension-firefox.test.js
# fails if the committed copy drifts.
cp "$ROOT/packages/connect/index.js" "$SRC/lib/connect.js"
for f in "$SRC"/*.js "$SRC"/lib/*.js; do node --check "$f"; done
(cd "$SRC" && zip -q -r -X "$OUT" . -x 'dev/*' -x '*.map' -x '.*' -x '*/.*' -x '*.test.js')
echo "built $OUT ($(du -h "$OUT" | cut -f1), $(unzip -Z1 "$OUT" | wc -l) files)"

# Firefox: copy, rewrite the manifest, zip with manifest.json at the root.
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
(cd "$SRC" && tar --exclude='./dev' --exclude='*.map' --exclude='./.*' --exclude='*.test.js' -cf - .) | (cd "$TMP" && tar -xf -)
node "$ROOT/bin/firefox-manifest.mjs" "$SRC/manifest.json" > "$TMP/manifest.json"
(cd "$TMP" && zip -q -r -X "$FF_OUT" .)
echo "built $FF_OUT ($(du -h "$FF_OUT" | cut -f1), $(unzip -Z1 "$FF_OUT" | wc -l) files)"
