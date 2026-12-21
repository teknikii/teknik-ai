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
// deleted in v0.11.0. '.github/workflows' holds the release notes people read.
const DIRS = ['core', 'app', 'extension', 'core-app', 'desktop', 'editor', 'node', 'packages', 'cloud', 'computer', 'install', 'store', 'migrations', '.github/workflows'];
// Folders of the one app that must be scanned (each lies inside one of DIRS; docs/plans/one-app.md 4.9).
const MUST_COVER = ['desktop/code', 'desktop/computer', 'desktop/redirect', 'packages/cli', 'packages/core-runtime', 'packages/connect',
  // Remote work (docs/plans/remote.md): ssh, the remote folder helper, the desktop's remote folders.
  'packages/cli/ssh', 'packages/cli/remote', 'desktop/src-tauri/src/remote'];
// Remote work names no Teknik server at all, not even teknik.sh itself: the remote only ever reaches the user's own
// ssh target, their own Core, or (for Node, after a yes) nodejs.org.
const REMOTE = ['packages/cli/ssh', 'packages/cli/remote', 'desktop/src-tauri/src/remote', 'node/engine/files.js', 'node/engine/sessions.js',
  'core/live.js', 'core/api/live.js', 'core/api/computers.js', 'core/api/computer-files.js', 'packages/cli/commands/remote.js', 'packages/cli/commands/live.js'];
const ANY_TEKNIK_HOST = /(?:https?:\/\/|\b[\w-]+\.)teknik\.sh\b|\/\/teknik\.sh\b/;
const SKIP_DIRS = new Set(['node_modules', 'target', 'dist', 'build', 'gen', '.git']);
const TEXT = /\.(js|mjs|cjs|ts|json|html|css|sh|ps1|rs|toml|sql|yml|yaml|conf|service|txt)$/i;
const HOSTED = /\b(?:ai|chat|cloud)\.teknik\.sh\b/;
const ALLOW = [
  'app/js/cloud-servers.js', // the public Teknik Cloud servers offered as one choice in the picker
  'cloud/deploy/', // nginx and service files for running cloud.teknik.sh itself
  // Owner exception (owner, 2026-12-21: "Preselect Teknik Cloud"): the phone link relay a computer uses until the
  // owner picks another or turns it off. Only this file, only the relay; checked below.
  'packages/phone-link/default-relay.cjs',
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

test('remote work (ssh, remote folders, computer files, sessions, live) names no Teknik server', () => {
  const out = [];
  for (const r of REMOTE) {
    const files = fs.statSync(path.join(ROOT, r)).isDirectory() ? [...walk(r)] : [r];
    assert.ok(files.length > 0, `${r} has files to scan`);
    for (const f of files) fs.readFileSync(path.join(ROOT, f), 'utf8').split('\n').forEach((line, i) => { if (ANY_TEKNIK_HOST.test(line)) out.push(`${f}:${i + 1}: ${line.trim().slice(0, 120)}`); });
  }
  assert.deepEqual(out, [], `Teknik server addresses in remote code:\n${out.join('\n')}`);
});

test('the one owner exception: the phone link default relay, used by the phone link alone and changeable', () => {
  const { DEFAULT_RELAY } = require('../packages/phone-link/default-relay.cjs');
  assert.equal(DEFAULT_RELAY, 'https://cloud.teknik.sh');
  const src = fs.readFileSync(path.join(ROOT, 'packages/phone-link/default-relay.cjs'), 'utf8');
  assert.match(src, /owner, 2026-12-21: "Preselect Teknik Cloud"/);
  assert.match(src, /TEKNIK_LINK_RELAY/);
  // Nothing else reads it: not sync, not backups, not providers.
  const users = [];
  for (const dir of DIRS) for (const f of walk(dir)) if (fs.readFileSync(path.join(ROOT, f), 'utf8').includes('default-relay')) users.push(f);
  assert.deepEqual(users.sort(), ['core/phone-link.js']);
});
