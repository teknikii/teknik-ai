#!/usr/bin/env bash
# Android smoke test (apps.yml, job android-smoke): installs the APK on a running emulator, starts Teknik and checks
# that the page really draws, in the dark and light themes, after a theme change while it runs and after a
# fold-like resize (wm size). Each scenario writes its evidence to <out>/<scenario>/: a screenshot analysis
# (shot.txt), the accessibility tree (ui.xml, what the WebView exposes), the top activity's views (top.txt) and the
# log lines of the app, the WebView and Tauri (log.txt). desktop/scripts/android-smoke-report.mjs turns them into
# annotations and decides pass or fail.
# Usage: android-smoke.sh <apk> <out dir>
set -uo pipefail
APK="$1"
OUT="$2"
PKG=sh.teknik.app
mkdir -p "$OUT"

# Unfold and fold: the emulator's own posture change on a foldable device profile (the screen size changes), else a
# resize to an unfolded inner screen and back.
screen() { adb shell wm size | tr -d '\r' | tail -1; }
emu_posture() { local was; was="$(screen)"; adb emu "$1" > /dev/null 2>&1 || return 1; sleep 3; [ "$(screen)" != "$was" ]; }
unfold() { if emu_posture unfold; then echo "emu, $(screen)"; else adb shell wm size 2208x1840; echo "wm, $(screen)"; fi; }
fold() { if emu_posture fold; then echo "emu, $(screen)"; else adb shell wm size reset; echo "wm, $(screen)"; fi; }

adb wait-for-device
adb shell settings put global window_animation_scale 0 || true
adb shell settings put global transition_animation_scale 0 || true
adb shell settings put global animator_duration_scale 0 || true
# No crash or "isn't responding" dialogs over the app: a slow emulator often shows one at start, which would hide
# the page from the checks. A real ANR still shows in the log (anr.txt, reported as a warning); a crash still kills
# the process (pid none, reported as broken).
adb shell settings put global hide_error_dialogs 1 || true
adb shell getprop ro.build.version.release > "$OUT/android.txt"
adb shell dumpsys package com.google.android.webview | grep -m1 versionName >> "$OUT/android.txt" || true
adb shell wm size >> "$OUT/android.txt" || true
adb shell wm density >> "$OUT/android.txt" || true
echo "start folded: $(fold)" >> "$OUT/android.txt" # the cover screen on a foldable profile
adb install -r -g "$APK" > "$OUT/install.txt" 2>&1 || { cat "$OUT/install.txt"; exit 1; }
ACT="$(adb shell cmd package resolve-activity --brief "$PKG" | tail -1 | tr -d '\r')"
echo "launcher activity: $ACT" >> "$OUT/android.txt"

capture() { # <scenario>
  local d="$OUT/$1"
  mkdir -p "$d"
  # A slow emulator may still be drawing: wait up to 90 s for the page's text (error dialogs are hidden, see the top).
  local tries=0
  while [ $tries -lt 9 ]; do
    adb shell uiautomator dump /sdcard/ui.xml > /dev/null 2>&1 || true
    adb exec-out cat /sdcard/ui.xml > "$d/poll.xml" 2>/dev/null || true
    if grep -q 'android.webkit.WebView' "$d/poll.xml" && [ "$(grep -o 'text="[^"]' "$d/poll.xml" | wc -l)" -ge 3 ]; then break; fi
    tries=$((tries + 1)); sleep 10
  done
  rm -f "$d/poll.xml"
  adb logcat -d -v brief | grep -E "ANR in $PKG" > "$d/anr.txt" 2>/dev/null || true
  # A foldable has two screens: take each (screencap -d) and analyse the one the size of the screen in use.
  local ids id want
  ids="$(adb shell dumpsys SurfaceFlinger --display-id 2>/dev/null | tr -d '\r' | sed -n 's/^Display \([0-9][0-9]*\) .*/\1/p')"
  want="$(screen | sed 's/.*: //')"
  # The page text can be there before a busy emulator paints it (seen: 273 skipped frames, all-black capture while
  # the WebView already listed 36 texts). Take the picture again, 10 s apart, while it is still almost all black.
  # The real black-screen bug never gets here with page text, so this cannot hide it.
  local shots=0 blk
  while :; do
    rm -f "$d"/screen-*.raw
    for id in ${ids:-default}; do
      if [ "$id" = default ]; then adb exec-out screencap > "$d/screen-default.raw" 2>/dev/null || true
      else adb exec-out screencap -d "$id" > "$d/screen-$id.raw" 2>/dev/null || true; fi
    done
    python3 "$(dirname "$0")/android-smoke-shot.py" --want "$want" "$d"/screen-*.raw > "$d/shot.txt" 2>&1 || true
    rm -f "$d"/screen-*.raw
    shots=$((shots + 1))
    blk="$(sed -n 's/^black_below_status=//p' "$d/shot.txt")"
    if [ $shots -ge 5 ] || [ -z "$blk" ] || ! awk -v b="$blk" 'BEGIN { exit !(b > 0.9) }'; then break; fi
    sleep 10
  done
  echo "pictures=$shots" >> "$d/shot.txt"
  id="$(sed -n 's/^display=//p' "$d/shot.txt")"
  if [ -n "$id" ] && [ "$id" != default ]; then adb exec-out screencap -d "$id" -p > "$d/screen.png" 2>/dev/null || true
  else adb exec-out screencap -p > "$d/screen.png" 2>/dev/null || true; fi
  # The first dump in a new process turns accessibility on, and the WebView builds its tree only then: dump twice.
  adb shell uiautomator dump /sdcard/ui.xml > /dev/null 2>&1 || true
  sleep 4
  adb shell rm -f /sdcard/ui.xml
  adb shell uiautomator dump /sdcard/ui.xml > "$d/ui-dump.txt" 2>&1 || true
  adb exec-out cat /sdcard/ui.xml > "$d/ui.xml" 2>/dev/null || true
  adb shell dumpsys activity top > "$d/top.txt" 2>&1 || true
  local pid
  pid="$(adb shell pidof "$PKG" | tr -d '\r')"
  echo "pid: ${pid:-none}" > "$d/pid.txt"
  # Why the process last ended, as Android recorded it (crash, ANR, low memory, killed by the system...).
  adb shell dumpsys activity exit-info "$PKG" 2>/dev/null | tr -d '\r' | grep -E "ApplicationExitInfo|reason=|description=|importance=|timestamp=" | head -24 > "$d/exit.txt" || true
  adb logcat -d -v brief > "$d/logcat-all.txt" 2>&1 || true
  grep -E "chromium|Console|Tauri|AndroidRuntime|WebView|RustStdoutStderr|wry|$PKG|FATAL|lowmemorykiller|ActivityManager.*(Kill|died|teknik)|libc  |DEBUG   :|cr_|ActivityTaskManager.*teknik" "$d/logcat-all.txt" \
    | grep -vE "^./(GnssHAL|Gnss|cmd|BluetoothAdapter)" > "$d/log.txt" || true
  if [ -n "$pid" ]; then grep -E "\( *$pid\)" "$d/logcat-all.txt" >> "$d/log.txt" || true; fi
}

start_cold() { # <scenario> <night yes|no>
  adb shell am force-stop "$PKG"
  adb shell cmd uimode night "$2" > /dev/null
  sleep 2
  adb logcat -c
  adb shell am start -W -n "$ACT" > "$OUT/start-$1.txt" 2>&1 || true
  sleep 35
  capture "$1"
}

# 1. Cold start in the dark theme (the owner's phone).
start_cold dark-cold yes
# 2. Theme change to light while the app runs (configChanges uiMode: the activity is not recreated).
adb logcat -c
adb shell cmd uimode night no > /dev/null
sleep 8
capture light-live
# 3. Unfolding and folding while it runs (configChanges screenSize etc.): the emulator's own fold and unfold on a
# foldable device profile, else a resize to an unfolded inner screen and back.
adb logcat -c
echo "unfold: $(unfold)" >> "$OUT/android.txt"
sleep 8
capture unfolded-live
echo "fold: $(fold)" >> "$OUT/android.txt"
sleep 8
capture folded-live
# 4. Cold start in the light theme, and unfolded.
start_cold light-cold no
unfold > /dev/null
start_cold unfolded-cold yes
fold > /dev/null
adb shell cmd uimode night no > /dev/null
# 5. Teknik Core on the phone (contracts section 47): the smoke build (-PteknikSmoke=true) started with the extra
# sh.teknik.app.SMOKE=core does what "On this phone" does: starts Teknik Core in its own process (:core), sets it up
# for this phone and opens its chats. It passes when the runtime says ready and the page is Teknik Core's own
# (http://127.0.0.1:<port>/), signed in (GET /api/me answers 200). The x86_64 build has Node and Core, no model server.
core_ready() {
  local d="$OUT/core-ready"
  mkdir -p "$d"
  adb shell am force-stop "$PKG"
  adb shell cmd uimode night yes > /dev/null
  sleep 2
  adb logcat -c
  adb shell am start -W -n "$ACT" --es sh.teknik.app.SMOKE core > "$OUT/start-core-ready.txt" 2>&1 || true
  # The first start unpacks Teknik Core and sets up its database: up to 5 minutes on a slow emulator. The service's
  # own lines only ("state: ..."); the page's steps are "page: ..." under the same tag.
  local t=0 st=""
  while [ $t -lt 60 ]; do
    st="$(adb logcat -d -s TeknikCore:I 2>/dev/null | tr -d '\r' | grep -v 'page: ' | grep -o 'state: [a-z][a-z]*' | tail -1)"
    case "$st" in "state: ready"|"state: failed"|"state: off") break ;; esac
    t=$((t + 1)); sleep 5
  done
  echo "${st:-state: none} after $((t * 5)) s" > "$d/core-state.txt"
  # The runtime's control address (the "ready" line; never the token): the probe checks the page can reach it.
  local ctl
  ctl="$(adb logcat -d -s TeknikCore:I 2>/dev/null | tr -d '\r' | grep -o '"control":"http://127\.0\.0\.1:[0-9]*"' | tail -1 | sed 's/.*"\(http[^"]*\)"/\1/')"
  echo "${ctl:-none}" > "$d/core-control.txt"
  # The page: through DevTools (the smoke build only), up to 4 minutes for it to reach Teknik Core's signed-in page
  # (setting up its database the first time takes a while on an emulator).
  local pid tries=0
  pid="$(adb shell pidof "$PKG" | tr -d '\r' | awk '{ print $1 }')"
  echo "${pid:-none}" > "$d/core-app-pid.txt"
  adb shell ps -A -o PID,NAME 2>/dev/null | tr -d '\r' | grep -E "$PKG(:core)?$" > "$d/core-processes.txt" || true
  if [ -n "$pid" ]; then
    adb forward tcp:9333 "localabstract:webview_devtools_remote_$pid" > /dev/null 2>&1 || true
    while [ $tries -lt 24 ]; do
      node --experimental-websocket "$(dirname "$0")/android-smoke-page.mjs" http://127.0.0.1:9333 "$ctl" > "$d/page.json" 2> "$d/page-err.txt" || true
      grep -q '"ok":true' "$d/page.json" && break
      tries=$((tries + 1)); sleep 10
    done
    adb forward --remove tcp:9333 > /dev/null 2>&1 || true
  fi
  adb shell dumpsys activity services "$PKG" 2>/dev/null | tr -d '\r' | grep -E "ServiceRecord|isForeground|foregroundId|app=" | head -12 > "$d/service.txt" || true
  adb logcat -d -v brief -s TeknikCore:V > "$d/core-log.txt" 2>&1 || true
  # The WebView's own console lines for the app (errors the page logged), when the WebView writes them.
  adb logcat -d -v brief 2>/dev/null | tr -d '\r' | grep -E "chromium.*(CONSOLE|Uncaught)|Console" > "$d/console.txt" || true
  capture core-ready
}
core_ready
adb shell cmd uimode night no > /dev/null
exit 0
