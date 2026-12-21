'use strict';
// `teknik-core reset` and `teknik-core models remove` (WP-U5), as the real CLI with every folder in a temp dir.
// Only Teknik's own folders are touched; conversations stay with --keep-conversations; your own copies are forgotten.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ENGINE = path.join(__dirname, '..', 'node', 'teknik-engine.js');
let tmp; let env;
const cli = (...args) => { const r = spawnSync(process.execPath, [ENGINE, ...args], { env, encoding: 'utf8', timeout: 60000, input: '' }); let json = null; try { json = JSON.parse(r.stdout); } catch { /* text */ } return { ...r, json }; };

test.before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-reset-'));
  for (const d of ['home/models/qwen3-0.6b', 'home/models/whisper', 'home/core-here/db', 'cfg', 'userhome', 'own']) fs.mkdirSync(path.join(tmp, d), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'home', 'models', 'qwen3-0.6b', 'Qwen3-0.6B-Q4_0.gguf'), Buffer.alloc(300000, 7));
  fs.writeFileSync(path.join(tmp, 'home', 'models', 'gpt-oss-20b-MXFP4.gguf'), 'GGUF');
  fs.writeFileSync(path.join(tmp, 'home', 'models', 'whisper', 'ggml-base.bin'), Buffer.alloc(1000, 1));
  fs.writeFileSync(path.join(tmp, 'home', 'core-here', 'db', 'pg'), 'conversations');
  fs.writeFileSync(path.join(tmp, 'outside.txt'), 'not ours');
  fs.writeFileSync(path.join(tmp, 'cfg', 'engine.json'), JSON.stringify({ name: 'reset-pc', llamaServer: '/opt/llama-server' }));
  env = { ...process.env, HOME: path.join(tmp, 'userhome'), TEKNIK_HOME: path.join(tmp, 'home'), TEKNIK_CONFIG_DIR: path.join(tmp, 'cfg'), TEKNIK_ENGINE_CONFIG: path.join(tmp, 'cfg', 'engine.json'),
    TEKNIK_FAKE_SERVICES: path.join(tmp, 'svc.log'), TEKNIK_FAKE_VRAM_GB: '16' };
  fs.writeFileSync(env.TEKNIK_FAKE_SERVICES, '');
  cli('models', 'rescan');
});
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test('models remove: one model goes, its disk is freed', () => {
  const r = cli('models', 'remove', 'gpt-oss-20b', '--force', '--no-restart', '--json');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.json.deleted, 'gpt-oss-20b');
  assert.ok(!fs.existsSync(path.join(tmp, 'home', 'models', 'gpt-oss-20b-MXFP4.gguf')));
  assert.ok(!cli('models', 'list', '--json').json.models.some((m) => m.id === 'gpt-oss-20b'));
});

test('reset without a terminal needs --yes, and never deletes on its own', () => {
  const r = cli('reset');
  assert.notEqual(r.status, 0);
  assert.match(r.stderr + r.stdout, /--yes/);
  assert.ok(fs.existsSync(path.join(tmp, 'home', 'models', 'qwen3-0.6b', 'Qwen3-0.6B-Q4_0.gguf')));
});

test('reset --yes --keep-conversations: models and add-on files go, conversations and everything else stay', () => {
  const r = cli('reset', '--yes', '--keep-conversations', '--json');
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.json.removedModels.includes('qwen3-0.6b'));
  assert.ok(r.json.freed >= 300000);
  assert.equal(r.json.conversations, false);
  assert.ok(!fs.existsSync(path.join(tmp, 'home', 'models', 'qwen3-0.6b', 'Qwen3-0.6B-Q4_0.gguf')));
  assert.ok(!fs.existsSync(path.join(tmp, 'home', 'models', 'whisper')));
  assert.ok(fs.existsSync(path.join(tmp, 'home', 'core-here', 'db', 'pg')));
  assert.ok(fs.existsSync(path.join(tmp, 'outside.txt')));
  assert.ok(fs.existsSync(path.join(tmp, 'cfg', 'engine.json')));
  const r2 = cli('reset', '--yes', '--json');
  assert.equal(r2.json.conversations, true);
  assert.ok(!fs.existsSync(path.join(tmp, 'home', 'core-here')));
  assert.ok(fs.existsSync(path.join(tmp, 'outside.txt')));
});
