'use strict';
// The macOS fixes of 0.10.4, as pure functions:
// 1. Computer names: the desktop app named its own computer "<host> (this computer)", which no route accepts
//    ("bad computer name", "meta.computer must be a computer name"). safeComputerName (core and the Engine's copy).
// 2. How many models: one model was "4 models ready" (roles), "0 models on your computers" and "8 models" (model server
//    ids). app/js/model-count.js and its CommonJS twin for the teknik command.
// 3. Context fitting: "request (35191 tokens) exceeds the available context size (16384 tokens)" (core/context-fit.js).
// 4. The Core pack update line (here.js packUpdate) and "this computer" next to a name (this-computer.js).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');

const ROOT = path.join(__dirname, '..');
// app/ is ES modules in a CommonJS package: load a copy as .mjs (with its imports beside it when needed).
const loadApp = (rel) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-macfix-'));
  const tmp = path.join(dir, path.basename(rel).replace(/\.js$/, '.mjs'));
  fs.writeFileSync(tmp, fs.readFileSync(path.join(ROOT, rel), 'utf8'));
  return import(pathToFileURL(tmp).href);
};

const { safeComputerName, COMPUTER_NAME } = require('../core/computer-name');
const engine = require('../node/teknik-engine');

/* ------------------------------ 1. computer names ------------------------------ */

const NAMES = [
  ['Gabriel-Mac.local (this computer)', 'Gabriel-Mac.local'],
  ['Gabriel-Mac.local', 'Gabriel-Mac.local'],
  ['Gaming PC', 'Gaming-PC'],
  ['Sam’s MacBook Pro (2)', 'Sam-s-MacBook-Pro-2'],
  ['  spaced   out  ', 'spaced-out'],
  ['Café-Büro', 'Cafe-Buro'],
  ['渡辺のMac', 'Mac'],
  ['(this computer)', 'computer'],
  ['', 'computer'],
  [null, 'computer'],
  [undefined, 'computer'],
  ['---', 'computer'],
  ['me@host_1.lan', 'me@host_1.lan'],
  ['a'.repeat(120), 'a'.repeat(80)],
  [`${'b'.repeat(79)} x`, 'b'.repeat(79)],
];

test('safeComputerName: spaces, brackets, unicode, empty and too long all become a name every route accepts', () => {
  for (const [raw, want] of NAMES) {
    const got = safeComputerName(raw);
    assert.equal(got, want, `${JSON.stringify(raw)}`);
    assert.match(got, COMPUTER_NAME, `${JSON.stringify(raw)} -> ${got}`);
  }
  assert.equal(safeComputerName('', 'my-mac'), 'my-mac', 'the fallback is used for nothing left');
  // The rule the routes use is this one (settings, engines, conversations).
  assert.equal(require('../core/settings').COMPUTER_NAME, COMPUTER_NAME);
  assert.match(fs.readFileSync(path.join(ROOT, 'core/api/engines.js'), 'utf8'), /COMPUTER_NAME: NAME_RE\b.*computer-name/);
});

test('the Engine names itself the same way (it is installed without core/)', () => {
  for (const [raw, want] of NAMES) assert.equal(engine.safeComputerName(raw), want, JSON.stringify(raw));
});

test('nodes.js keeps a safe name when an older Engine says hello with "<host> (this computer)"', () => {
  const nodes = require('../core/nodes');
  const n = { name: 'Old-Mac.local', capabilities: {}, models: [] };
  nodes.onMessage(n, { t: 'hello', name: 'Old Mac.local (this computer)', version: '0.10.1', models: ['qwen', 'main'], capabilities: { tools: [], local: true, installed: { count: 1, names: ['Qwen'], loaded: 1, ctx: { main: 16384, qwen: 16384, 'bad key!': 5 } } } });
  assert.equal(n.name, 'Old-Mac.local');
  assert.match(n.name, COMPUTER_NAME);
  assert.equal(n.capabilities.local, true);
  assert.deepEqual(n.capabilities.installed, { count: 1, names: ['Qwen'], loaded: 1, ctx: { main: 16384, qwen: 16384 } });
  // No name in the hello: the token's name stays.
  nodes.onMessage(n, { t: 'hello', version: '0.10.1', models: [] });
  assert.equal(n.name, 'Old-Mac.local');
  // A models frame refreshes what the computer has.
  nodes.onMessage(n, { t: 'models', models: ['qwen'], installed: { count: 2, names: ['Qwen', 'Gemma'], loaded: 0 } });
  assert.equal(n.capabilities.installed.count, 2);
  assert.equal(n.capabilities.installed.loaded, 0);
  // Junk is no count at all.
  assert.equal(nodes.sanitizeInstalled('lots'), null);
  assert.equal(nodes.sanitizeInstalled({ count: -3, names: ['a', 5] }).count, 1);
});

/* ------------------------------ 2. how many models ------------------------------ */

// What Teknik Core reported for the owner's Mac with one model.
const MAC = { name: 'Gabriel-Mac.local', models: ['qwen3-8b-q4_k_m', 'main', 'coder', 'fast', 'vision', 'whisper', 'tts', 'image'],
  capabilities: { installed: { count: 1, names: ['Qwen3 8B'], loaded: 1 }, local: true } };
const OLD = { name: 'old-engine', models: ['qwen3-8b', 'gemma-3-4b', 'main', 'fast', 'whisper', 'tts', 'image'], capabilities: {} };

for (const [label, load] of [['app', () => loadApp('app/js/model-count.js')], ['teknik command', async () => require('../packages/cli/lib/model-count')]]) {
  test(`model count (${label}): model files, never roles or services`, async () => {
    const m = await load();
    assert.deepEqual(m.computerModels(MAC), { count: 1, loaded: 1 });
    assert.equal(m.modelsText(m.computerModels(MAC)), '1 model, loaded');
    // An Engine too old to report its store: its ids without roles and services.
    assert.deepEqual(m.computerModels(OLD), { count: 2, loaded: null });
    assert.equal(m.modelsText(m.computerModels(OLD)), '2 models');
    assert.deepEqual(m.countModels([MAC, OLD]), { count: 3, loaded: null });
    assert.deepEqual(m.countModels([MAC, { ...MAC, name: 'b', capabilities: { installed: { count: 3, loaded: 0 } } }]), { count: 4, loaded: 1 });
    assert.equal(m.modelsText({ count: 4, loaded: 1 }), '4 models, 1 loaded');
    assert.equal(m.modelsText({ count: 3, loaded: 0 }), '3 models');
    assert.equal(m.modelsText({ count: 0, loaded: null }), 'No models yet');
    assert.deepEqual(m.countModels([]), { count: 0, loaded: null });
    // Offline computers have none right now; the flat shape of /api/engines and /api/computers works too.
    assert.deepEqual(m.computerModels({ name: 'x', offline: true, models: [] }), { count: 0, loaded: null });
    assert.deepEqual(m.computerModels({ name: 'x', online: true, installed: { count: 2, loaded: 2 } }), { count: 2, loaded: 2 });
  });
}

test('the app and the teknik command count the same for the same computers', async () => {
  const a = await loadApp('app/js/model-count.js');
  const c = require('../packages/cli/lib/model-count');
  const sets = [[MAC], [OLD], [MAC, OLD], [], [{ name: 'z', models: ['main', 'teknik', 'teknik-fast', 'x'] }]];
  for (const s of sets) {
    assert.deepEqual(a.countModels(s), c.countModels(s));
    assert.equal(a.modelsText(a.countModels(s)), c.modelsText(c.countModels(s)));
  }
  assert.deepEqual(c.modelNames(MAC), ['Qwen3 8B']);
  assert.deepEqual(c.modelNames(OLD), ['qwen3-8b', 'gemma-3-4b']);
});

/* ------------------------------ 3. context fitting (16k) ------------------------------ */

const fit = require('../core/context-fit');
const CTX = 16384;
const words = (n, w = 'word') => Array.from({ length: n }, (_, i) => `${w}${i}`).join(' ');
// A long Hands-on chat like the owner's: a big system prompt, many turns with long tool results, then "yes".
function longChat() {
  const msgs = [{ role: 'system', content: `You are Teknik. Hands-on mode. ${words(1500, 'rule')}` }];
  for (let t = 0; t < 14; t++) {
    msgs.push({ role: 'user', content: `Step ${t}: ${words(60, 'ask')}` });
    msgs.push({ role: 'assistant', content: '', tool_calls: [{ id: `c${t}`, type: 'function', function: { name: 'pc_shell', arguments: '{"command":"brew install python"}' } }] });
    msgs.push({ role: 'tool', tool_call_id: `c${t}`, content: `output ${t}\n${words(900, 'log')}` });
    msgs.push({ role: 'assistant', content: `Done with step ${t}. ${words(400, 'say')}` });
  }
  msgs.push({ role: 'user', content: 'yes' });
  return msgs;
}

test('context: a 35k-token chat fits a 16k model; system prompt and the latest turn stay, oldest turns go first', () => {
  const msgs = longChat();
  const before = fit.estimateTokens(msgs);
  assert.ok(before > 35000, `the test chat is big (${before})`);
  const r = fit.fitMessages(msgs, { ctx: CTX });
  assert.equal(r.fits, true);
  assert.ok(r.tokens <= CTX - fit.reserveFor(CTX), `${r.tokens} fits with room to answer`);
  assert.equal(r.messages[0].role, 'system');
  assert.match(r.messages[0].content, /^You are Teknik\. Hands-on mode\./, 'the system prompt stays');
  assert.match(r.messages[0].content, /oldest messages of this chat were left out/);
  assert.deepEqual(r.messages.at(-1), { role: 'user', content: 'yes' }, 'the latest user turn stays');
  assert.ok(r.dropped.length > 0 && r.shortened > 0);
  // Whole turns: every tool result still has its call, and the kept part starts at a user message.
  assert.equal(r.messages[1].role, 'user');
  const calls = new Set(r.messages.flatMap((m) => (m.tool_calls || []).map((t) => t.id)));
  for (const m of r.messages) if (m.role === 'tool') assert.ok(calls.has(m.tool_call_id), `result ${m.tool_call_id} has its call`);
  // The newest earlier turns are the ones kept.
  const steps = r.messages.filter((m) => m.role === 'user' && /^Step /.test(m.content)).map((m) => Number(/^Step (\d+)/.exec(m.content)[1]));
  assert.equal(steps.at(-1), 13);
  assert.deepEqual(steps, Array.from({ length: steps.length }, (_, i) => 14 - steps.length + i), 'a run of the newest steps');
  assert.ok(!steps.includes(0), 'step 0 went first');
  // The input is untouched.
  assert.equal(msgs.length, longChat().length);
  assert.equal(fit.estimateTokens(msgs), before);
});

test('context: a request that already fits is sent as it is', () => {
  const msgs = [{ role: 'system', content: 'Short.' }, { role: 'user', content: 'hi' }];
  const r = fit.fitMessages(msgs, { ctx: CTX });
  assert.equal(r.fits, true); assert.deepEqual(r.messages, msgs); assert.equal(r.dropped.length, 0);
  // No context known: nothing is cut.
  assert.equal(fit.fitMessages(longChat(), {}).fits, true);
});

test('context: a long tool result in the latest turn is shortened before giving up; a pending tool call stays', () => {
  const msgs = [{ role: 'system', content: 'Sys.' }, { role: 'user', content: 'list everything' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'a', type: 'function', function: { name: 'pc_shell', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'a', content: words(30000, 'file') }];
  const r = fit.fitMessages(msgs, { ctx: CTX });
  assert.equal(r.fits, true);
  assert.equal(r.messages.length, 4, 'the call and its result stay');
  assert.match(r.messages[3].content, /characters left out to fit the model's context/);
});

test('context: when even the newest turn cannot fit, say so plainly (start a new chat or pick a bigger model)', () => {
  const msgs = [{ role: 'system', content: 'Sys.' }, { role: 'user', content: words(30000, 'paste') }];
  const r = fit.fitMessages(msgs, { ctx: CTX });
  assert.equal(r.fits, false);
  const text = fit.tooLongMessage({ tokens: r.tokens, limit: r.limit, ctx: CTX, model: 'main' });
  assert.match(text, /too long for the model main/);
  assert.match(text, /Start a new chat, or pick a model with a longer context/);
  assert.doesNotMatch(text, /backend|exceeds the available/);
});

test('context: a screenshot after a tool result is not the latest user turn; the person\'s message and the calls stay', () => {
  const msgs = longChat(); msgs.pop();
  msgs.push({ role: 'user', content: 'open the settings page' });
  msgs.push({ role: 'assistant', content: '', tool_calls: [{ id: 's1', type: 'function', function: { name: 'computer_screenshot', arguments: '{}' } }] });
  msgs.push({ role: 'tool', tool_call_id: 's1', content: `screenshot taken\n${words(250, 'pixel')}` });
  msgs.push(Object.defineProperty({ role: 'user', content: [{ type: 'text', text: 'The screenshot from computer_screenshot (s1).' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AA' } }] }, '_see', { value: true }));
  const r = fit.fitMessages(msgs, { ctx: CTX });
  assert.equal(r.fits, true);
  const ask = r.messages.findIndex((m) => m.content === 'open the settings page');
  assert.ok(ask > 0, 'the person\'s latest message stays');
  const res = r.messages.find((m) => m.tool_call_id === 's1');
  assert.ok(res && !/left out/.test(res.content), 'this turn\'s tool result stays whole (older turns are cut first)');
  assert.equal(r.messages.at(-1).content[1].type, 'image_url');
});

test('context: the summary takes the place of the turns left out', () => {
  const r = fit.fitMessages(longChat(), { ctx: CTX, summary: 'They installed Homebrew and Python.' });
  assert.equal(r.fits, true);
  assert.match(r.messages[0].content, /Summary of the earlier part of this chat[^]*They installed Homebrew and Python\./);
});

test('context: the model server\'s own refusal names the size', () => {
  assert.deepEqual(fit.parseOverflow('request (35191 tokens) exceeds the available context size (16384 tokens), try increasing it'), { needed: 35191, ctx: 16384 });
  assert.deepEqual(fit.parseOverflow('model backend error: request (20000 tokens) exceeds the available context size (8192 tokens)'), { needed: 20000, ctx: 8192 });
  assert.equal(fit.parseOverflow('the model crashed'), null);
  assert.equal(fit.reserveFor(16384), 3277);
  assert.equal(fit.reserveFor(16384, 1000), 1000);
});

/* ------------------------------ 4. the Core pack and "this computer" ------------------------------ */

test('here.js: a newer Teknik Core comes with the app (downloading, ready), never for the same or a newer pack', async () => {
  // here.js imports render.js and models-ui.js: load the folder's copy.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-macfix-here-'));
  for (const f of fs.readdirSync(path.join(ROOT, 'app/js'))) if (f.endsWith('.js')) fs.writeFileSync(path.join(dir, f.replace(/\.js$/, '.mjs')), fs.readFileSync(path.join(ROOT, 'app/js', f), 'utf8').replace(/from '\.\/([\w-]+)\.js'/g, "from './$1.mjs'"));
  globalThis.window = globalThis.window || {}; globalThis.document = globalThis.document || { createElement: () => ({}) };
  const h = await import(pathToFileURL(path.join(dir, 'here.mjs')).href);
  assert.deepEqual(h.packUpdate({ on: true, packVersion: '0.10.1', appVersion: '0.10.3', updateReady: false }), { from: '0.10.1', to: '0.10.3', ready: false });
  assert.equal(h.packUpdate({ on: true, packVersion: '0.10.1', appVersion: '0.10.3', updateReady: true }).ready, true);
  assert.equal(h.packUpdate({ on: true, packVersion: '0.10.3', appVersion: '0.10.3' }), null);
  assert.equal(h.packUpdate({ on: true, packVersion: '0.10.10', appVersion: '0.10.9' }), null, 'numbers, not text');
  assert.equal(h.packUpdate({ on: false, packVersion: '0.10.1', appVersion: '0.10.3' }), null);
  assert.equal(h.packUpdate(null), null);
  assert.match(h.packUpdateText({ from: '0.10.1', to: '0.10.3', ready: true }), /Version 0\.10\.1\. Version 0\.10\.3 is downloaded: restart Teknik Core to use it\./);
  // A Teknik Core's own page never runs This computer itself, even with window.__TAURI__ there.
  globalThis.window.__TAURI__ = { core: { invoke: async () => null } };
  assert.equal(h.hereAvailable(), true);
  h.setServedByCore(true);
  assert.equal(h.hereAvailable(), false);
  delete globalThis.window.__TAURI__;
});

test('"this computer" is a label beside the name, only when the page talks to a Core on this machine', async () => {
  const t = await loadApp('app/js/this-computer.js');
  const here = { hostname: '127.0.0.1' }; const phone = { hostname: '192.168.1.20' };
  assert.equal(t.isThisComputer({ name: 'Mac.local', local: true }, here), true);
  assert.equal(t.isThisComputer({ name: 'Mac.local', capabilities: { local: true } }, { hostname: 'localhost' }), true);
  assert.equal(t.isThisComputer({ name: 'Mac.local', local: true }, phone), false, 'from a phone it is that computer, not this one');
  assert.equal(t.isThisComputer({ name: 'vps', local: false }, here), false);
  assert.equal(t.computerLabel({ name: 'Mac.local', local: true }, here), 'Mac.local (this computer)');
  assert.equal(t.computerLabel({ name: 'Mac.local', local: true }, phone), 'Mac.local');
});

test('a project saved under "<host> (this computer)" opens on the renamed computer; one entry per folder', async () => {
  const store = new Map();
  globalThis.localStorage = { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)) };
  try {
    const w = await loadApp('app/js/web-projects.js');
    store.set('teknik.web.projects', JSON.stringify([
      { kind: 'computer', computer: 'Mac mini (this computer)', root: 'workspace', path: 'app', name: 'app' },
      { kind: 'computer', computer: 'vps', root: 'workspace', path: '', name: 'vps' }]));
    assert.deepEqual(w.recentProjects().map((p) => p.computer), ['Mac-mini', 'vps']);
    // Opening it again under the new name replaces the old entry.
    const list = w.rememberProject({ kind: 'computer', computer: 'Mac-mini', root: 'workspace', path: 'app', name: 'app' });
    assert.deepEqual(list.map((p) => p.computer), ['Mac-mini', 'vps']);
  } finally { delete globalThis.localStorage; }
});
