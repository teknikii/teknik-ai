'use strict';
// Terminal questions that work even when the installer is piped from curl (`curl ... | bash`): stdin is the
// pipe, so we open /dev/tty ourselves as a real tty.ReadStream in raw mode and handle the keys (Enter,
// Backspace, arrows, Ctrl+C) ourselves. The old version used a plain file stream plus readline in non
// terminal mode, which left the tty in cooked mode with nobody owning it: Enter could be swallowed.
// TEKNIK_TTY_IN points at a file of typed answers instead (tests); the same key parser reads it.
const fs = require('fs');
const tty = require('tty');
// The key parser is shared with the full-screen UI (loaded on first use).
const parseKeys = (d) => require('./common').requireTui().parseKeys(d);

let input = null; let output = null; let pending = []; let waiting = null; let closed = false; let line = null;

function open() {
  if (input) return;
  closed = false; pending = [];
  if (process.env.TEKNIK_TTY_IN) {
    input = fs.createReadStream(process.env.TEKNIK_TTY_IN);
    output = process.stdout;
  } else {
    const fd = fs.openSync('/dev/tty', 'r+');
    input = new tty.ReadStream(fd);
    input.setRawMode(true);
    output = new tty.WriteStream(fs.openSync('/dev/tty', 'w'));
    process.once('exit', restore);
  }
  input.setEncoding('utf8');
  input.on('data', (d) => { for (const k of parseKeys(d)) onKey(k); });
  input.on('end', () => { closed = true; flushWaiting(null); });
  input.on('error', () => { closed = true; flushWaiting(null); });
}
function restore() { if (input && input.setRawMode) { try { input.setRawMode(false); } catch { /* closed */ } } }

function flushWaiting(v) { if (waiting) { const w = waiting; waiting = null; w(v); } }

// Line editing in raw mode: we echo what is typed, since the terminal no longer does.
function onKey(k) {
  if (k.ctrl && k.name === 'c') { echo('^C\r\n'); restore(); process.exit(130); }
  if (!waiting) { pending.push(k); return; }
  if (k.name === 'enter') { const v = line.value; echo('\r\n'); line = null; flushWaiting(v); return; }
  if (k.ctrl && k.name === 'd' && !line.value) { echo('\r\n'); line = null; flushWaiting(null); return; }
  if (k.name === 'backspace') { if (line.value) { line.value = line.value.slice(0, -1); echo('\b \b'); } return; }
  if (k.ctrl && k.name === 'u') { echo('\b \b'.repeat(line.value.length)); line.value = ''; return; }
  if (k.ch && !k.ctrl) { line.value += k.ch; echo(k.ch); }
}
const echo = (s) => { if (output && !process.env.TEKNIK_TTY_IN) output.write(s); else if (process.env.TEKNIK_TTY_IN) process.stdout.write(s.replace(/\r\n/g, '\n').replace(/\b \b/g, '')); };

function ask(question) {
  open();
  (process.env.TEKNIK_TTY_IN ? process.stdout : output).write(question);
  return new Promise((res) => {
    line = { value: '' }; waiting = res;
    while (waiting && pending.length) onKey(pending.shift());
    if (waiting && closed) { echo('\n'); line = null; flushWaiting(null); }
  });
}

function close() {
  if (!input) return;
  restore();
  try { input.destroy(); } catch { /* closed */ }
  if (output && output !== process.stdout) { try { output.end(); } catch { /* closed */ } }
  process.removeListener('exit', restore);
  input = null; output = null; pending = []; waiting = null; line = null;
}
function canAsk() {
  if (process.env.TEKNIK_TTY_IN) return true;
  try { const fd = fs.openSync('/dev/tty', 'r'); const ok = tty.isatty(fd); fs.closeSync(fd); return ok; } catch { return false; }
}

const B = (s) => (!process.env.NO_COLOR && (process.stdout.isTTY || process.env.TEKNIK_TTY_IN) ? `\x1b[1m${s}\x1b[0m` : s);
const pad = (s, n) => { s = String(s); return s.length >= n ? `${s.slice(0, n - 1)} ` : s + ' '.repeat(n - s.length); };

module.exports = { ask, close, canAsk, B, pad };
