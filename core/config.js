'use strict';
// Loads settings from the environment (and an optional .env file next to the project).
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');

function loadDotEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (!m || process.env[m[1]] !== undefined) continue;
    process.env[m[1]] = m[2].replace(/^"(.*)"$/, '$1');
  }
}
// TEKNIK_ENV_FILE moves the settings file (the desktop app keeps it in the user's data folder; the code folder is read-only).
const ENV_FILE = process.env.TEKNIK_ENV_FILE || path.join(ROOT, '.env');
loadDotEnv(ENV_FILE);

function loadModels() {
  const file = process.env.TEKNIK_MODELS_FILE || path.join(ROOT, 'models.json');
  if (!fs.existsSync(file)) return require('./default-models.json');
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

module.exports = {
  ROOT,
  envFile: ENV_FILE,
  host: process.env.TEKNIK_HOST || '127.0.0.1',
  port: Number(process.env.TEKNIK_PORT || 3420),
  databaseUrl: process.env.DATABASE_URL || 'postgres://localhost/teknik_ai',
  // The address people use for this Core. Set TEKNIK_PUBLIC_URL; without it the address comes from each request
  // (see core/public-url.js). Never a default server.
  get publicUrl() { return require('./public-url').current(); },
  get publicUrlConfigured() { return !!require('./public-url').configured(); },
  maxBodyBytes: Number(process.env.TEKNIK_MAX_BODY || 50 * 1024 * 1024),
  // How long to wait for a node to answer before giving up (first byte).
  upstreamTimeoutMs: Number(process.env.TEKNIK_UPSTREAM_TIMEOUT_MS || 10 * 60 * 1000),
  // Direct backends (for example a llama-swap reachable over Tailscale). JSON array of {name,url,apiKey}.
  directBackends: JSON.parse(process.env.TEKNIK_DIRECT_BACKENDS || '[]'),
  models: loadModels(),
};
