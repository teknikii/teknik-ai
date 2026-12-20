'use strict';
// A Tauri window only gets window.__TAURI__ when the app config sets app.withGlobalTauri.
// Teknik Core's dashboard silently fell back to browser mode without it (stuck on "Starting").
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');

for (const app of ['core-app', 'editor', 'desktop']) {
  test(`${app}: uses window.__TAURI__ only if withGlobalTauri is on`, () => {
    const conf = JSON.parse(fs.readFileSync(path.join(ROOT, app, 'src-tauri', 'tauri.conf.json'), 'utf8'));
    const files = [];
    const walk = (d) => { for (const f of fs.readdirSync(d, { withFileTypes: true })) {
      if (['node_modules', 'dist', 'target', 'gen', 'src-tauri'].includes(f.name)) continue;
      const p = path.join(d, f.name); if (f.isDirectory()) walk(p); else if (/\.(js|mjs|html)$/.test(f.name)) files.push(p);
    } };
    walk(path.join(ROOT, app));
    const users = files.filter((f) => fs.readFileSync(f, 'utf8').includes('window.__TAURI__'));
    if (users.length) assert.equal(conf.app.withGlobalTauri, true, `${app} reads window.__TAURI__ in ${users.map((f) => path.relative(ROOT, f)).join(', ')} but tauri.conf.json does not set app.withGlobalTauri`);
  });
}

// The desktop app holds the Code view (code-* windows), which reads window.__TAURI__, so the global is on for the
// whole app. That is safe only because the shim injected into every page, remote Teknik Core pages included,
// never uses the IPC bridge: remote pages get no capability (test/desktop-capabilities.test.js).
test('desktop: withGlobalTauri is on for the Code view, and the shim never touches the IPC bridge', () => {
  const conf = JSON.parse(fs.readFileSync(path.join(ROOT, 'desktop', 'src-tauri', 'tauri.conf.json'), 'utf8'));
  assert.equal(conf.app.withGlobalTauri, true, 'desktop Code windows need window.__TAURI__');
  const shim = fs.readFileSync(path.join(ROOT, 'desktop', 'shim', 'teknik-native.js'), 'utf8');
  assert.doesNotMatch(shim, /__TAURI__|__TAURI_INTERNALS__|\binvoke\s*\(/, 'the shim runs on remote pages and must work by navigation only');
});
