#!/usr/bin/env bash
# An Android build in CI (apps.yml), tried once more only when a download failed. Gradle fetches its own plugins and
# libraries from Maven Central, Google and the Gradle Plugin Portal at the start of every build; a server that
# hiccups there failed whole release runs. A real build error (Rust, Kotlin, a missing file) is never retried.
# Every failure prints GitHub annotations (readable without signing in): a warning for the download that failed
# and is tried again, an error with the build's own lines when it fails for good.
# Usage: android-build-retry.sh <log file> <annotation title> -- <command...>
set -uo pipefail
LOG="$1"; TITLE="$2"; shift 2
[ "${1:-}" = "--" ] && shift

# Why a download failed, when the log says (a version that does not exist fails the same way twice, and quickly).
DOWNLOAD='Could not (GET|HEAD|download) |Could not get resource|Skipped due to earlier error|Received status code (408|425|429|5[0-9][0-9])|Read timed out|[Cc]onnect(ion)? timed out|Connection reset|Remote host terminated the handshake|Premature end of Content-Length|Unable to tunnel through proxy|No route to host|Temporary failure in name resolution|UnknownHostException|SocketTimeoutException|SSLHandshakeException'
# Gradle names the artifact first ("Could not resolve ...") and the reason a few lines further down.
RESOLVE='Could not resolve (all|[a-z0-9_.-]+:[a-z0-9_.-]+:)'

annotate() { # <level> <title>
  { grep -E -A6 '(^error(\[E[0-9]+\])?:|^e: |FAILURE:|What went wrong|npm ERR!)' "$LOG" | head -120
    grep -E "$RESOLVE|$DOWNLOAD" "$LOG" | sort -u | head -20
  } | awk '{ printf "%s%%0A", $0 }' | sed "s/^/::$1 title=$2::/"
  echo
}

for attempt in 1 2; do
  "$@" 2>&1 | tee "$LOG"
  code=${PIPESTATUS[0]}
  [ "$code" -eq 0 ] && exit 0
  if [ "$attempt" -eq 1 ] && grep -qE "$RESOLVE|$DOWNLOAD" "$LOG"; then
    annotate warning "$TITLE: a download failed, trying once more"
    cp "$LOG" "$LOG.first"
    sleep "${RETRY_WAIT:-30}"
    continue
  fi
  annotate error "$TITLE"
  exit "$code"
done
