'use strict';
// "Start over", "Use a smaller model" and the memory budget in the Teknik Core desktop runtime (WP-U5), against the
// control API with a fake engine. The computer is an 8 GB Mac: Qwen3 8B is too big there, Qwen3 4B fits easily.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { ROOT, BIN, dataDir, workspace } = require('./core-app-helpers');

const { App } = require(path.join(ROOT, 'packages/core-runtime/main.js'));
const { createControl } = require(path.join(ROOT, 'packages/core-runtime/control.js'));
const noReleases = { llamaCpp: () => { throw new Error('engine is preinstalled in tests'); }, llamaSwap: () => { throw new Error('no'); }, hfFile: () => { throw new Error('no'); } };
const MAC8 = { platform: 'darwin', arch: 'arm64', backend: 'metal', gpu: { vendor: 'apple', name: 'Apple M2', vramTotal: 0.7 * 8 * 1024 ** 3 }, ramTotal: 8 * 1024 ** 3, cpuCores: 8, note: '' };

let app; let ctl; let url; let dir;
async function api(method, p, body) {
  const r = await fetch(url + p, { method, headers: { 'x-teknik-control': ctl.token, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json(); if (!r.ok) throw Object.assign(new Error(j.error), { status: r.status }); return j;
}

test.before(async () => {
  dir = await dataDir({ models: ['qwen3-4b', 'qwen3-8b'] });
  app = new App({ data: dir, resources: ROOT, hw: MAC8, binDir: BIN, releases: noReleases, workspace: workspace() });
  ctl = createControl(app);
  url = `http://127.0.0.1:${await ctl.listen(0)}`;
  await app.init();
});
test.after(async () => { await app.shutdown(); ctl.server.close(); });

test('the memory budget: unified memory with the gap kept free, models judged by the shared rule', async () => {
  const b = await api('GET', '/memory-budget');
  assert.equal(b.kind, 'unified');
  assert.ok(Math.abs(b.reserve - 4e9) < 1e6, 'max(4 GB, 25 percent) of 8 GB is 4 GB');
  assert.equal(b.loading, 'one-at-a-time'); assert.equal(b.keepLoadedSetting, false);
  const m = await api('GET', '/models');
  const row = (id) => m.data.find((x) => x.id === id);
  assert.equal(row('qwen3-4b').fits, 'easy'); assert.equal(row('qwen3-4b').fitLabel, 'Fits easily');
  assert.equal(row('qwen3-8b').fits, 'no'); assert.equal(row('qwen3-8b').fitLabel, 'Too big for this computer');
  assert.equal(row('qwen3-vl-30b').fits, 'no');
  assert.equal(m.recommended, 'qwen3-4b');
  const plan = await api('GET', '/setup/plan').catch(() => null);
  if (plan && plan.picks) assert.notEqual(plan.picks.main && plan.picks.main.id, 'qwen3-vl-30b');
  // The advanced setting: never below max(2 GB, 10 percent).
  await api('POST', '/settings', { memoryReserve: 1e9 });
  assert.ok(Math.abs((await api('GET', '/memory-budget')).reserve - 2e9) < 1e6);
  await api('POST', '/settings', { memoryReserve: null });
});

test('use a smaller model: roles held by a model that does not fit easily move to one that does', async () => {
  await api('POST', '/models/qwen3-8b/role', { role: 'main' });
  await api('POST', '/models/qwen3-8b/role', { role: 'coder' });
  const r = await api('POST', '/models/use-smaller');
  assert.equal(r.id, 'qwen3-4b'); assert.equal(r.downloading, false);
  assert.deepStrictEqual(r.moved.sort(), ['coder', 'main']);
  const roles = app.engine.store.roles();
  assert.equal(roles.main, 'qwen3-4b'); assert.equal(roles.coder, 'qwen3-4b');
});

test('start over: lists models with sizes, deletes only Teknik\'s own files, keeps conversations unless asked', async () => {
  const outside = path.join(path.dirname(dir), `teknik-reset-outside-${process.pid}.txt`);
  fs.writeFileSync(outside, 'not ours');
  const keepMe = path.join(dir, 'db'); fs.mkdirSync(keepMe, { recursive: true }); fs.writeFileSync(path.join(keepMe, 'x'), 'conversation');
  const plan = await api('GET', '/reset');
  assert.deepStrictEqual(plan.models.map((m) => m.id).sort(), ['qwen3-4b', 'qwen3-8b']);
  assert.ok(plan.models.every((m) => m.size > 0));
  assert.ok(plan.conversations.size > 0);
  const r = await api('POST', '/reset', { conversations: false });
  assert.deepStrictEqual(r.removed.sort(), ['qwen3-4b', 'qwen3-8b']);
  assert.equal(r.conversations, false); assert.equal(r.restart, false);
  assert.ok(!fs.existsSync(path.join(dir, 'models', 'qwen3-4b', 'Qwen3-4B-Q4_K_M.gguf')) && app.engine.installed().length === 0);
  assert.ok(fs.existsSync(path.join(keepMe, 'x')), 'conversations stay');
  assert.ok(fs.existsSync(outside), 'nothing outside Teknik\'s folders');
  assert.equal(app.settings.get().mode, null, 'back to not set up');
  // With conversations: the database folder goes and the runtime asks for a restart.
  const r2 = await api('POST', '/reset', { conversations: true });
  assert.equal(r2.conversations, true); assert.equal(r2.restart, true);
  assert.ok(!fs.existsSync(keepMe));
  assert.ok(fs.existsSync(outside));
  fs.rmSync(outside, { force: true });
});

test('Remove counts as done when the model server does not start again afterwards', async () => {
  const { Engine } = require('../packages/core-runtime/engine/manager');
  const left = ['a'];
  const fake = {
    state: { status: 'running' }, emit() {}, log() {},
    entry: (id) => (id === 'b' ? { id } : null),
    installed: () => left,
    store: { remove: (id) => ({ removed: id }), roles: () => ({ main: 'a' }), assign() {} },
    async stop() { this.state.status = 'stopped'; },
    async start() { throw new Error('engine failed to start'); },
  };
  const r = await Engine.prototype.deleteModel.call(fake, 'b');
  assert.equal(r.removed, 'b');
  assert.equal(r.startError, 'engine failed to start');
});
