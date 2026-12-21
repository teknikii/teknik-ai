'use strict';
// Loads the shared permission modes (packages/permissions, an ES module) from CommonJS: the same list, names and
// OpenCode rules the app, the Core and the Code view use. In the repo it sits next to this package; an installed
// copy carries it as vendor/permissions/index.js.
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const { usage } = require('./errors');

const CANDIDATES = [path.join(__dirname, '..', 'permissions', 'index.js'), path.join(__dirname, 'vendor', 'permissions', 'index.js')];

let cached = null;
async function loadPermissions() {
  if (cached) return cached;
  const file = CANDIDATES.find((f) => fs.existsSync(f));
  if (!file) throw new Error('The permission modes are missing from this install of teknik. Reinstall it, or run it from a Teknik checkout.');
  cached = await import(pathToFileURL(file).href);
  return cached;
}

// A mode from a flag or a slash command (ask, edits, auto, plan, bypass, or an alias such as accept-edits).
async function parseMode(v, what = '--mode') {
  const P = await loadPermissions();
  const m = P.normalizeMode(String(v || ''));
  if (!m) throw usage(`${what} is one of ${P.MODES.join(', ')}.`);
  return m;
}

// "Auto: Does safe steps on its own, asks before risky ones"
async function describe(mode) {
  const P = await loadPermissions();
  const i = P.MODE_INFO[mode] || P.MODE_INFO[P.DEFAULT_MODE];
  return { label: i.label, description: i.description };
}

module.exports = { loadPermissions, parseMode, describe, CANDIDATES };
