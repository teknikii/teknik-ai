#!/usr/bin/env bash
# Copies the one provider layer (packages/providers) into the apps that cannot import outside their folder:
# the static web app (app/) and the Chrome extension (extension/). test/providers.test.js fails if they drift.
set -euo pipefail
cd "$(dirname "$0")/.."
for dest in app/js/providers extension/lib/providers; do
  mkdir -p "$dest"
  cp packages/providers/index.js "$dest/index.js"
done
echo "providers synced (v$(grep -o "VERSION = '[^']*'" packages/providers/index.js | cut -d"'" -f2))"
