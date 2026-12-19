#!/usr/bin/env node
'use strict';
// Finishes an Engine update from OUTSIDE the Engine's own service (systemd kills everything in a service's
// cgroup on restart, so this runs as its own transient unit, or detached when there is no systemd).
// Node built-ins only: it must keep working even if the new Engine files are broken.
//
//   finalize.js --dir <install> --prev <install.prev> --state <update-state.json> [--unit teknik-core.service]
//               [--old-unit teknik-engine.service]   (switch a computer from the old unit name to the new one)
//               [--timeout 60] [--delay 1500]
//
// 1. restart the Engine service, 2. wait until the new Engine writes phase "healthy" to the state file (it does
// that once it has reconnected to Teknik Core), 3. otherwise put the previous version back, restart again and
// record phase "rolled_back" (the old Engine reports it to Core when it reconnects).
const fs = require('fs');
const { execFileSync } = require('child_process');

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const dir = arg('dir'); const prev = arg('prev'); const stateFile = arg('state');
const unit = arg('unit', 'teknik-core.service');
const oldUnit = arg('old-unit', null);
const timeoutS = Number(arg('timeout', 60)); const delayMs = Number(arg('delay', 1500));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function readState() { try { return JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { return {}; } }
function writeState(patch) {
  const next = { ...readState(), ...patch };
  fs.writeFileSync(`${stateFile}.tmp`, JSON.stringify(next, null, 2)); fs.renameSync(`${stateFile}.tmp`, stateFile);
  return next;
}
const sysctl = (...a) => { try { execFileSync('systemctl', ['--user', ...a], { stdio: 'ignore', timeout: 60000 }); return true; } catch { return false; } };
function restart() { return sysctl('restart', unit); }
// Old unit name -> teknik-core.service: stop the old one, start the new one.
function switchUnits() {
  sysctl('daemon-reload');
  sysctl('disable', '--now', oldUnit);
  sysctl('enable', unit);
  return restart();
}
// Rollback of a rename: back to the old unit (the old version uses the old name).
function switchBack() {
  sysctl('disable', '--now', unit);
  sysctl('enable', oldUnit);
  return sysctl('restart', oldUnit);
}

async function main() {
  if (!dir || !prev || !stateFile) { console.error('usage: finalize.js --dir D --prev P --state S'); process.exit(2); }
  await sleep(delayMs); // let the old version send its "restarting" answer first
  if (!(oldUnit ? switchUnits() : restart())) writeState({ note: 'could not restart the Teknik Core service; restart it by hand' });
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
    writeState({ phase: 'rolled_back', error: `the new version did not reconnect to Teknik Core within ${timeoutS} s, so the previous version was put back`, finished_at: new Date().toISOString() });
  } catch (e) {
    writeState({ phase: 'failed', error: `rollback failed: ${e.message}`, finished_at: new Date().toISOString() });
  }
  if (oldUnit) switchBack(); else restart();
}

main().catch((e) => { try { writeState({ phase: 'failed', error: e.message }); } catch { /* nothing left */ } process.exit(1); });
