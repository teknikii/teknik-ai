'use strict';
// App settings in <data>/settings.json (written atomically, mode 600: it holds the node token and endpoint key).
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

function defaults() {
  return {
    mode: null, // null = first run, 'local' = this computer is the Core, 'attach' = GPU for a server Core
    defaultModel: null, roles: {}, tuning: {},
    engine: { autoStart: true, backend: null },
    endpoint: { enabled: true, lan: false, requireKey: false, port: 47322, key: `tke_${crypto.randomBytes(18).toString('base64url')}` },
    core: { port: 47320, lan: false, publicUrl: null }, // publicUrl: the user's own address from outside (VPN, tunnel, proxy)
    updates: { auto: true }, // the app checks for a new version (it always asks before installing)
    swapPort: 47321,
    attach: { core: null, token: null, name: os.hostname() },
    localNodeToken: null,
    autostartAsked: false,
  };
}

function createSettings(dataDir) {
  const file = path.join(dataDir, 'settings.json');
  fs.mkdirSync(dataDir, { recursive: true });
  let cur = defaults();
  if (fs.existsSync(file)) {
    try {
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      const d = defaults();
      cur = { ...d, ...saved, engine: { ...d.engine, ...saved.engine }, endpoint: { ...d.endpoint, ...saved.endpoint }, core: { ...d.core, ...saved.core }, updates: { ...d.updates, ...saved.updates }, attach: { ...d.attach, ...saved.attach } };
    } catch { /* corrupt file: start fresh, keep a copy */ fs.copyFileSync(file, `${file}.bad`); }
  }
  const save = () => { const tmp = `${file}.tmp`; fs.writeFileSync(tmp, JSON.stringify(cur, null, 2), { mode: 0o600 }); fs.renameSync(tmp, file); };
  save();
  return {
    get: () => cur,
    patch(p) { cur = { ...cur, ...p }; save(); return cur; },
    file,
  };
}

module.exports = { createSettings, defaults };
