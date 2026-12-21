#!/usr/bin/env bash
# Teknik installer: one command for every part of Teknik you run yourself. It asks what to set up; nothing is
# picked for you. Every choice is also a flag, for scripts.
#
#   curl -fsSL <your-core>/install/teknik.sh | bash          (a Core fills in its own address)
#   curl -fsSL <your-core>/install/teknik.sh | bash -s -- --cli --core-here --token tn_xxx --main qwen3-8b
#   bash install/teknik.sh                                    (from a Teknik checkout)
#
# What it can set up:
#   --cli            the teknik command: Teknik in the terminal (chats, Code, settings), in ~/.local/bin/teknik
#   --code           the coding agent: OpenCode wired to your Teknik Core (the teknik-code command)
#   --core-here      Teknik Core on this computer: runs AI models on this computer's GPU and joins your Teknik Core
#                    (x86_64 Linux, no window; the same as <core>/install/core.sh)
#   --server         a Teknik Core server with Docker: API, web app, history, tools (runs install/self-host.sh)
#
# Where things come from:
#   --core URL       your Teknik Core (filled in when a Core serves this script). Nothing has a built-in address.
#   --feed URL       download the teknik command from this cli-manifest.json instead of the Core
#   --from-checkout DIR   take the teknik command and the step scripts from a Teknik checkout
#   --from-source    take the teknik command from the source code (--repo, --branch)
#   --repo URL / --branch NAME   the source code (also passed to --server)
#
# Options for --core-here (passed to it; see <core>/install/core.sh for all of them):
#   --token TOKEN, --models LIST, --main X, --coder X, --quick X, --voice, --images, --image-model NAME, --all,
#   --name NAME, --workspace DIR, --no-tools, --models-dir DIR, --skip-models, --no-services
# Options for --code: --key tk_xxx (or TEKNIK_API_KEY)
# Options for --server: --domain NAME, --no-domain, --password PASS, --dir PATH, --port N, --bind ADDR
# Other:
#   --login / --no-login   sign the teknik command in to your Core after installing it (asked when there is a terminal)
#   --yes            never ask: fail when something needed was not given
#   --dry-run        print what would be set up, change nothing
#   --help
#
# Files: the teknik command goes to $TEKNIK_HOME/cli (default ~/.local/share/teknik/cli) with a wrapper in
# ~/.local/bin (TEKNIK_BIN_DIR). It runs on Node 20+ (the system's, else a private copy in $TEKNIK_HOME/node;
# TEKNIK_NODE picks one). Re-running is safe: it updates what you choose and keeps your settings.
set -euo pipefail

CORE_URL="__TEKNIK_CORE_URL__"

# The steps and where each one lives. A Core serves each step at its old address (so old commands keep working);
# a checkout has the same scripts. Same table as INSTALL_ALIASES in core/api/system.js.
step_address() { case "$1" in core-here) echo core.sh;; code) echo code.sh;; server) echo self-host.sh;; esac; }
step_local() { case "$1" in core-here) echo computer/install.sh;; code) echo computer/code.sh;; server) echo install/self-host.sh;; esac; }
step_label() { case "$1" in cli) echo "the teknik command";; code) echo "the coding agent";; core-here) echo "Teknik Core on this computer";; server) echo "a Teknik Core server";; esac; }

main() {
SERVED=0
case "$CORE_URL" in http://*|https://*) SERVED=1; CORE_URL="${CORE_URL%/}";; *) CORE_URL="";; esac
DO_CLI=0; DO_CODE=0; DO_HERE=0; DO_SERVER=0
FEED=""; FROM_CHECKOUT=""; FROM_SOURCE=0; REPO="https://github.com/teknikii/teknik-ai.git"; BRANCH="main"
TOKEN=""; KEY="${TEKNIK_API_KEY:-}"; HERE_ARGS=(); HERE_CHOSE=0; SERVER_ARGS=(); SERVER_DOMAIN=""; SERVER_PORT=""
YES=0; DRY=0; LOGIN=""
TEKNIK_HOME="${TEKNIK_HOME:-$HOME/.local/share/teknik}"
BIN_DIR="${TEKNIK_BIN_DIR:-$HOME/.local/bin}"

while [ $# -gt 0 ]; do
  case "$1" in
    --cli) DO_CLI=1; shift;;
    --code|--coding-agent) DO_CODE=1; shift;;
    --core-here) DO_HERE=1; shift;;
    --server|--self-host) DO_SERVER=1; shift;;
    --core) need "$@"; CORE_URL="${2%/}"; shift 2;;
    --feed) need "$@"; FEED="$2"; shift 2;;
    --from-checkout) need "$@"; FROM_CHECKOUT="$2"; shift 2;;
    --from-source) FROM_SOURCE=1; shift;;
    --repo) need "$@"; REPO="$2"; SERVER_ARGS+=("$1" "$2"); shift 2;;
    --branch) need "$@"; BRANCH="$2"; SERVER_ARGS+=("$1" "$2"); shift 2;;
    --token) need "$@"; TOKEN="$2"; shift 2;;
    --key) need "$@"; KEY="$2"; shift 2;;
    --models|--main|--coder|--quick|--fast) need "$@"; HERE_ARGS+=("$1" "$2"); HERE_CHOSE=1; shift 2;;
    --image-model|--name|--workspace|--models-dir) need "$@"; HERE_ARGS+=("$1" "$2"); shift 2;;
    --voice|--images|--all|--skip-models) HERE_ARGS+=("$1"); HERE_CHOSE=1; shift;;
    --no-tools|--no-services) HERE_ARGS+=("$1"); shift;;
    --domain) need "$@"; SERVER_DOMAIN="$2"; SERVER_ARGS+=("$1" "$2"); shift 2;;
    --port) need "$@"; SERVER_PORT="$2"; SERVER_ARGS+=("$1" "$2"); shift 2;;
    --password|--dir|--bind) need "$@"; SERVER_ARGS+=("$1" "$2"); shift 2;;
    --no-domain) SERVER_ARGS+=("$1"); shift;;
    --login) LOGIN=1; shift;;
    --no-login) LOGIN=0; shift;;
    --yes|-y) YES=1; shift;;
    --dry-run) DRY=1; shift;;
    -h|--help) usage; exit 0;;
    *) bad "unknown option: $1 (see --help)";;
  esac
done

TTY=""
if [ "$YES" = 0 ] && [ -z "${TEKNIK_NO_TTY:-}" ] && { : < /dev/tty; } 2>/dev/null && { : > /dev/tty; } 2>/dev/null; then TTY=/dev/tty; fi

# A Teknik checkout: the folder this script sits in (when run as a file), or --from-checkout.
CHECKOUT=""
if [ -n "$FROM_CHECKOUT" ]; then
  [ -f "$FROM_CHECKOUT/packages/cli/bin/teknik.js" ] || bad "--from-checkout $FROM_CHECKOUT is not a Teknik checkout (no packages/cli/bin/teknik.js)."
  CHECKOUT="$(cd "$FROM_CHECKOUT" && pwd)"
elif [ "$SERVED" = 0 ] && [ -n "${BASH_SOURCE[0]:-}" ] && [ -f "${BASH_SOURCE[0]}" ]; then
  d="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." 2>/dev/null && pwd || true)"
  [ -n "$d" ] && [ -f "$d/packages/cli/bin/teknik.js" ] && CHECKOUT="$d"
fi

# ---------- what to set up ----------
if [ "$DO_CLI$DO_CODE$DO_HERE$DO_SERVER" = 0000 ]; then
  [ -n "$TTY" ] || bad "Say what to set up: --cli (the teknik command), --code (the coding agent), --core-here (Teknik Core on this computer), --server (a Teknik Core server). Any mix works; see --help."
  pick_steps
fi

# ---------- what each choice needs ----------
if [ "$DO_SERVER" = 1 ]; then
  [ "$(uname -s)" = Linux ] || bad "A Teknik Core server is set up on Linux (Ubuntu or Debian) with Docker."
fi
if [ "$DO_HERE" = 1 ]; then
  if [ "$DRY" = 0 ]; then [ "$(uname -s)" = Linux ] && [ "$(uname -m)" = x86_64 ] || bad "Teknik Core on this computer (without a window) is for x86_64 Linux. On other systems use the Teknik desktop app."; fi
  if [ "$HERE_CHOSE" = 0 ] && [ -z "$TTY" ]; then
    bad "Choose the models for Teknik Core on this computer: --main X / --coder X / --quick X, --models main,coder,quick, --all, or --skip-models (nothing is installed by default)."
  fi
fi
CLI_FROM=""   # checkout | feed | source
if [ "$DO_CLI" = 1 ]; then
  if [ -n "$FROM_CHECKOUT" ]; then CLI_FROM=checkout
  elif [ -n "$FEED" ]; then CLI_FROM=feed
  elif [ "$FROM_SOURCE" = 1 ]; then CLI_FROM=source
  elif [ -n "$CHECKOUT" ]; then CLI_FROM=checkout   # run from a checkout: its files, like the steps (--feed for the Core's)
  elif [ -n "$CORE_URL" ] || [ "$DO_SERVER" = 1 ]; then CLI_FROM=feed
  fi
fi
needs_core=0
{ [ "$DO_CODE" = 1 ] || [ "$DO_HERE" = 1 ]; } && needs_core=1
[ "$DO_CLI" = 1 ] && [ -z "$CLI_FROM" ] && needs_core=1
if [ "$needs_core" = 1 ] && [ -z "$CORE_URL" ] && [ "$DO_SERVER" = 0 ]; then
  if [ -n "$TTY" ]; then
    hint=""; [ "$DO_CLI$DO_CODE$DO_HERE" = 100 ] && hint=" (leave empty to get the teknik command from the source code and use your own AI)"
    ask "Address of your Teknik Core, for example https://ai.example.net$hint: " CORE_URL
    CORE_URL="${CORE_URL%/}"
    if [ -z "$CORE_URL" ] && [ "$DO_CLI$DO_CODE$DO_HERE" = 100 ]; then CLI_FROM=source; fi
  fi
  [ -n "$CORE_URL" ] || [ "$CLI_FROM" = source ] || bad "Which Teknik Core? Pass --core https://your-core (for the teknik command alone, --from-source or --feed URL also work)."
fi
if [ -n "$CORE_URL" ]; then case "$CORE_URL" in http://*|https://*) ;; *) bad "--core needs a web address (http:// or https://): $CORE_URL";; esac; fi
[ "$DO_CLI" = 1 ] && [ -z "$CLI_FROM" ] && CLI_FROM=feed
if [ "$DO_HERE" = 1 ] && [ -z "$TOKEN" ] && ! has_engine_token; then
  if [ -n "$TTY" ]; then ask "Join token for this computer (tn_..., from Teknik: Settings > Computers): " TOKEN; fi
  [ -n "$TOKEN" ] || bad "Teknik Core on this computer needs a join token: --token tn_... (make one in Teknik under Settings > Computers)."
fi
if [ "$DO_CODE" = 1 ] && [ -z "$KEY" ] && [ ! -f "$HOME/.config/teknik/code.env" ] && [ -z "$TTY" ]; then
  bad "The coding agent needs a Teknik API key: --key tk_... (make one in Teknik under Settings > Keys)."
fi

# A server set up here is the Core for the other choices, unless one was named.
if [ "$DO_SERVER" = 1 ] && [ -z "$CORE_URL" ]; then
  if [ -n "$SERVER_DOMAIN" ]; then CORE_URL="https://$SERVER_DOMAIN"; else CORE_URL="http://127.0.0.1:${SERVER_PORT:-3420}"; fi
  CORE_FROM_SERVER=1
else
  CORE_FROM_SERVER=0
fi
if [ "$DO_CLI" = 1 ] && [ "$CLI_FROM" = feed ] && [ -z "$FEED" ]; then FEED="$CORE_URL/install/cli-manifest.json"; fi

# What each step gets: the same flags its old address took.
CODE_RUN=(); [ -n "$KEY" ] && CODE_RUN+=(--key "$KEY")
HERE_RUN=(); [ -n "$TOKEN" ] && HERE_RUN+=(--token "$TOKEN")
HERE_RUN+=("${HERE_ARGS[@]+"${HERE_ARGS[@]}"}")
# Asks nothing more when the models were chosen with flags; otherwise its own picker asks on the terminal.
if [ "$HERE_CHOSE" = 1 ] && { [ "$YES" = 1 ] || [ -z "$TTY" ]; }; then HERE_RUN+=(--yes); fi

# ---------- the plan ----------
say "Setting up: $(chosen_labels)"
[ -n "$CORE_URL" ] && echo "Teknik Core: $CORE_URL"
if [ "$DRY" = 1 ]; then
  [ "$DO_SERVER" = 1 ] && echo "plan: step server $(step_source server) $(masked "${SERVER_ARGS[@]+"${SERVER_ARGS[@]}"}" $( [ "$YES" = 1 ] && echo --yes))"
  if [ "$DO_CLI" = 1 ]; then
    case "$CLI_FROM" in
      checkout) echo "plan: cli from checkout ${CHECKOUT:-$FROM_CHECKOUT} to $TEKNIK_HOME/cli, wrapper $BIN_DIR/teknik";;
      feed) echo "plan: cli from feed $FEED to $TEKNIK_HOME/cli, wrapper $BIN_DIR/teknik";;
      source) echo "plan: cli from source $REPO#$BRANCH to $TEKNIK_HOME/cli, wrapper $BIN_DIR/teknik";;
    esac
  fi
  [ "$DO_CODE" = 1 ] && echo "plan: step code $(step_source code) $(masked "${CODE_RUN[@]+"${CODE_RUN[@]}"}")"
  [ "$DO_HERE" = 1 ] && echo "plan: step core-here $(step_source core-here) $(masked "${HERE_RUN[@]+"${HERE_RUN[@]}"}")"
  echo "Dry run: nothing was changed."
  exit 0
fi

WORK="$(mktemp -d)"; trap 'rm -rf "$WORK"' EXIT
DONE=()
if [ "$DO_SERVER" = 1 ]; then
  say "Setting up a Teknik Core server"
  args=("${SERVER_ARGS[@]+"${SERVER_ARGS[@]}"}"); [ "$YES" = 1 ] && args+=(--yes)
  run_step server "${args[@]+"${args[@]}"}"
  DONE+=("a Teknik Core server ($CORE_URL)")
fi
if [ "$DO_CLI" = 1 ]; then
  say "Installing the teknik command"
  install_cli
  DONE+=("the teknik command ($BIN_DIR/teknik)")
fi
if [ "$DO_CODE" = 1 ]; then
  say "Setting up the coding agent"
  run_step code "${CODE_RUN[@]+"${CODE_RUN[@]}"}"
  DONE+=("the coding agent (teknik-code)")
fi
if [ "$DO_HERE" = 1 ]; then
  say "Setting up Teknik Core on this computer"
  run_step core-here "${HERE_RUN[@]+"${HERE_RUN[@]}"}"
  DONE+=("Teknik Core on this computer (teknik-core)")
fi

say "Done"
for d in "${DONE[@]}"; do echo "  set up: $d"; done
case ":$PATH:" in *":$BIN_DIR:"*) ;; *) warn "Add $BIN_DIR to your PATH (for example in ~/.bashrc: export PATH=\"$BIN_DIR:\$PATH\")";; esac
if [ "$DO_CLI" = 1 ]; then
  echo "Start with: teknik setup     (pick a Teknik Core or your own AI; teknik --help lists everything)"
fi
}

# ---------- helpers ----------
usage() {
  cat <<'EOF'
Teknik installer. It asks what to set up; nothing is picked for you. Pick any mix:
  --cli          the teknik command (Teknik in the terminal)
  --code         the coding agent (OpenCode wired to your Teknik Core: teknik-code)
  --core-here    Teknik Core on this computer (x86_64 Linux: runs models on this GPU, joins your Core)
  --server       a Teknik Core server with Docker (install/self-host.sh)
Where from: --core URL (your Teknik Core), --feed URL, --from-checkout DIR, --from-source [--repo URL --branch NAME]
--core-here: --token TOKEN and a model choice (--main X, --coder X, --quick X, --models LIST, --all, --skip-models),
  --voice, --images, --image-model NAME, --name NAME, --workspace DIR, --no-tools, --models-dir DIR, --no-services
--code: --key tk_...    --server: --domain NAME | --no-domain, --password PASS, --dir PATH, --port N, --bind ADDR
Other: --login / --no-login, --yes (never ask), --dry-run (print the plan, change nothing), --help
EOF
}
say()  { printf '\n\033[1;33m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[1;31m!!\033[0m %s\n' "$*" >&2; }
die()  { printf '\033[1;31mxx\033[0m %s\n' "$*" >&2; exit 1; }
bad()  { printf 'teknik.sh: %s\n' "$*" >&2; exit 2; }
need() { [ $# -ge 2 ] && [ -n "$2" ] || bad "$1 needs a value"; }
ask()  { local r=""; printf '%s' "$1" > "$TTY"; IFS= read -r r < "$TTY" || r=""; printf -v "$2" '%s' "$r"; }

has_engine_token() {
  local f; for f in "$HOME/.config/teknik/engine.json" "$HOME/.config/teknik/node.json"; do
    [ -f "$f" ] && grep -q '"token": *"[^"]' "$f" && return 0
  done; return 1
}

chosen_labels() {
  local out="" s
  for s in server cli code core-here; do
    case "$s" in server) [ "$DO_SERVER" = 1 ] || continue;; cli) [ "$DO_CLI" = 1 ] || continue;; code) [ "$DO_CODE" = 1 ] || continue;; core-here) [ "$DO_HERE" = 1 ] || continue;; esac
    out="${out:+$out, }$(step_label "$s")"
  done
  echo "$out"
}

pick_steps() {
  local here_note=""; { [ "$(uname -s)" = Linux ] && [ "$(uname -m)" = x86_64 ]; } || here_note=" (x86_64 Linux only)"
  cat > "$TTY" <<EOF

What do you want to set up? Pick any, separated by spaces. Nothing is picked for you.
  1) The teknik command: Teknik in the terminal (chats, Code, memory, settings)
  2) The coding agent: OpenCode wired to your Teknik Core (teknik-code)
  3) Teknik Core on this computer: runs AI models on this computer's GPU and joins your Teknik Core$here_note
  4) A Teknik Core server with Docker: your own API, web app and history (needs sudo)
EOF
  local a="" n
  while :; do
    ask "Your choice (for example: 1 3), or q to quit: " a
    case "$a" in q|Q|quit) echo "Nothing installed."; exit 0;; esac
    DO_CLI=0; DO_CODE=0; DO_HERE=0; DO_SERVER=0
    local ok=1
    for n in ${a//,/ }; do
      case "$n" in 1) DO_CLI=1;; 2) DO_CODE=1;; 3) DO_HERE=1;; 4) DO_SERVER=1;; *) ok=0;; esac
    done
    [ "$ok" = 1 ] && [ "$DO_CLI$DO_CODE$DO_HERE$DO_SERVER" != 0000 ] && break
    printf 'Type one or more of 1, 2, 3, 4.\n' > "$TTY"
  done
}

masked() {
  local out="" hide=0 a
  for a in "$@"; do
    if [ "$hide" = 1 ]; then out="$out ***"; hide=0; continue; fi
    case "$a" in --token|--key|--password) hide=1;; esac
    out="$out $a"
  done
  echo "${out# }"
}

# Where a step's script comes from: a checkout when this script runs from one (or --from-checkout), else the Core
# (the one this script came from, or the one named), else the source repo (only the server step, which needs no Core).
step_source() {
  local s="$1" rel; rel="$(step_local "$s")"
  if [ -n "$CHECKOUT" ] && { [ -n "$FROM_CHECKOUT" ] || [ "$SERVED" = 0 ]; } && [ -f "$CHECKOUT/$rel" ]; then echo "$CHECKOUT/$rel"; return; fi
  if [ -n "$CORE_URL" ] && ! { [ "$s" = server ] && [ "$CORE_FROM_SERVER" = 1 ]; }; then echo "$CORE_URL/install/$(step_address "$s")"; return; fi
  if [ "$s" = server ]; then
    local gh; gh="$(github_path "$REPO")"
    [ -n "$gh" ] && { echo "https://raw.githubusercontent.com/$gh/$BRANCH/$rel"; return; }
  fi
  echo ""
}
github_path() { # https://github.com/owner/repo(.git) -> owner/repo
  case "$1" in https://github.com/*/*) local p="${1#https://github.com/}"; p="${p%.git}"; p="${p%/}"; echo "$p";; *) echo "";; esac
}

run_step() {
  local s="$1"; shift
  local src file; src="$(step_source "$s")"
  [ -n "$src" ] || die "No script for $(step_label "$s"): pass --core URL or --from-checkout DIR."
  file="$WORK/$s.sh"
  case "$src" in
    http://*|https://*) curl -fsSL "$src" -o "$file" || die "Could not download $src";;
    *)
      cp "$src" "$file"
      # A checkout copy has no Core address in it yet.
      if [ -n "$CORE_URL" ]; then sed -i.bak "s#__TEKNIK_CORE_URL__#$CORE_URL#g" "$file"; rm -f "$file.bak"; fi
      [ "$s" = core-here ] && [ -n "$CORE_URL" ] && set -- --core "$CORE_URL" "$@";;
  esac
  bash "$file" "$@" || die "Setting up $(step_label "$s") failed (see above). Fix it and run this installer again; finished parts are kept."
}

# ---------- the teknik command ----------
find_node() {
  NODE_BIN=""
  if [ -n "${TEKNIK_NODE:-}" ]; then NODE_BIN="$TEKNIK_NODE"; return; fi
  local n; n="$(command -v node || true)"
  if [ -n "$n" ] && [ "$("$n" -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)" -ge 20 ]; then NODE_BIN="$n"; return; fi
  if [ -x "$TEKNIK_HOME/node/bin/node" ]; then NODE_BIN="$TEKNIK_HOME/node/bin/node"; return; fi
  local os arch
  case "$(uname -s)" in Linux) os=linux;; Darwin) os=darwin;; *) die "No Node.js 20 or newer found. Install it and run this again.";; esac
  case "$(uname -m)" in x86_64|amd64) arch=x64;; aarch64|arm64) arch=arm64;; *) die "No Node.js 20 or newer found for $(uname -m). Install it and run this again.";; esac
  say "Installing a private copy of Node.js 22 (the teknik command runs on it)"
  local nv; nv="$(curl -fsSL https://nodejs.org/dist/index.json | grep -o '"version":"v22[^"]*"' | head -1 | cut -d'"' -f4)"
  [ -n "$nv" ] || die "Could not reach nodejs.org to get Node.js. Install Node.js 20 or newer and run this again."
  mkdir -p "$TEKNIK_HOME"
  curl -fsSL "https://nodejs.org/dist/$nv/node-$nv-$os-$arch.tar.gz" | tar -xz -C "$TEKNIK_HOME"
  rm -rf "$TEKNIK_HOME/node"; mv "$TEKNIK_HOME/node-$nv-$os-$arch" "$TEKNIK_HOME/node"
  NODE_BIN="$TEKNIK_HOME/node/bin/node"
}

# Copies what a Core's /install/cli-manifest.json lists (packages/cli plus vendor/<package> for what it loads at run
# time; the list is CLI_VENDOR in core/api/system.js) out of a checkout.
copy_cli_from_checkout() { # root stage
  local root="$1" stage="$2" f
  (cd "$root/packages/cli" && find . \( -name node_modules -o -name test -o -name tests -o -name vendor -o -name '.?*' \) -prune -o \
      -type f \( -name '*.js' -o -name package.json \) ! -name '*.test.js' -print) | while IFS= read -r f; do
    f="${f#./}"; mkdir -p "$stage/$(dirname "$f")"; cp "$root/packages/cli/$f" "$stage/$f"
  done
  for f in providers/index.js providers/package.json local-core/index.js local-core/package.json local-store/index.js \
      local-store/package.json cloud-client/index.js cloud-client/package.json tui/index.js \
      permissions/index.js permissions/package.json; do
    [ -f "$root/packages/$f" ] || continue
    mkdir -p "$stage/vendor/$(dirname "$f")"; cp "$root/packages/$f" "$stage/vendor/$f"
  done
  return 0
}

download_cli() { # feed stage
  FEED_URL="$1" STAGE="$2" "$NODE_BIN" -e '
    const fs = require("fs"); const path = require("path"); const crypto = require("crypto"); const e = process.env;
    (async () => {
      const r = await fetch(e.FEED_URL); if (!r.ok) throw new Error(`${e.FEED_URL}: HTTP ${r.status}`);
      let m = await r.json(); if (m && m.cli) m = m.cli;
      if (!m || !Array.isArray(m.files) || !m.files.length) throw new Error(`${e.FEED_URL} is not a teknik command feed`);
      for (const f of m.files) {
        const dest = String(f.dest || "");
        if (!/^[\w.-]+(\/[\w.-]+)*$/.test(dest) || dest.split("/").includes("..")) throw new Error(`unexpected file ${dest}`);
        const url = new URL(f.url || `files/${encodeURIComponent(f.name)}`, e.FEED_URL).href;
        const res = await fetch(url); if (!res.ok) throw new Error(`${f.name}: HTTP ${res.status}`);
        const buf = Buffer.from(await res.arrayBuffer());
        if (crypto.createHash("sha256").update(buf).digest("hex") !== String(f.sha256).toLowerCase()) throw new Error(`checksum mismatch for ${dest}`);
        const out = path.join(e.STAGE, dest); fs.mkdirSync(path.dirname(out), { recursive: true }); fs.writeFileSync(out, buf);
      }
      console.log(`teknik ${m.version}: ${m.files.length} files checked`);
    })().catch((err) => { console.error(`Could not download the teknik command: ${err.message}`); process.exit(1); });'
}

install_cli() {
  find_node
  echo "node: $NODE_BIN ($("$NODE_BIN" -v))"
  local dest="$TEKNIK_HOME/cli" stage="$TEKNIK_HOME/cli.new" url="" from=""
  mkdir -p "$TEKNIK_HOME"; rm -rf "$stage"; mkdir -p "$stage"
  case "$CLI_FROM" in
    checkout) copy_cli_from_checkout "$CHECKOUT" "$stage"; from="checkout $CHECKOUT";;
    feed) download_cli "$FEED" "$stage" || { rm -rf "$stage"; die "The teknik command was not installed."; }; url="$FEED"; from="$FEED";;
    source)
      local src="$WORK/src"
      if command -v git >/dev/null; then git clone -q --depth 1 --branch "$BRANCH" "$REPO" "$src" || die "Could not get the source code from $REPO"
      else
        local gh; gh="$(github_path "$REPO")"; [ -n "$gh" ] || die "git is needed to get the source code from $REPO."
        mkdir -p "$src"; curl -fsSL "https://github.com/$gh/archive/refs/heads/$BRANCH.tar.gz" | tar -xz -C "$src" --strip-components=1 || die "Could not get the source code from $REPO"
      fi
      [ -f "$src/packages/cli/bin/teknik.js" ] || die "$REPO has no packages/cli (an older version?)."
      copy_cli_from_checkout "$src" "$stage"; from="$REPO#$BRANCH";;
  esac
  [ -f "$stage/bin/teknik.js" ] || die "The teknik command is incomplete (no bin/teknik.js)."
  # Where `teknik update` looks for new versions: the feed it came from, or none (it then says so, never guesses).
  URL="$url" FROM="$from" "$NODE_BIN" -e 'const e=process.env;require("fs").writeFileSync(process.argv[1],JSON.stringify({url:e.URL||null,from:e.FROM,installed_at:new Date().toISOString()},null,2)+"\n")' "$stage/source.json"
  rm -rf "$dest.old"; [ -d "$dest" ] && mv "$dest" "$dest.old"
  mv "$stage" "$dest"; rm -rf "$dest.old"
  chmod 755 "$dest/bin/teknik.js" 2>/dev/null || true
  mkdir -p "$BIN_DIR"
  cat > "$BIN_DIR/teknik" <<WRAP
#!/usr/bin/env bash
# teknik: Teknik in the terminal. Installed by teknik.sh; files in $dest. Update with: teknik update
export TEKNIK_HOME="\${TEKNIK_HOME:-$TEKNIK_HOME}"
N="$NODE_BIN"; [ -x "\$N" ] || N="\$(command -v node)"
exec "\$N" "$dest/bin/teknik.js" "\$@"
WRAP
  chmod 755 "$BIN_DIR/teknik"
  "$BIN_DIR/teknik" --version || die "The teknik command does not start (see above)."
  if [ -n "$CORE_URL" ]; then
    local go="$LOGIN"
    if [ -z "$go" ] && [ -n "$TTY" ]; then
      local a=""; ask "Sign the teknik command in to $CORE_URL now? You approve it in the Teknik app. [y/N] " a
      case "$a" in y|Y|yes) go=1;; *) go=0;; esac
    fi
    if [ "$go" = 1 ]; then "$BIN_DIR/teknik" login --core "$CORE_URL" || warn "Not signed in. Run later: teknik login --core $CORE_URL"; fi
  fi
}

main "$@"
