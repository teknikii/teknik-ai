'use strict';
// Teknik Cloud settings, all from the environment (or cloud/.env, or CLOUD_ENV_FILE). Every limit is configurable
// because the hosted server is small: the defaults fit a disk with a few GB to spare.
const fs = require('fs');
const path = require('path');

const ROOT = __dirname;

function loadDotEnv(file) {
  if (!file || !fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (!m || process.env[m[1]] !== undefined) continue;
    process.env[m[1]] = m[2].replace(/^"(.*)"$/, '$1');
  }
}

const MB = 1024 * 1024;
const num = (v, d) => { const n = Number(v); return Number.isFinite(n) && n >= 0 ? n : d; };

function fromEnv(env = process.env) {
  return {
    host: env.CLOUD_HOST || '127.0.0.1',
    port: num(env.CLOUD_PORT, 3430),
    databaseUrl: env.CLOUD_DATABASE_URL || 'postgres://localhost/teknik_cloud',
    dataDir: env.CLOUD_DATA_DIR || path.join(ROOT, 'data'),
    // The address apps use for this server. Empty: worked out from each request (Host, and X-Forwarded-Proto from a
    // trusted proxy). Never another server's address.
    publicUrl: String(env.CLOUD_PUBLIC_URL || '').trim().replace(/\/+$/, ''),
    // GET / shows a small built-in page; set CLOUD_HOME_URL to redirect there instead.
    homeUrl: String(env.CLOUD_HOME_URL || '').trim(),
    // Where the built-in page says the source code is (forks can point at their own).
    sourceUrl: String(env.CLOUD_SOURCE_URL || 'https://github.com/teknikii/teknik-ai').trim(),
    quotaBytes: num(env.CLOUD_QUOTA_MB, 100) * MB,          // per account, sync + backups together
    maxUploadBytes: num(env.CLOUD_MAX_UPLOAD_MB, 50) * MB,  // one backup, or one PUT /v1/items body
    maxItemBytes: num(env.CLOUD_MAX_ITEM_KB, 8192) * 1024,  // one encrypted sync item
    globalCapBytes: num(env.CLOUD_GLOBAL_CAP_MB, 4096) * MB, // whole server; past it signups close and uploads get 507
    backupsKeep: Math.max(1, num(env.CLOUD_BACKUPS_KEEP, 7)),
    powBits: num(env.CLOUD_POW_BITS, 16),
    kdfIterations: Math.max(600000, num(env.CLOUD_KDF_ITERATIONS, 600000)),
    signups: (env.CLOUD_SIGNUPS || 'open') !== 'closed',
    idleWarnDays: num(env.CLOUD_IDLE_WARN_DAYS, 335),
    idleDeleteDays: num(env.CLOUD_IDLE_DELETE_DAYS, 365),
    // Per IP. Signups also need a proof of work.
    limits: {
      signup: [num(env.CLOUD_LIMIT_SIGNUPS_PER_HOUR, 5), 3600e3],
      challenge: [60, 3600e3],
      loginFail: [10, 15 * 60e3],
      request: [num(env.CLOUD_LIMIT_REQUESTS_PER_MIN, 600), 60e3],
    },
    // The phone link relay (end-to-end encrypted mailboxes, no storage). On unless CLOUD_RELAY=off.
    relay: !/^(off|0|false|no)$/i.test(String(env.CLOUD_RELAY || 'on')),
    secret: env.CLOUD_SECRET || null, // signs proof-of-work challenges; random per start when unset
  };
}

function load() {
  loadDotEnv(process.env.CLOUD_ENV_FILE || path.join(ROOT, '.env'));
  return fromEnv(process.env);
}

module.exports = { load, fromEnv, ROOT, MB };
