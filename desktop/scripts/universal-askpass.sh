#!/bin/sh
# macOS universal builds: `tauri build --target universal-apple-darwin` joins only the main binary with lipo, but the
# bundle also carries teknik-askpass (src/bin/teknik-askpass.rs, the SSH_ASKPASS program of remote folders). Run as
# the build's beforeBundleCommand (apps.yml): join the two teknik-askpass builds into the universal folder.
set -eu
T="$(cd "$(dirname "$0")/../src-tauri/target" && pwd)"
mkdir -p "$T/universal-apple-darwin/release"
lipo -create -output "$T/universal-apple-darwin/release/teknik-askpass" \
  "$T/aarch64-apple-darwin/release/teknik-askpass" "$T/x86_64-apple-darwin/release/teknik-askpass"
lipo -info "$T/universal-apple-darwin/release/teknik-askpass"
