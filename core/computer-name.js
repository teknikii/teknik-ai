'use strict';
// Computer names (contracts section 31): 1 to 80 letters, numbers, dots, dashes, underscores or @. Every route that
// takes a computer (conversations meta.computer, settings default_computer, /api/engines/:name, files, sessions)
// checks this, so a computer must never be named anything else. safeComputerName turns any name (a hostname with
// spaces, brackets or accents, an old "<host> (this computer)" name, nothing at all) into one that passes.
// node/teknik-engine.js keeps its own copy (an Engine is installed on its own); test/computer-name.test.js checks
// that both give the same answers.

const COMPUTER_NAME = /^[\w.@-]{1,80}$/;
const OLD_LABEL = /\s*\(this computer\)\s*$/i;

function safeComputerName(raw, fallback = 'computer') {
  let s = String(raw == null ? '' : raw).replace(OLD_LABEL, '');
  // Letters with accents keep their letter (é -> e); anything else that is not allowed becomes a dash.
  s = s.normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
  s = s.replace(/[^\w.@-]+/g, '-').replace(/-{2,}/g, '-').replace(/^[-.]+/, '').slice(0, 80).replace(/[-.]+$/, '');
  return COMPUTER_NAME.test(s) ? s : fallback;
}

module.exports = { COMPUTER_NAME, safeComputerName };
