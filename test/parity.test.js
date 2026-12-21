'use strict';
// One app, two front ends: the full-screen `teknik-core` dashboard (TUI) and the Teknik Core desktop app offer
// the same actions, from one shared list (packages/core-ops ACTIONS: {id, title, section, remote, local}), and
// the installer picker and the desktop first-run wizard show the same setup steps. Fails when one front end has
// an action or step the other lacks, or when an action has no shared op behind it.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');

const ROOT = path.join(__dirname, '..');
const ops = require('../packages/core-ops');
const admin = require('../node/engine/admin');
const dashboard = require('../node/engine/dashboard');
const picker = require('../node/engine/picker');
const { createControl } = require('../packages/core-runtime/control');
const UI = fs.readFileSync(path.join(ROOT, 'desktop', 'computer', 'ui.js'), 'utf8');
const HTML = fs.readFileSync(path.join(ROOT, 'desktop', 'computer', 'index.html'), 'utf8');

const sorted = (x) => [...new Set(x)].sort();
const tuiActions = () => sorted(Object.values(dashboard.BINDINGS).flat().map((b) => b.action));
const desktopActions = () => sorted([...UI.matchAll(/'data-action': '([\w.]+)'/g)].map((m) => m[1]));

test('the shared action list is well formed: unique ids, known sections, a remote op and a local route each', () => {
  const ids = ops.ACTIONS.map((a) => a.id);
  assert.equal(new Set(ids).size, ids.length, 'unique ids');
  for (const a of ops.ACTIONS) {
    assert.ok(ops.SECTIONS.includes(a.section), `${a.id}: section ${a.section}`);
    assert.ok(a.title && a.remote && /^(GET|POST|PATCH|DELETE) \//.test(a.local), `${a.id} has title, remote and local`);
  }
});

test('every action has its shared op in the engine registry (CLI, TUI and remote Core) with the metadata', () => {
  const listed = admin.listOps();
  for (const a of ops.ACTIONS) {
    const o = listed.find((x) => x.name === a.remote);
    assert.ok(o, `engine op ${a.remote} for ${a.id}`);
    assert.equal(o.section, a.section); assert.equal(o.title, a.title); assert.equal(o.action, a.id);
  }
});

test('every action has its route in the desktop app control API', () => {
  const engine = new EventEmitter(); const app = new EventEmitter(); app.engine = engine;
  const { routes, server } = createControl(app); server.close();
  for (const a of ops.ACTIONS) {
    const [method, p] = a.local.split(' ');
    const sample = p.replace(':id', '12');
    assert.ok(routes.some(([m, re]) => m === method && re.test(sample)), `desktop route ${a.local} for ${a.id}`);
  }
});

test('the TUI dashboard and the desktop app offer exactly the same actions, and all of them', () => {
  const tui = tuiActions(); const desk = desktopActions(); const all = sorted(ops.ACTIONS.map((a) => a.id));
  const missing = (a, b) => a.filter((x) => !b.includes(x));
  assert.deepEqual(missing(tui, desk), [], 'in the TUI but not the desktop app');
  assert.deepEqual(missing(desk, tui), [], 'in the desktop app but not the TUI');
  assert.deepEqual(missing(all, tui), [], 'in the shared list but in neither');
  for (const [section, bindings] of Object.entries(dashboard.BINDINGS)) for (const b of bindings) assert.equal(ops.byId(b.action).section, section, `${b.action} is under ${section} in the TUI`);
});

test('both show the same sections in the same order', () => {
  assert.deepEqual(Object.keys(dashboard.BINDINGS), ops.SECTIONS);
  const pages = [...HTML.matchAll(/data-page="(\w+)"/g)].map((m) => m[1]);
  assert.deepEqual(pages, ops.SECTIONS.map((s) => s.toLowerCase()));
});

test('the installer picker and the desktop first-run wizard show the same setup steps, from the shared list', () => {
  const shared = ops.SETUP_STEPS.map((s) => s.id);
  const list = (name) => JSON.parse(UI.match(new RegExp(`const ${name} = (\\[[^\\]]*\\])`))[1].replace(/'/g, '"'));
  // The desktop app offers the extras after the main model works (WP-U1: the first download is only the models
  // picked); the steps before the download keep the shared order.
  const wizard = list('WIZARD_STEPS_SHOWN'); const after = list('WIZARD_STEPS_AFTER');
  assert.deepEqual(picker.SETUP_STEPS_SHOWN, shared, 'installer picker');
  assert.deepEqual(wizard, shared.filter((s) => !after.includes(s)), 'desktop wizard, in order');
  assert.deepEqual([...wizard, ...after].sort(), [...shared].sort(), 'desktop wizard and after it: every step');
  for (const id of shared) assert.ok(UI.includes(`'data-step': '${id}'`), `the wizard draws step ${id}`);
  // Role sources come from the same list in both (titles shown as headings / option groups).
  assert.match(fs.readFileSync(path.join(ROOT, 'node', 'engine', 'picker.js'), 'utf8'), /requireCoreOps\(\)\.ROLE_SOURCES/);
  assert.match(fs.readFileSync(path.join(ROOT, 'packages', 'core-runtime', 'main.js'), 'utf8'), /sources: ops\.ROLE_SOURCES/);
  assert.deepEqual(ops.ROLE_SOURCES.map((s) => s.id), ['found', 'recommended', 'search', 'uncensored', 'none']);
});

test('a front end that drops an action makes this test fail (checked against a copy)', () => {
  const desk = desktopActions().filter((a) => a !== 'memory.edit');
  assert.notDeepEqual(desk, tuiActions());
});
