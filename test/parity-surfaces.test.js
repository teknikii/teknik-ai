'use strict';
// Feature parity guard for the one-app plan (docs/plans/one-app.md section 5.5).
// packages/features/registry.json lists every user-facing feature from the plan's section 2, where it lives after
// the merge, and what the `teknik` terminal command does about it. This test keeps the registry honest:
//   - its shape (unique ids, required fields, valid enums, a `teknik` command for every has/gains entry),
//   - it covers every feature row in the plan,
//   - every Settings tab, page and chat mode the app actually has (read from app/ code) has an entry, and every
//     entry that names one points at something that exists.
// Later waves add: every `teknik` command from `teknik --features --json`, and the Code view's COMMANDS.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const registry = JSON.parse(read('packages/features/registry.json'));
const features = registry.features;

const LIVES = ['chat', 'code', 'computer', 'terminal', 'extension', 'core'];
const STATUS = ['has', 'gains', 'n/a'];
const ID = /^[a-z][a-z0-9-]*(\.[a-z0-9-]+)+$/;
const REF = /^[ASEKCTMX]\d+$/;
const COMMAND = /^teknik( \S.*)?$/;
const APP_KEYS = ['tabs', 'pages', 'modes'];

// ---------- what the app really has (derived from code, so a new tab/page/mode needs a registry entry) ----------

function appTabs() {
  const html = read('app/index.html');
  const nav = html.match(/<nav class="settings-tabs"[^>]*>([\s\S]*?)<\/nav>/);
  assert.ok(nav, 'app/index.html has no settings-tabs nav');
  const tabs = [...nav[1].matchAll(/data-tab="([^"]+)"/g)].map((m) => m[1]);
  assert.ok(tabs.length >= 10, `expected the Settings tabs, found ${tabs.length}`);
  return tabs;
}

function appPages() {
  const js = read('app/app.js');
  const fn = js.match(/function routeFromLocation\([^)]*\)\s*\{([\s\S]*?)\n\}/);
  assert.ok(fn, 'app/app.js has no routeFromLocation');
  // Route regexes look like /^\/c\/(...)/ or /^\/images(\/|$)/: take the first path segment.
  const pages = new Set([...fn[1].matchAll(/\^\\\/([a-z][a-z0-9-]*)/g)].map((m) => m[1]));
  // Crew has its own sub-pages (crew.js route()).
  const crew = read('app/js/crew.js');
  for (const m of crew.matchAll(/p === '\/(crew(?:\/[a-z][a-z0-9-]*)?)'/g)) pages.add(m[1]);
  assert.ok(pages.size >= 4, `expected the app pages, found ${[...pages]}`);
  return [...pages];
}

function appModes() {
  const html = read('app/index.html');
  const modes = [...html.matchAll(/data-mode="([^"]+)"/g)].map((m) => m[1]);
  assert.ok(modes.length >= 2, 'expected the Chat / Hands-on mode switch');
  return modes;
}

function planRefs() {
  const plan = read('docs/plans/one-app.md');
  const start = plan.indexOf('\n## 2. ');
  const end = plan.indexOf('\n## 3. ');
  assert.ok(start > 0 && end > start, 'plan section 2 not found');
  return [...plan.slice(start, end).matchAll(/^\| ([A-Z]\d+) \|/gm)].map((m) => m[1]);
}

// ---------- shape ----------

test('registry: top-level shape and enums match what this test checks', () => {
  assert.equal(registry.version, 1);
  assert.ok(Array.isArray(features) && features.length > 0, 'features must be a non-empty array');
  assert.deepEqual(registry.enums.lives, LIVES);
  assert.deepEqual(registry.enums.status, STATUS);
});

test('registry: ids and plan refs are unique and well formed', () => {
  const ids = new Set();
  const refs = new Set();
  for (const f of features) {
    assert.match(String(f.id), ID, `bad id ${f.id}`);
    assert.match(String(f.ref), REF, `bad ref ${f.ref} on ${f.id}`);
    assert.ok(!ids.has(f.id), `duplicate id ${f.id}`);
    assert.ok(!refs.has(f.ref), `duplicate ref ${f.ref}`);
    ids.add(f.id); refs.add(f.ref);
  }
});

test('registry: every entry has a name, valid lives and a valid terminal block', () => {
  for (const f of features) {
    const where = `${f.ref} ${f.id}`;
    assert.equal(typeof f.name, 'string', `${where}: name`);
    assert.ok(f.name.trim().length > 2, `${where}: name`);
    assert.ok(Array.isArray(f.lives) && f.lives.length > 0, `${where}: lives must be a non-empty array`);
    for (const l of f.lives) assert.ok(LIVES.includes(l), `${where}: lives "${l}" is not one of ${LIVES}`);
    assert.equal(new Set(f.lives).size, f.lives.length, `${where}: lives repeats a value`);
    const t = f.terminal;
    assert.ok(t && typeof t === 'object', `${where}: terminal block missing`);
    assert.ok(STATUS.includes(t.status), `${where}: terminal.status "${t.status}" is not one of ${STATUS}`);
    if (t.status === 'n/a') {
      assert.ok(typeof t.reason === 'string' && t.reason.trim().length > 5, `${where}: n/a needs a reason`);
      assert.equal(t.command, undefined, `${where}: n/a must not name a command (use "instead")`);
      if (t.instead !== undefined) assert.match(t.instead, COMMAND, `${where}: instead must be a teknik command`);
    } else {
      assert.equal(typeof t.command, 'string', `${where}: ${t.status} needs terminal.command`);
      assert.match(t.command, COMMAND, `${where}: terminal.command must start with "teknik": ${t.command}`);
      assert.equal(t.reason, undefined, `${where}: reason is only for n/a`);
    }
    for (const k of ['today', 'note', 'instead', 'reason']) {
      if (t[k] !== undefined) assert.equal(typeof t[k], 'string', `${where}: terminal.${k} must be text`);
    }
    for (const k of Object.keys(t)) assert.ok(['status', 'command', 'today', 'reason', 'instead', 'note'].includes(k), `${where}: unknown terminal field ${k}`);
    if (f.app !== undefined) {
      assert.ok(f.app && typeof f.app === 'object', `${where}: app must be an object`);
      for (const k of Object.keys(f.app)) {
        assert.ok(APP_KEYS.includes(k), `${where}: unknown app field ${k}`);
        assert.ok(Array.isArray(f.app[k]) && f.app[k].length > 0, `${where}: app.${k} must be a non-empty array`);
      }
    }
  }
});

test('registry: no emojis, em dashes or retired product names in user-facing text', () => {
  const text = JSON.stringify(registry);
  assert.doesNotMatch(text, /[\u2014\u2013]/, 'em or en dash in the registry');
  assert.doesNotMatch(text, /\p{Extended_Pictographic}/u, 'emoji in the registry');
  for (const f of features) {
    const words = [f.name, f.terminal.note, f.terminal.reason].filter(Boolean).join(' ');
    assert.doesNotMatch(words, /\b(Cowork|Engine|Teknik Chat)\b/, `${f.ref}: retired name in "${words}"`);
  }
});

// ---------- coverage ----------

test('registry: covers every feature row of the plan (section 2), and nothing else', () => {
  const plan = planRefs();
  assert.ok(plan.length >= 80, `plan rows found: ${plan.length}`);
  const reg = features.map((f) => f.ref);
  const missing = plan.filter((r) => !reg.includes(r));
  const extra = reg.filter((r) => !plan.includes(r));
  assert.deepEqual(missing, [], `plan rows with no registry entry: ${missing}`);
  assert.deepEqual(extra, [], `registry refs that are not plan rows: ${extra}`);
});

function checkSurface(kind, actual) {
  const listed = new Map();
  for (const f of features) for (const v of (f.app && f.app[kind]) || []) listed.set(v, f.id);
  const missing = actual.filter((v) => !listed.has(v));
  assert.deepEqual(missing, [], `app ${kind} with no registry entry (add one to packages/features/registry.json): ${missing}`);
  const stale = [...listed.keys()].filter((v) => !actual.includes(v));
  assert.deepEqual(stale, [], `registry names app ${kind} the app does not have: ${stale}`);
}

test('every Settings tab in app/index.html has a registry entry, and vice versa', () => {
  checkSurface('tabs', appTabs());
});

test('every app page (routes in app.js and crew.js) has a registry entry, and vice versa', () => {
  checkSurface('pages', appPages());
});

test('every chat mode (Chat / Hands-on switch) has a registry entry, and vice versa', () => {
  checkSurface('modes', appModes());
});

test('every row of plan section 2.1 that is a Settings tab names that tab', () => {
  // Plan rows "Settings > X" must carry app.tabs, so the tab check above really covers them.
  for (const f of features.filter((x) => /^A\d+$/.test(x.ref) && /^Settings > /.test(x.name))) {
    assert.ok(f.app && f.app.tabs, `${f.ref} ${f.id} is a Settings tab but has no app.tabs`);
  }
});
