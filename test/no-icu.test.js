'use strict';
// Teknik Core on Android runs on nodejs-mobile, built without ICU: a regular expression with a Unicode property escape
// (\p{L}, \p{White_Space}, ...) throws "Invalid property name" there. The first Android CI run failed setting Core up
// on the phone because of one (the Crew name check). Code that runs in Teknik Core (the Core pack: core, packages,
// node) must not use \p{...}, except inside a guarded `new RegExp` with a fallback.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const DIRS = ['core', 'packages', 'node'];
const SKIP = new Set(['node_modules', 'vendor', 'dist', '.git']);

function* files(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) yield* files(p);
    else if (/\.(c|m)?js$/.test(e.name)) yield p;
  }
}

test('no \\p{...} regular expression literals in code that runs in Teknik Core', () => {
  const found = [];
  for (const d of DIRS) {
    for (const f of files(path.join(ROOT, d))) {
      const lines = fs.readFileSync(f, 'utf8').split('\n');
      lines.forEach((line, i) => {
        if (!/\\[pP]\{/.test(line)) return;
        // Allowed: a string handed to a guarded new RegExp (try/catch with a fallback), or a comment.
        if (/new RegExp\(/.test(line) && /try\s*\{/.test(line)) return;
        if (/^\s*(\/\/|\*)/.test(line)) return;
        found.push(`${path.relative(ROOT, f)}:${i + 1}: ${line.trim().slice(0, 120)}`);
      });
    }
  }
  assert.deepEqual(found, [], `\\p{...} breaks Teknik Core on Android (Node without ICU):\n${found.join('\n')}`);
});

test('Crew names: the check without Unicode property escapes accepts names in any script and refuses punctuation', () => {
  const { _nameOk } = require('../core/crew/index.js');
  const plain = (n) => _nameOk(n, { unicode: false });
  for (const n of ['Ana', 'Zoë', 'José María', '李明', 'Ольга', 'Bob-2', "O'Neil", 'R2.D2', 'وليد', '7 of 9']) {
    assert.equal(plain(n), true, `${n} accepted`);
    assert.equal(_nameOk(n), true, `${n} accepted with full Unicode`);
  }
  for (const n of ['', '-x', ' a', '!bang', 'a<b', 'semi;colon', 'tab\there', '“quoted”', 'a—b', '¿qué']) {
    assert.equal(plain(n), false, `${JSON.stringify(n)} refused`);
  }
});
