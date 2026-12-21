#!/usr/bin/env bash
# Put a COMMITTED version live. The live services run from /srv/apps/teknik-ai-live (a git worktree),
# never from the working folder where new work is built, so half-finished edits can't reach users.
#   ops/deploy.sh            deploy the current commit (HEAD) of /srv/apps/teknik-ai
#   ops/deploy.sh <sha|tag>  deploy (or roll back to) a specific commit
set -euo pipefail
DEV=/srv/apps/teknik-ai; LIVE=/srv/apps/teknik-ai-live
SHA="$(git -C "$DEV" rev-parse "${1:-HEAD}")"
OLD="$(git -C "$LIVE" rev-parse HEAD)"
echo "deploying $SHA (live was $OLD)"
sudo /usr/local/sbin/teknik-db-backup.sh | tail -1
git -C "$LIVE" checkout -q --detach "$SHA"
if ! git -C "$LIVE" diff --quiet "$OLD" "$SHA" -- package.json package-lock.json; then (cd "$LIVE" && npm ci --omit=dev --silent); fi
(cd "$LIVE" && bash bin/build-extension.sh | tail -2)
# The Code view in a browser (/code/): the same sources as the desktop Code view, built with --web.
if [ ! -d "$LIVE/desktop/node_modules" ] || ! git -C "$LIVE" diff --quiet "$OLD" "$SHA" -- desktop/package.json; then
  (cd "$LIVE/desktop" && npm install --no-audit --no-fund --ignore-scripts --silent)
fi
(cd "$LIVE" && node desktop/scripts/build-code.mjs --web | tail -1)
sudo systemctl restart teknik-ai teknik-site
if systemctl is-enabled -q teknik-cloud 2>/dev/null; then sudo systemctl restart teknik-cloud; fi
for i in $(seq 1 20); do curl -fsS -o /dev/null http://127.0.0.1:3420/health && break; sleep 1; done
curl -fsS http://127.0.0.1:3420/health && echo
if systemctl is-enabled -q teknik-cloud 2>/dev/null; then
  for i in $(seq 1 10); do curl -fsS -o /dev/null http://127.0.0.1:3430/health && break; sleep 1; done
  curl -fsS http://127.0.0.1:3430/health && echo
fi
"$DEV/site/bin/sync-repos.sh" >/dev/null 2>&1 || true
echo "live = $(git -C "$LIVE" log --oneline -1)"
echo "roll back with: ops/deploy.sh $OLD"
