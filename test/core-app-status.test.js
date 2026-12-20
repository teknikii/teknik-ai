'use strict';
// Regression (owner, 2026-12-19): the desktop runtime crash-looped because the status line looked the Main
// model up in the curated catalog and the model (picked from Hugging Face / adopted) wasn't there.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { App } = require('../packages/core-runtime/main.js');

function makeApp() {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-status-'));
  return new App({ data, resources: path.join(__dirname, '..'), hw: { gpu: 'test', vramBytes: 0, ramBytes: 8e9, backend: 'cpu' }, workspace: data });
}

test('status line names a Main model that is not in the curated catalog', () => {
  const app = makeApp();
  app.engine.roles = () => ({ main: 'mradermacher/Huihui-Qwen3-VL-30B-A3B-Instruct-abliterated-GGUF:Q4_K_M' });
  app.engine.state.status = 'running';
  assert.match(app.statusText(), /abliterated/);
});

test('a broken status line never throws out of pushStatus', () => {
  const app = makeApp();
  app.statusText = () => { throw new Error('boom'); };
  const writes = []; const orig = process.stdout.write;
  process.stdout.write = (s) => { writes.push(String(s)); return true; };
  try { assert.doesNotThrow(() => app.pushStatus()); } finally { process.stdout.write = orig; }
  assert.ok(writes.some((w) => w.includes('"event":"status"')));
});
