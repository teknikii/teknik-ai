'use strict';
// The computer's files search (node/engine/search.js, docs/contracts.md section 34) is a copy of the remote helper's
// (packages/cli/remote/search.js, section 33), so both give the same hits. The Engine installs without the CLI
// package, hence the copy; this keeps the two identical. Change packages/cli/remote first, then copy it over.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
for (const name of ['search.js', 'gitignore.js']) {
  test(`node/engine/${name} is the same file as packages/cli/remote/${name}`, () => {
    const a = fs.readFileSync(path.join(ROOT, 'packages', 'cli', 'remote', name), 'utf8');
    const b = fs.readFileSync(path.join(ROOT, 'node', 'engine', name), 'utf8');
    assert.ok(a === b, `copy it again: cp packages/cli/remote/${name} node/engine/${name}`);
  });
}
