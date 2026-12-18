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
loadDotEnv(path.join(ROOT, '.env'));

function loadModels() {
  const file = process.env.TEKNIK_MODELS_FILE || path.join(ROOT, 'models.json');
  if (!fs.existsSync(file)) return require('./default-models.json');
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

module.exports = {
  ROOT,
  host: process.env.TEKNIK_HOST || '127.0.0.1',
  port: Number(process.env.TEKNIK_PORT || 3400),
  databaseUrl: process.env.DATABASE_URL || 'postgres://localhost/teknik_ai',
  publicUrl: (process.env.TEKNIK_PUBLIC_URL || 'https://ai.teknik.sh').replace(/\/$/, ''),
  maxBodyBytes: Number(process.env.TEKNIK_MAX_BODY || 50 * 1024 * 1024),
  // How long to wait for a node to answer before giving up (first byte).
  upstreamTimeoutMs: Number(process.env.TEKNIK_UPSTREAM_TIMEOUT_MS || 10 * 60 * 1000),
  // Direct backends (for example a llama-swap reachable over Tailscale). JSON array of {name,url,apiKey}.
  directBackends: JSON.parse(process.env.TEKNIK_DIRECT_BACKENDS || '[]'),
  models: loadModels(),
};
