#!/usr/bin/env bash
# Teknik AI backups: Postgres db teknik_ai (pg_dump as postgres, gzip) + uploaded files (data/files).
# Schedule: /etc/cron.d/teknik-ai-backup (every 6 h). Keeps every dump of the last day, then the
# 00:xx dump of each day for 7 days. Restore: see docs/PLAN.md section 3.4.
set -euo pipefail
umask 077
OUT=/srv/backups/teknik-ai
FILES=/srv/apps/teknik-ai/data/files
mkdir -p "$OUT"
STAMP=$(date -u +%Y%m%d-%H%M%S)
sudo -u postgres pg_dump teknik_ai | gzip -9 > "$OUT/db-$STAMP.sql.gz.tmp" && mv "$OUT/db-$STAMP.sql.gz.tmp" "$OUT/db-$STAMP.sql.gz"
# Teknik Cloud (cloud.teknik.sh): accounts + end-to-end encrypted sync items. The encrypted backup blobs under
# /srv/apps/teknik-cloud/data are NOT copied here (up to the 4 GB cap; the disk is tight); they are user backups already.
if sudo -u postgres psql -Atc "select 1 from pg_database where datname='teknik_cloud'" | grep -q 1; then
  sudo -u postgres pg_dump teknik_cloud | gzip -9 > "$OUT/cloud-$STAMP.sql.gz.tmp" && mv "$OUT/cloud-$STAMP.sql.gz.tmp" "$OUT/cloud-$STAMP.sql.gz"
  [ -f /srv/apps/teknik-cloud/cloud.env ] && cp /srv/apps/teknik-cloud/cloud.env "$OUT/cloud-env-$STAMP"
fi
# .env holds TEKNIK_SECRET_KEY: without it saved provider keys cannot be decrypted
tar -C /srv/apps/teknik-ai -czf "$OUT/secrets-$STAMP.tar.gz" .env secrets
if [ -d "$FILES" ]; then tar -C "$(dirname "$FILES")" -czf "$OUT/files-$STAMP.tar.gz.tmp" files && mv "$OUT/files-$STAMP.tar.gz.tmp" "$OUT/files-$STAMP.tar.gz"; fi
# prune: older than 1 day keep only the midnight run; older than 7 days delete
now=$(date -u +%s)
for f in "$OUT"/db-*.sql.gz "$OUT"/files-*.tar.gz "$OUT"/secrets-*.tar.gz "$OUT"/cloud-*.sql.gz "$OUT"/cloud-env-*; do
  [ -e "$f" ] || continue
  ts=$(basename "$f" | grep -oE '[0-9]{8}-[0-9]{6}') || continue
  t=$(date -u -d "${ts:0:8} ${ts:9:2}:${ts:11:2}:${ts:13:2}" +%s)
  age=$(( now - t ))
  if [ $age -gt $((7*86400)) ]; then rm -f "$f"
  elif [ $age -gt 86400 ] && [ "${ts:9:2}" != "00" ]; then rm -f "$f"; fi
done
echo "$(date -u +%FT%TZ) ok db-$STAMP $(du -sh "$OUT" | cut -f1)"
