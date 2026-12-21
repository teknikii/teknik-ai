#!/usr/bin/env bash
# Copies the shared packages into the apps that cannot import outside their folder:
#   packages/providers    -> the static web app (app/) and the Chrome extension (extension/)
#   packages/cloud-client -> the static web app (app/js/cloud/) for Teknik Cloud sync
#   packages/local-core   -> the static web app (app/js/local-core/) for own-AI mode (shared with the teknik command)
#   packages/permissions  -> the static web app (app/js/permissions.js) for the permission-mode picker
# test/providers.test.js, test/cloud-client.test.js, test/local-core.test.js and test/permissions.test.js fail if a copy drifts.
set -euo pipefail
cd "$(dirname "$0")/.."
for dest in app/js/providers extension/lib/providers; do
  mkdir -p "$dest"
  cp packages/providers/index.js "$dest/index.js"
done
mkdir -p app/js/cloud
cp packages/cloud-client/index.js app/js/cloud/index.js
mkdir -p app/js/local-core
cp packages/local-core/index.js app/js/local-core/index.js
cp packages/permissions/index.js app/js/permissions.js
echo "providers synced (v$(grep -o "VERSION = '[^']*'" packages/providers/index.js | cut -d"'" -f2)), cloud-client synced (v$(grep -o "VERSION = '[^']*'" packages/cloud-client/index.js | cut -d"'" -f2)), local-core synced (v$(grep -o "VERSION = '[^']*'" packages/local-core/index.js | cut -d"'" -f2)), permissions synced (v$(grep -o "VERSION = '[^']*'" packages/permissions/index.js | cut -d"'" -f2))"
