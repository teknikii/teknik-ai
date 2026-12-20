'use strict';
// Shared helpers for the Teknik Core desktop app tests (not a test file itself).
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const BIN = path.join(__dirname, 'fixtures', 'core-app-bin');

// Every temp folder a test makes is removed when the test process exits.
const made = [];
process.on('exit', () => { for (const d of made) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* busy */ } } });

function freePort() { return new Promise((r) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); }); }

// A data folder with free ports and (optionally) a fake installed model.
async function dataDir(opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-core-app-'));
  made.push(dir);
  const s = { core: { port: await freePort(), lan: false }, swapPort: await freePort(), endpoint: { enabled: true, lan: false, requireKey: false, port: await freePort(), key: 'tke_testkey_0123456789abcdef' }, ...(opts.settings || {}) };
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify(s));
  for (const id of opts.models || []) {
    const cat = require(path.join(ROOT, 'packages/core-runtime/engine/catalog.js'));
    const m = cat.byId(id);
    fs.mkdirSync(path.join(dir, 'models', id), { recursive: true });
    for (const f of m.files) fs.writeFileSync(path.join(dir, 'models', id, f.file), 'fake gguf');
  }
  return dir;
}

const HW = { platform: 'linux', arch: 'x64', backend: 'vulkan', gpu: { vendor: 'amd', name: 'Radeon RX 6900 XT', vramTotal: 16 * 1024 ** 3 }, ramTotal: 64 * 1024 ** 3, cpuCores: 16, note: '' };

async function waitFor(fn, ms = 10000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 100)); }
  throw new Error('timed out waiting');
}

const workspace = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-ws-')); made.push(d); return d; };

module.exports = { ROOT, BIN, freePort, dataDir, HW, waitFor, workspace };
