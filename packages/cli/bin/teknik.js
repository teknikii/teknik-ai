#!/usr/bin/env node
'use strict';
// Entry point of the `teknik` command. (The repo's top-level bin/teknik.js is the Core admin tool, reachable later as
// `teknik server`; this one is packages/cli/bin/teknik.js.)
const { main } = require('../router');

const ctrl = new AbortController();
let interrupted = 0;
process.on('SIGINT', () => {
  interrupted++;
  if (interrupted > 1) process.exit(130);
  ctrl.abort(new Error('interrupted'));
});

main(process.argv.slice(2), { signal: ctrl.signal }).then((code) => {
  process.exitCode = ctrl.signal.aborted ? 130 : code;
}, (e) => {
  process.stderr.write(`teknik: ${e && e.message}\n`);
  process.exitCode = 1;
});
