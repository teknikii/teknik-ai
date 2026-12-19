'use strict';
// Terminal questions that work even when the installer is piped from curl: we read /dev/tty.
// TEKNIK_TTY_IN points at another file (tests).
const fs = require('fs');
const readline = require('readline');

let rl = null; let queue = []; let waiting = null; let closed = false;
function open() {
  if (rl) return;
  const input = fs.createReadStream(null, { fd: fs.openSync(process.env.TEKNIK_TTY_IN || '/dev/tty', 'r') });
  rl = readline.createInterface({ input, terminal: false });
  rl.on('line', (l) => { if (waiting) { const w = waiting; waiting = null; w(l); } else queue.push(l); });
  rl.on('close', () => { closed = true; if (waiting) { const w = waiting; waiting = null; w(null); } });
}
function ask(question) {
  open();
  process.stdout.write(question);
  if (queue.length) { const l = queue.shift(); process.stdout.write(`${l}\n`); return Promise.resolve(l); }
  if (closed) { process.stdout.write('\n'); return Promise.resolve(null); }
  return new Promise((res) => { waiting = (l) => { if (l !== null && !process.stdin.isTTY) process.stdout.write(''); res(l); }; });
}
function close() { if (rl) { rl.close(); rl = null; } queue = []; }
function canAsk() {
  if (process.env.TEKNIK_TTY_IN) return true;
  try { fs.closeSync(fs.openSync('/dev/tty', 'r')); return true; } catch { return false; }
}

const B = (s) => (process.stdout.isTTY || process.env.TEKNIK_TTY_IN ? `\x1b[1m${s}\x1b[0m` : s);
const pad = (s, n) => { s = String(s); return s.length >= n ? `${s.slice(0, n - 1)} ` : s + ' '.repeat(n - s.length); };

module.exports = { ask, close, canAsk, B, pad };
