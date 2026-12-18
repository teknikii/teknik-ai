#!/usr/bin/env bash
# Mirror the repos listed in site/repos.json into site/data/repos/<name>.git (bare mirrors).
# Uses the server's stored git credentials for private repos. Safe to run from cron.
set -euo pipefail
SITE="$(cd "$(dirname "$0")/.." && pwd)"
DIR="${SITE_REPOS_DIR:-$SITE/data/repos}"
mkdir -p "$DIR"
node -e 'for (const r of require(process.argv[1])) if (/^[a-z0-9][a-z0-9._-]*$/i.test(r.name) && /^[\w.-]+\/[\w.-]+$/.test(r.github)) console.log(r.name + " " + r.github)' "$SITE/repos.json" |
while read -r name gh; do
  target="$DIR/$name.git"
  if [ -d "$target" ]; then
    git --git-dir "$target" fetch --prune --quiet origin '+refs/heads/*:refs/heads/*' '+refs/tags/*:refs/tags/*'
    echo "updated $name"
  else
    git clone --mirror --quiet "https://github.com/$gh.git" "$target"
    # Only branches and tags: no pull request refs.
    git --git-dir "$target" config --unset-all remote.origin.fetch || true
    git --git-dir "$target" config --add remote.origin.fetch '+refs/heads/*:refs/heads/*'
    git --git-dir "$target" config --add remote.origin.fetch '+refs/tags/*:refs/tags/*'
    echo "mirrored $name"
  fi
  git --git-dir "$target" update-server-info
done
