'use strict';
// A computer that hasn't joined a Teknik Core runs on its own: no address is built in, so it dials nothing, and the
// commands that need a Core say how to pick one instead of falling back to a hosted server.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-standalone-'));
const cfgFile = path.join(dir, 'engine.json');
process.env.TEKNIK_CONFIG_DIR = dir;
process.env.TEKNIK_ENGINE_CONFIG = cfgFile;
process.env.TEKNIK_NO_TUI = '1';
process.env.TEKNIK_WORKSPACE = path.join(dir, 'work');
process.env.TEKNIK_STANDALONE_POLL_MS = '20';
for (const k of ['TEKNIK_CORE', 'TEKNIK_ENGINE_TOKEN', 'TEKNIK_NODE_TOKEN', 'TEKNIK_UPDATE_SOURCE', 'TEKNIK_NODE_CONFIG']) delete process.env[k];

// Record every way out: fetch and the WebSocket to a Core.
const dials = [];
const realFetch = global.fetch;
global.fetch = async (url) => { dials.push(`fetch ${url}`); throw new Error('no network in this test'); };
const wsPath = require.resolve('ws', { paths: [path.join(__dirname, '..', 'node')] });
class FakeWs { constructor(url) { dials.push(`ws ${url}`); this.readyState = 0; } on() { return this; } once() { return this; } close() {} terminate() {} send() {} removeAllListeners() { return this; } }
FakeWs.OPEN = 1;
require.cache[wsPath] = { id: wsPath, filename: wsPath, loaded: true, exports: FakeWs };

const engine = require('../node/teknik-engine');
const common = require('../node/engine/common');
const local = require('../node/engine/local');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test.after(() => { global.fetch = realFetch; fs.rmSync(dir, { recursive: true, force: true }); });

test('no built-in Core address', () => {
  const cfg = engine.loadConfig();
  assert.equal(cfg.core, '');
  assert.equal(cfg.token, undefined);
});

test('not joined: the engine waits and dials nothing, then connects once a Core is chosen', async () => {
  const run = engine.main(['run']);
  assert.ok(run && run.standalone, 'main() runs standalone without a Core');
  await sleep(150); // several polls
  assert.deepEqual(dials, []);
  assert.equal(run.joined(), false);
  // The owner pairs with a Core of their choosing; the next poll picks it up and connects there.
  fs.writeFileSync(cfgFile, JSON.stringify({ core: 'http://core.example.test:3420', token: 'tok' }));
  await sleep(150);
  run.stop();
  assert.equal(run.joined(), true);
  assert.ok(dials.some((d) => d.startsWith('ws ws://core.example.test:3420')), dials.join(', '));
  assert.ok(dials.every((d) => /core\.example\.test|127\.0\.0\.1|localhost/.test(d)), dials.join(', '));
  fs.rmSync(cfgFile, { force: true });
  dials.length = 0;
});

test('pairing without an address asks for one and sends nothing', async () => {
  await assert.rejects(local.pair('ABCD-EFGH', {}), (e) => e.code === 'no_core' && /--core/.test(e.message));
  assert.deepEqual(dials, []);
});

test('files and updates need a source the owner picked', () => {
  assert.throws(() => common.fileSource(), (e) => e.code === 'no_source' && /TEKNIK_UPDATE_SOURCE/.test(e.message));
  process.env.TEKNIK_UPDATE_SOURCE = 'https://mirror.example.org/';
  try { assert.equal(common.fileSource(), 'https://mirror.example.org'); } finally { delete process.env.TEKNIK_UPDATE_SOURCE; }
  assert.equal(common.fileSource('https://picked.example'), 'https://picked.example');
});
