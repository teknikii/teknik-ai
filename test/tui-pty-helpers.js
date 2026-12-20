'use strict';
// Run a command in a real pseudo terminal (util-linux `script`), the way `curl ... | bash` runs the installer:
// stdin of the command is a PIPE (here: an empty one) while /dev/tty is the terminal. Keys are written to
// `script`'s stdin, which the pty delivers to /dev/tty. The TUI writes its latest screen to TEKNIK_TUI_FRAMES,
// so tests can wait for text on the actual screen.
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const KEYS = { up: '\x1b[A', down: '\x1b[B', right: '\x1b[C', left: '\x1b[D', enter: '\r', esc: '\x1b', space: ' ', tab: '\t', home: '\x1b[H', end: '\x1b[F', pgup: '\x1b[5~', pgdn: '\x1b[6~', backspace: '\x7f', ctrlc: '\x03' };
const sh = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

function runPty(argv, { env = {}, cols = 110, rows = 32, dir, pipeStdin = true } = {}) {
  const frames = path.join(dir, `frames-${process.hrtime.bigint()}.txt`);
  const cmd = `stty cols ${cols} rows ${rows}; ${pipeStdin ? 'cat /dev/null | ' : ''}${argv.map(sh).join(' ')}`;
  const child = spawn('script', ['-qec', cmd, '/dev/null'], { env: { ...process.env, TERM: 'xterm-256color', TEKNIK_TUI_FRAMES: frames, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  let out = ''; let err = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { err += d; });
  const exited = new Promise((resolve) => child.on('exit', (code) => resolve(code)));
  const screen = () => { try { return fs.readFileSync(frames, 'utf8'); } catch { return ''; } };
  const api = {
    child, exited, screen, frames,
    get output() { return out; }, get stderr() { return err; },
    async waitFor(text, ms = 15000) {
      const t0 = Date.now();
      for (;;) {
        const s = screen();
        if (typeof text === 'string' ? s.includes(text) : text.test(s)) return s;
        if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${text}\n--- screen ---\n${s}\n--- output tail ---\n${out.slice(-1500)}\n${err}`);
        await new Promise((r) => setTimeout(r, 40));
      }
    },
    async press(...keys) {
      for (const k of keys) { child.stdin.write(KEYS[k] !== undefined ? KEYS[k] : k); await new Promise((r) => setTimeout(r, 60)); }
    },
    kill() { try { child.kill('SIGKILL'); } catch { /* gone */ } },
  };
  return api;
}

module.exports = { runPty, KEYS };
