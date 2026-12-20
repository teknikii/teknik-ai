#!/usr/bin/env bash
# Teknik self-host: one command for your own Teknik Core (API, web app, history, tools, web search).
#
#   curl -fsSL https://teknik.sh/install/self-host.sh | bash
#
# Fresh Ubuntu or Debian server. Installs Docker if needed, gets the code, asks two questions
# (domain, admin password), starts Core + PostgreSQL + SearXNG (+ Caddy for HTTPS), and prints
# your keys once. Run it again any time to upgrade.
#
# Options (all optional; handy for automation):
#   --domain NAME        serve on https://NAME with automatic certificates (point DNS here first)
#   --no-domain          no domain: serve plain http on this server's IP, port 3420
#   --password PASS      web app password (or env TEKNIK_ADMIN_PASSWORD); asked if missing
#   --dir PATH           install folder (default /opt/teknik)
#   --branch NAME        git branch (default main)
#   --repo URL           git repo (default https://github.com/teknikii/teknik-ai.git)
#   --port N             host port for Core when there is no domain (default 3420)
#   --bind ADDR          host address Core listens on (default 0.0.0.0 without a domain, 127.0.0.1 with one;
#                        use 127.0.0.1 if you put your own nginx or Caddy in front)
#   --yes                never ask; fail if something required is missing
set -euo pipefail

DIR=/opt/teknik; BRANCH=main; REPO=https://github.com/teknikii/teknik-ai.git
DOMAIN=""; NO_DOMAIN=0; PASSWORD="${TEKNIK_ADMIN_PASSWORD:-}"; PORT=3420; YES=0; BIND_OPT=""
while [ $# -gt 0 ]; do
  case "$1" in
    --domain) DOMAIN="$2"; shift 2;;
    --no-domain) NO_DOMAIN=1; shift;;
    --password) PASSWORD="$2"; shift 2;;
    --dir) DIR="$2"; shift 2;;
    --branch) BRANCH="$2"; shift 2;;
    --repo) REPO="$2"; shift 2;;
    --port) PORT="$2"; shift 2;;
    --bind) BIND_OPT="$2"; shift 2;;
    --yes|-y) YES=1; shift;;
    *) echo "unknown option: $1"; exit 1;;
  esac
done

say()  { printf '\n\033[1;36m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m!!\033[0m %s\n' "$*"; }
die()  { printf '\033[1;31mxx\033[0m %s\n' "$*"; exit 1; }
SUDO=""; if [ "$(id -u)" != 0 ]; then command -v sudo >/dev/null || die "Run as root or install sudo."; SUDO="sudo"; fi
TTY=""; if [ "$YES" = 0 ] && [ -r /dev/tty ] && [ -w /dev/tty ]; then TTY=/dev/tty; fi
ask() { # prompt var [secret]
  [ -n "$TTY" ] || return 1
  if [ "${3:-}" = secret ]; then printf '%s' "$1" > "$TTY"; IFS= read -rs REPLY < "$TTY"; printf '\n' > "$TTY"
  else printf '%s' "$1" > "$TTY"; IFS= read -r REPLY < "$TTY"; fi
  printf -v "$2" '%s' "$REPLY"
}
rand() { head -c 48 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c "${1:-40}"; }

# ---------- 1. Docker ----------
say "Checking Docker"
if ! command -v docker >/dev/null; then
  command -v curl >/dev/null || { $SUDO apt-get update -qq && $SUDO apt-get install -y -qq curl ca-certificates; }
  curl -fsSL https://get.docker.com | $SUDO sh
fi
# Run docker as root when not root: .env is root-only (600) and compose must read it.
DOCKER="${SUDO:+$SUDO }docker"
$DOCKER compose version >/dev/null 2>&1 || die "Docker Compose v2 is missing. Install the docker-compose-plugin package and run this again."
command -v git >/dev/null || { $SUDO apt-get update -qq && $SUDO apt-get install -y -qq git; }

# ---------- 2. Code ----------
say "Getting Teknik into $DIR"
if [ -d "$DIR/.git" ]; then
  $SUDO git -C "$DIR" fetch -q --depth 1 origin "$BRANCH"
  $SUDO git -C "$DIR" reset -q --hard "origin/$BRANCH"
else
  $SUDO mkdir -p "$(dirname "$DIR")"
  $SUDO git clone -q --depth 1 --branch "$BRANCH" "$REPO" "$DIR"
fi
cd "$DIR"
FIRST=0; [ -f .env ] || FIRST=1

# ---------- 3. Settings (.env), first run only ----------
if [ "$FIRST" = 1 ]; then
  say "Setting up"
  if [ -z "$DOMAIN" ] && [ "$NO_DOMAIN" = 0 ]; then
    ask "Domain for Teknik, e.g. ai.example.com (leave empty to use this server's IP): " DOMAIN || true
  fi
  while [ -z "$PASSWORD" ] || [ "${#PASSWORD}" -lt 10 ]; do
    [ -n "$PASSWORD" ] && warn "Use at least 10 characters."
    ask "Choose a web app password (10+ characters): " PASSWORD secret || die "No password given. Pass --password or set TEKNIK_ADMIN_PASSWORD."
  done
  if [ -n "$DOMAIN" ]; then
    DOMAIN="${DOMAIN#http://}"; DOMAIN="${DOMAIN#https://}"; DOMAIN="${DOMAIN%%/*}"
    PUBLIC_URL="https://$DOMAIN"; BIND=127.0.0.1; PROFILES=https
    ME="$(curl -fsS4 --max-time 5 https://ifconfig.me 2>/dev/null || true)"
    THEM="$(getent ahostsv4 "$DOMAIN" 2>/dev/null | awk 'NR==1{print $1}')"
    if [ -n "$ME" ] && [ "$ME" != "$THEM" ]; then warn "$DOMAIN points to ${THEM:-nothing}, this server is $ME. HTTPS will work once DNS points here."; fi
  else
    IP="$(curl -fsS4 --max-time 5 https://ifconfig.me 2>/dev/null || hostname -I | awk '{print $1}')"
    PUBLIC_URL="http://$IP:$PORT"; BIND=0.0.0.0; PROFILES=""
    warn "No domain: Teknik will use plain http at $PUBLIC_URL. Add a domain later for HTTPS (see docs/self-host.md)."
  fi
  [ -n "$BIND_OPT" ] && BIND="$BIND_OPT"
  umask 077
  $SUDO tee .env >/dev/null <<EOF
# Teknik self-host settings (written by install/self-host.sh). Keep this file private.
TEKNIK_PUBLIC_URL=$PUBLIC_URL
TEKNIK_DOMAIN=${DOMAIN}
TEKNIK_BIND=$BIND
TEKNIK_HOST_PORT=$PORT
COMPOSE_PROFILES=$PROFILES
POSTGRES_PASSWORD=$(rand 40)
TEKNIK_SECRET_KEY=$(rand 48)
SEARXNG_SECRET=$(rand 48)
TEKNIK_DIRECT_BACKENDS=[]
EOF
  umask 022
  $SUDO chmod 600 .env
fi
PUBLIC_URL="$($SUDO grep '^TEKNIK_PUBLIC_URL=' .env | cut -d= -f2-)"

# ---------- 4. Start ----------
say "Building and starting (first run takes a few minutes)"
$DOCKER compose pull -q --ignore-buildable db searxng 2>/dev/null || $DOCKER compose pull -q db searxng || true
$DOCKER compose up -d --build --remove-orphans
say "Waiting for Teknik Core"
for i in $(seq 1 90); do
  if $DOCKER compose exec -T core node -e "fetch('http://127.0.0.1:3420/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" 2>/dev/null; then break; fi
  [ "$i" = 90 ] && { $DOCKER compose logs --tail 50 core; die "Core did not start. The log is above."; }
  sleep 2
done

# ---------- 5. First-run accounts ----------
if [ "$FIRST" = 1 ]; then
  printf '%s\n' "$PASSWORD" | $DOCKER compose exec -T core node bin/teknik.js password set >/dev/null
  KEY="$($DOCKER compose exec -T core node bin/teknik.js key create first-key | tail -1)"
  NODE_TOKEN="$($DOCKER compose exec -T core node bin/teknik.js node-token create my-computer | tail -1)"
  say "Teknik is running at $PUBLIC_URL"
  cat <<EOF

  Web app:     $PUBLIC_URL   (sign in with the password you chose)
  API key:     $KEY
               (for Teknik for Chrome, Teknik Code and any OpenAI-compatible tool: base URL $PUBLIC_URL/v1)
  Node token:  $NODE_TOKEN

  Connect a PC with a GPU (Linux, AMD or NVIDIA) to run models at home:
    curl -fsSL $PUBLIC_URL/install/node.sh | bash -s -- --token $NODE_TOKEN

  No GPU? Add a cloud or local AI provider: see docs/self-host.md ("Use an API key instead of a GPU").

  These keys are shown once. Make more any time:
    cd $DIR && docker compose exec core node bin/teknik.js key create <name>
EOF
else
  say "Upgraded. Teknik is running at $PUBLIC_URL"
  echo "  Version: $(git -C "$DIR" log -1 --format='%h %s' 2>/dev/null)"
fi
