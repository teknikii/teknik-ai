'use strict';
// Shared by the engine-lifecycle tests: an installed-looking Engine tree (teknik-engine/ with engine/ and
// hf-models/ like install.sh makes it) and a PATH shim for systemctl that really (re)starts that Engine from a
// pidfile, so an update's restart and reconnect happen for real. Never pkill: the shim kills one pid.
const fs = require('fs');
const path = require('path');

const repo = path.join(__dirname, '..');

function buildTree(dir, version, { old = false } = {}) {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(path.join(dir, 'engine'), { recursive: true }); fs.mkdirSync(path.join(dir, 'hf-models'));
  fs.copyFileSync(path.join(repo, 'node', 'teknik-engine.js'), path.join(dir, 'teknik-engine.js'));
  const pkg = JSON.parse(fs.readFileSync(path.join(repo, 'node', 'package.json'), 'utf8'));
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ ...pkg, version }, null, 2));
  for (const f of fs.readdirSync(path.join(repo, 'node', 'engine')).filter((n) => n.endsWith('.js'))) fs.copyFileSync(path.join(repo, 'node', 'engine', f), path.join(dir, 'engine', f));
  for (const f of fs.readdirSync(path.join(repo, 'packages', 'hf-models')).filter((n) => n.endsWith('.js'))) fs.copyFileSync(path.join(repo, 'packages', 'hf-models', f), path.join(dir, 'hf-models', f));
  // Shipped next to the engine files (as the manifest installs them): the terminal UI and the shared action list.
  fs.copyFileSync(path.join(repo, 'packages', 'tui', 'index.js'), path.join(dir, 'engine', 'tui.js'));
  fs.copyFileSync(path.join(repo, 'packages', 'core-ops', 'index.js'), path.join(dir, 'engine', 'core-ops.js'));
  fs.copyFileSync(path.join(repo, 'packages', 'core-ops', 'client.js'), path.join(dir, 'engine', 'core-client.js'));
  // An Engine from before the lifecycle work: no lifecycle ops (so no engine.update).
  if (old) fs.writeFileSync(path.join(dir, 'engine', 'lifecycle.js'), "'use strict';\nmodule.exports = { setLink() {} };\n");
  fs.symlinkSync(path.join(repo, 'node_modules'), path.join(dir, 'node_modules'));
  return dir;
}

// systemctl shim: records every call; start/stop/restart of teknik-core.service (or the old teknik-engine.service) run it in TK_SHIM_DIR.
function writeShim(shimDir, { vulkan = null, bwrapError = null } = {}) {
  fs.mkdirSync(shimDir, { recursive: true });
  fs.writeFileSync(path.join(shimDir, 'systemctl'), `#!/bin/bash
echo "$@" >> "$TK_SHIM_LOG"
[ "$1" = --user ] && shift
act="$1"; shift; now=0; [ "$1" = --now ] && { now=1; shift; }; unit="$1"
[ "$act" = disable ] && [ $now = 1 ] && act=stop
[ "$act" = enable ] && [ $now = 1 ] && act=start
if [ "$unit" = teknik-core.service ] || [ "$unit" = teknik-engine.service ]; then
  case "$act" in
    stop|restart)
      if [ -f "$TK_SHIM_PID" ]; then
        pid="$(cat "$TK_SHIM_PID")"; kill "$pid" 2>/dev/null
        for i in $(seq 1 50); do kill -0 "$pid" 2>/dev/null || break; sleep 0.1; done
      fi;;
  esac
  case "$act" in
    start|restart) setsid "$TK_SHIM_NODE" "$TK_SHIM_DIR/teknik-engine.js" run >> "$TK_SHIM_OUT" 2>&1 < /dev/null & echo $! > "$TK_SHIM_PID";;
  esac
fi
exit 0
`, { mode: 0o755 });
  if (vulkan !== null) fs.writeFileSync(path.join(shimDir, 'vulkaninfo'), `#!/bin/sh\nprintf '%s\\n' ${vulkan.map((n) => `"    deviceName = ${n}"`).join(' ')}\n`, { mode: 0o755 });
  if (bwrapError !== null) fs.writeFileSync(path.join(shimDir, 'bwrap'), `#!/bin/sh\necho "${bwrapError}" >&2\nexit 1\n`, { mode: 0o755 });
}

function shimEnv({ shimDir, tree, tmp }) {
  return { TK_SHIM_LOG: path.join(tmp, 'systemctl.log'), TK_SHIM_PID: path.join(tmp, 'engine.pid'), TK_SHIM_OUT: path.join(tmp, 'engine.out'),
    TK_SHIM_NODE: process.execPath, TK_SHIM_DIR: tree, PATH: `${shimDir}:${process.env.PATH}` };
}
function stopEngine(tmp) {
  try { process.kill(Number(fs.readFileSync(path.join(tmp, 'engine.pid'), 'utf8')), 'SIGTERM'); } catch { /* already gone */ }
}

module.exports = { buildTree, writeShim, shimEnv, stopEngine, repo };
