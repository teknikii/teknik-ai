#!/usr/bin/env bash
# Teknik health check. Run from root's cron every 5 minutes:
#   */5 * * * * root /usr/local/sbin/teknik-health.sh >/dev/null 2>&1
# Writes data/health/status.json (read by GET /api/admin/health, owner/admin only) and logs to the
# journal with tag teknik-health: one line per run at info, and at err/notice only when a check
# changes state (no repeat spam). No ntfy: that topic is retired for new alerts.
set -uo pipefail
APP=/srv/apps/teknik-ai
OUT_DIR=${TEKNIK_HEALTH_DIR:-$APP/data/health}
OUT=$OUT_DIR/status.json
BACKUPS=/srv/backups/teknik-ai
DOMAINS=${TEKNIK_HEALTH_DOMAINS:-"ai.teknik.sh chat.teknik.sh teknik.sh cloud.teknik.sh"}
CERT_WARN_DAYS=14; DISK_WARN_PCT=90; BACKUP_MAX_HOURS=8
mkdir -p "$OUT_DIR"

checks=()   # name|ok|detail
add() { checks+=("$1|$2|${3//|//}"); }

for svc in teknik-ai teknik-site teknik-cloud; do
  st=$(systemctl is-active "$svc" 2>/dev/null); [ "$st" = active ] && add "$svc" true "active" || add "$svc" false "$st"
done
code=$(curl -s -o /dev/null -m 5 -w '%{http_code}' http://127.0.0.1:3420/health); [ "$code" = 200 ] && add core-http true "200" || add core-http false "http $code"
code=$(curl -s -o /dev/null -m 5 -w '%{http_code}' http://127.0.0.1:3410/); [ "$code" = 200 ] && add site-http true "200" || add site-http false "http $code"
code=$(curl -s -o /dev/null -m 5 -w '%{http_code}' http://127.0.0.1:3430/health); [ "$code" = 200 ] && add cloud-http true "200" || add cloud-http false "http $code"
st=$(docker inspect -f '{{.State.Status}}' teknik-searxng 2>/dev/null || echo missing); [ "$st" = running ] && add searxng true running || add searxng false "$st"
if pg_isready -q -h 127.0.0.1 -p 5432; then add postgres true ready; else add postgres false "not ready"; fi
for d in $DOMAINS; do
  end=$(echo | timeout 8 openssl s_client -servername "$d" -connect "$d:443" 2>/dev/null | openssl x509 -noout -enddate 2>/dev/null | cut -d= -f2)
  if [ -z "$end" ]; then add "tls:$d" false "no certificate read"; continue; fi
  days=$(( ( $(date -d "$end" +%s) - $(date +%s) ) / 86400 ))
  [ "$days" -ge "$CERT_WARN_DAYS" ] && add "tls:$d" true "$days days left" || add "tls:$d" false "expires in $days days"
done
pct=$(df -P / | awk 'NR==2 {gsub("%","",$5); print $5}'); [ "$pct" -lt "$DISK_WARN_PCT" ] && add disk true "${pct}% used" || add disk false "${pct}% used"
last=$(ls -1t "$BACKUPS"/db-*.sql.gz 2>/dev/null | head -1)
if [ -z "$last" ]; then add backup false "no backup found"; else
  age=$(( ( $(date +%s) - $(stat -c %Y "$last") ) / 3600 ))
  [ "$age" -le "$BACKUP_MAX_HOURS" ] && add backup true "${age}h old" || add backup false "last backup ${age}h old"
fi

# Build JSON (no jq dependency) and compare with the previous run to log state changes only.
prev=""; [ -f "$OUT" ] && prev=$(cat "$OUT")
ok_all=true; json_checks=""
for c in "${checks[@]}"; do
  IFS='|' read -r name ok detail <<<"$c"
  [ "$ok" = true ] || ok_all=false
  was=$(printf '%s' "$prev" | grep -o "\"$name\":{\"ok\":[a-z]*" | grep -o '[a-z]*$')
  if [ -n "$was" ] && [ "$was" != "$ok" ]; then
    if [ "$ok" = true ]; then logger -t teknik-health -p user.notice "RECOVERED $name: $detail"; else logger -t teknik-health -p user.err "FAILING $name: $detail"; fi
  elif [ -z "$was" ] && [ "$ok" != true ]; then logger -t teknik-health -p user.err "FAILING $name: $detail"; fi
  detail_json=$(printf '%s' "$detail" | sed 's/\\/\\\\/g; s/"/\\"/g')
  json_checks+="${json_checks:+,}\"$name\":{\"ok\":$ok,\"detail\":\"$detail_json\"}"
done
tmp=$(mktemp "$OUT_DIR/.status.XXXXXX")
printf '{"checked_at":"%s","ok":%s,"checks":{%s}}\n' "$(date -u +%FT%TZ)" "$ok_all" "$json_checks" > "$tmp"
chmod 644 "$tmp"; mv "$tmp" "$OUT"
chown ubuntu:ubuntu "$OUT" "$OUT_DIR" 2>/dev/null || true
logger -t teknik-health -p user.info "ok=$ok_all"
$ok_all
