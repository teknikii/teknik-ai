#!/usr/bin/env node
'use strict';
// Finishes an Engine update from OUTSIDE the Engine's own service (systemd kills everything in a service's
// cgroup on restart, so this runs as its own transient unit, or detached when there is no systemd).
// Node built-ins only: it must keep working even if the new Engine files are broken.
//
//   finalize.js --dir <install> --prev <install.prev> --state <update-state.json> [--unit teknik-engine.service]
//               [--timeout 60] [--delay 1500]
//
// 1. restart the Engine service, 2. wait until the new Engine writes phase "healthy" to the state file (it does
// that once it has reconnected to Teknik Core), 3. otherwise put the previous version back, restart again and
// record phase "rolled_back" (the old Engine reports it to Core when it reconnects).
const fs = require('fs');
const { execFileSync } = require('child_process');

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const dir = arg('dir'); const prev = arg('prev'); const stateFile = arg('state');
const unit = arg('unit', 'teknik-engine.service');
const timeoutS = Number(arg('timeout', 60)); const delayMs = Number(arg('delay', 1500));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function readState() { try { return JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { return {}; } }
function writeState(patch) {
  const next = { ...readState(), ...patch };
  fs.writeFileSync(`${stateFile}.tmp`, JSON.stringify(next, null, 2)); fs.renameSync(`${stateFile}.tmp`, stateFile);
  return next;
}
function restart() {
  try { execFileSync('systemctl', ['--user', 'restart', unit], { stdio: 'ignore', timeout: 60000 }); return true; } catch { return false; }
}

async function main() {
  if (!dir || !prev || !stateFile) { console.error('usage: finalize.js --dir D --prev P --state S'); process.exit(2); }
  await sleep(delayMs); // let the old Engine send its "restarting" answer first
  if (!restart()) writeState({ note: 'could not restart the Engine service; restart it by hand' });
  const until = Date.now() + timeoutS * 1000;
  while (Date.now() < until) {
    const s = readState();
    if (s.phase === 'healthy' || s.phase === 'done') return;
    await sleep(1000);
  }
  // Not healthy in time: put the previous version back.
  try {
    if (fs.existsSync(prev)) {
      const failed = `${dir}.failed`;
      fs.rmSync(failed, { recursive: true, force: true });
      if (fs.existsSync(dir)) fs.renameSync(dir, failed);
      fs.renameSync(prev, dir);
    }
    writeState({ phase: 'rolled_back', error: `the new Engine did not reconnect to Teknik Core within ${timeoutS} s, so the previous version was put back`, finished_at: new Date().toISOString() });
  } catch (e) {
    writeState({ phase: 'failed', error: `rollback failed: ${e.message}`, finished_at: new Date().toISOString() });
  }
  restart();
}

main().catch((e) => { try { writeState({ phase: 'failed', error: e.message }); } catch { /* nothing left */ } process.exit(1); });
