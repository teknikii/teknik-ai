'use strict';
// The 2026-12-19 naming cleanup kept every old name working. This locks the aliases in:
// model roles (main/coder/quick + old teknik ids), the Teknik Engine file names, and both installer addresses.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const fs = require('fs');

const envFile = fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8');
process.env.DATABASE_URL = envFile.match(/DATABASE_URL=(.*)/)[1].replace(/\/teknik_ai$/, '/teknik_ai_test');
process.env.NODE_ENV = 'test';

const upstream = require('../core/upstream');
const db = require('../core/db');

test('model roles: new ids, old ids as aliases of the same role, quick runs the Engine model "fast"', () => {
  for (const [id, target, role] of [['main', 'main', 'main'], ['coder', 'coder', 'coder'], ['quick', 'fast', 'quick'],
    ['teknik', 'main', 'main'], ['teknik-code', 'coder', 'coder'], ['teknik-fast', 'fast', 'quick']]) {
    const r = upstream.resolveModel(id);
    assert.equal(r.target, target, id); assert.equal(r.role, role, id); assert.equal(r.isAlias, true, id);
  }
  assert.equal(upstream.resolveModel().requested, 'main', 'default model is main');
  assert.equal(upstream.resolveModel('fast').isAlias, false, 'the raw Engine model name still works as itself');
});

test('Teknik Engine: teknik-engine.js is the entry, teknik-node.js is the same module', () => {
  const a = require('../node/teknik-engine.js'); const b = require('../node/teknik-node.js');
  assert.equal(a, b);
  assert.equal(typeof a.main, 'function'); assert.equal(a.startEngine, a.startNode);
});

test('installers: /install/engine.sh and the old /install/node.sh serve the same script; both engine files are downloadable', async () => {
  const { createServer } = require('../core/server');
  const srv = createServer(); await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    const e = await (await fetch(base + '/install/engine.sh')).text();
    const n = await (await fetch(base + '/install/node.sh')).text();
    assert.equal(e, n); assert.match(e, /teknik-engine\.service/); assert.match(e, /teknik-node\.service/, 'migrates the old service');
    for (const f of ['teknik-engine.js', 'teknik-node.js']) assert.equal((await fetch(`${base}/install/files/${f}`)).status, 200, f);
  } finally { srv.closeAllConnections?.(); srv.close(); await db.pool.end(); }
});
