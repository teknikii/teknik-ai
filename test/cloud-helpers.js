'use strict';
// Shared by the Teknik Cloud tests: a real Cloud server on a random port against the test database
// teknik_cloud_test (wiped first). Never the live teknik_cloud database.
const fs = require('fs');
const os = require('os');
const path = require('path');

function testDbUrl() {
  if (process.env.CLOUD_TEST_DATABASE_URL) return process.env.CLOUD_TEST_DATABASE_URL;
  const env = fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8');
  const m = env.match(/^DATABASE_URL=(.*)$/m);
  if (!m) throw new Error('DATABASE_URL missing from .env (needed to reach the local Postgres)');
  const u = new URL(m[1].trim().replace(/^"(.*)"$/, '$1'));
  u.pathname = '/teknik_cloud_test';
  return u.toString();
}

async function startCloud(overrides = {}, { reset = true } = {}) {
  const { createApp, createPool, migrate } = require('../cloud/server');
  const { fromEnv } = require('../cloud/config');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-cloud-test-'));
  const cfg = { ...fromEnv({}), databaseUrl: testDbUrl(), dataDir, powBits: 8, ...overrides };
  if (overrides.limits) cfg.limits = { ...fromEnv({}).limits, ...overrides.limits };
  const pool = createPool(cfg);
  if (reset) await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await migrate(pool);
  const server = createApp(cfg, pool);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  return {
    cfg, pool, server, url, dataDir,
    async stop() { server.closeAllConnections && server.closeAllConnections(); await new Promise((r) => server.close(r)); await pool.end(); fs.rmSync(dataDir, { recursive: true, force: true }); },
  };
}

module.exports = { startCloud, testDbUrl };
