'use strict';
// Folders where Teknik looks for models already on this computer, so nothing is downloaded twice:
//  - the headless installer's folder (~/.local/share/teknik/models, or $TEKNIK_HOME/models)
//  - the Teknik Core desktop app's folder (its app data dir + /models, per platform)
//  - folders the user added (Settings > Models folder), like /mnt/Storage2TB/models
// Only folders that exist are returned.
const fs = require('fs');
const os = require('os');
const path = require('path');

function appDataDirs() {
  const home = os.homedir(); const id = 'sh.teknik.core';
  if (process.platform === 'darwin') return [path.join(home, 'Library', 'Application Support', id)];
  if (process.platform === 'win32') return [path.join(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), id)];
  return [path.join(process.env.XDG_DATA_HOME || path.join(home, '.local', 'share'), id)];
}

function knownFolders({ extra = [], exclude = [] } = {}) {
  const home = os.homedir();
  // Tests (and anyone who wants only their own folders) can turn the shared folders off.
  const shared = process.env.TEKNIK_NO_SHARED_FOLDERS === '1' ? [] : null;
  const list = shared || [
    process.env.TEKNIK_MODELS_DIR,
    path.join(process.env.TEKNIK_HOME || path.join(home, '.local', 'share', 'teknik'), 'models'),
    ...appDataDirs().map((d) => path.join(d, 'models')),
    path.join(home, '.teknik-core', 'models'),
  ];
  list.push(...extra);
  const out = list.filter(Boolean).map((d) => path.resolve(d.startsWith('~') ? path.join(home, d.slice(1)) : d));
  const ex = new Set(exclude.map((d) => path.resolve(d)));
  const seen = new Set();
  return out.filter((d) => { if (seen.has(d) || ex.has(d)) return false; seen.add(d); try { return fs.statSync(d).isDirectory(); } catch { return false; } });
}

module.exports = { knownFolders, appDataDirs };
