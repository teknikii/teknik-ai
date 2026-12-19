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
