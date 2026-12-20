'use strict';
// Guard: the code people run never points at the Teknik project's own hosted servers by default. The only place
// those addresses may appear is the list of public Teknik Cloud servers the Sync and backup picker offers (one
// choice among others, never preselected) and deployment files for running those servers. Docs (.md) are not code.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
// 'editor' and 'core-app' are the farewell builds of the old apps (one-app plan 4.8): drop them here when they are
// deleted in v0.9.0. '.github/workflows' holds the release notes people read.
const DIRS = ['core', 'app', 'extension', 'core-app', 'desktop', 'editor', 'node', 'packages', 'cloud', 'computer', 'install', 'store', 'migrations', '.github/workflows'];
// Folders of the one app that must be scanned (each lies inside one of DIRS; docs/plans/one-app.md 4.9).
const MUST_COVER = ['desktop/code', 'desktop/computer', 'desktop/connect', 'packages/cli', 'packages/core-runtime', 'packages/connect'];
const SKIP_DIRS = new Set(['node_modules', 'target', 'dist', 'build', 'gen', '.git']);
const TEXT = /\.(js|mjs|cjs|ts|json|html|css|sh|ps1|rs|toml|sql|yml|yaml|conf|service|txt)$/i;
const HOSTED = /\b(?:ai|chat|cloud)\.teknik\.sh\b/;
const ALLOW = [
  'app/js/cloud-servers.js', // the public Teknik Cloud servers offered as one choice in the picker
  'cloud/deploy/', // nginx and service files for running cloud.teknik.sh itself
];

function* walk(rel) {
  const abs = path.join(ROOT, rel);
  if (!fs.existsSync(abs)) return;
  for (const ent of fs.readdirSync(abs, { withFileTypes: true })) {
    const r = path.posix.join(rel, ent.name);
    if (ent.isSymbolicLink()) continue;
    if (ent.isDirectory()) { if (!SKIP_DIRS.has(ent.name)) yield* walk(r); continue; }
    if (ent.name.endsWith('.md')) continue;
    if (TEXT.test(ent.name) || !path.extname(ent.name)) yield r;
  }
}

function hits() {
  const out = [];
  for (const dir of DIRS) {
    for (const file of walk(dir)) {
      if (ALLOW.some((a) => (a.endsWith('/') ? file.startsWith(a) : file === a))) continue;
      const abs = path.join(ROOT, file);
      if (fs.statSync(abs).size > 2 * 1024 * 1024) continue;
      fs.readFileSync(abs, 'utf8').split('\n').forEach((line, i) => { if (HOSTED.test(line)) out.push(`${file}:${i + 1}: ${line.trim().slice(0, 120)}`); });
    }
  }
  return out;
}

test('no runtime code names ai.teknik.sh, chat.teknik.sh or cloud.teknik.sh outside the allowlist', () => {
  const found = hits();
  assert.deepEqual(found, [], `hosted addresses in runtime code:\n${found.join('\n')}`);
});

test('the allowlisted server list is a plain choice, with nothing marked as the default', () => {
  const src = fs.readFileSync(path.join(ROOT, 'app/js/cloud-servers.js'), 'utf8').split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
  assert.match(src, /cloud\.teknik\.sh/);
  assert.doesNotMatch(src, /\bdefault\b|selected|checked|preferred/i);
});

test('the guard sees the folders it is meant to check', () => {
  let n = 0; for (const d of DIRS) for (const _ of walk(d)) n++; // eslint-disable-line no-unused-vars
  assert.ok(n > 200, `only ${n} files scanned`);
  for (const d of MUST_COVER) {
    assert.ok(fs.existsSync(path.join(ROOT, d)), `${d} exists`);
    assert.ok(DIRS.some((x) => d === x || d.startsWith(`${x}/`)), `${d} is scanned`);
    assert.ok([...walk(d)].length > 0, `${d} has files to scan`);
  }
});
