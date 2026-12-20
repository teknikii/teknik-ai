'use strict';
// Loads the shared provider layer (packages/providers, an ES module) from CommonJS. In the repo it sits next to this
// package; an installed copy carries it as vendor/providers/index.js.
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');

const CANDIDATES = [path.join(__dirname, '..', 'providers', 'index.js'), path.join(__dirname, 'vendor', 'providers', 'index.js')];

let cached = null;
async function loadProviders() {
  if (cached) return cached;
  const file = CANDIDATES.find((f) => fs.existsSync(f));
  if (!file) throw new Error('The provider list is missing from this install of teknik. Reinstall it, or run it from a Teknik checkout.');
  cached = await import(pathToFileURL(file).href);
  return cached;
}

module.exports = { loadProviders, CANDIDATES };
