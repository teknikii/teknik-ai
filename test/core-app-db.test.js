'use strict';
// The Teknik Core desktop app runs Core on PGlite (embedded Postgres in WebAssembly) instead of a
// Postgres server. This runs the existing Core suites again with TEKNIK_DB=pglite so any change that
// breaks the desktop database fails here. Known gap (docs/core-app.md): tests that start a second
// process against the same database (the 2FA CLI test) cannot share an in-memory PGlite.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { execFile } = require('child_process');

const SUITES = ['core-v02', 'e2e', 'core-providers', 'phase4-core', 'crew-core', 'cli-core', 'security-scopes', 'connectors-imap', 'connectors-cloud', 'connectors-push'];

function run(file) {
  return new Promise((resolve) => {
    execFile(process.execPath, ['--test', path.join(__dirname, `${file}.test.js`)], { env: (() => { const e = { ...process.env, TEKNIK_DB: 'pglite', TEKNIK_PGLITE_DIR: '' }; delete e.NODE_TEST_CONTEXT; return e; })(), timeout: 300000, maxBuffer: 32 * 1024 * 1024 },
      (err, stdout) => {
        const pass = Number((stdout.match(/^# pass (\d+)/m) || [])[1] || 0);
        const fail = Number((stdout.match(/^# fail (\d+)/m) || [])[1] || 0);
        resolve({ pass, fail, err, failed: stdout.split('\n').filter((l) => l.startsWith('not ok')).join('\n') });
      });
  });
}

for (const s of SUITES) {
  test(`${s} passes on PGlite`, async () => {
    const r = await run(s);
    assert.ok(r.pass > 0, `${s}: no tests ran${r.err ? ` (${r.err.message.slice(0, 200)})` : ''}`);
    assert.equal(r.fail, 0, `${s} failures on PGlite:\n${r.failed}`);
  });
}
