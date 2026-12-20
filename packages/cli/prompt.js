'use strict';
// Plain numbered prompts (no full-screen UI): questions go to stderr so --json output on stdout stays clean.
// Without a terminal (pipe, CI) or with TEKNIK_NO_TUI=1 and no terminal, a prompt is a usage error naming the flag
// to pass instead.
const readline = require('readline');
const { usage, CliError, EXIT } = require('./errors');

class Prompter {
  constructor({ input = process.stdin, output = process.stderr, interactive, signal } = {}) {
    this.input = input;
    if (signal) signal.addEventListener('abort', () => this.close(), { once: true });
    this.output = output;
    this.interactive = interactive === undefined ? !!(input.isTTY && output.isTTY) : interactive;
    this.lines = null;
  }

  // Reads one line. Works on a TTY and on a scripted stream (tests feed answers through a pipe with interactive set).
  line(question) {
    if (!this.interactive) return Promise.reject(usage('This needs an answer, but there is no terminal to ask in.'));
    if (!this.rl) {
      this.rl = readline.createInterface({ input: this.input, terminal: false });
      this.queue = []; this.waiting = [];
      this.rl.on('line', (l) => { const w = this.waiting.shift(); if (w) w.resolve(l); else this.queue.push(l); });
      this.rl.on('close', () => { this.closed = true; for (const w of this.waiting.splice(0)) w.reject(new CliError('Stopped.', { type: 'interrupted', exit: EXIT.interrupted })); });
    }
    this.output.write(question);
    if (this.queue.length) return Promise.resolve(this.queue.shift());
    if (this.closed) return Promise.reject(new CliError('Stopped.', { type: 'interrupted', exit: EXIT.interrupted }));
    return new Promise((resolve, reject) => this.waiting.push({ resolve, reject }));
  }

  async ask(question, { def, required = false, need } = {}) {
    if (!this.interactive) throw usage(`${question.replace(/[:?]\s*$/, '')} is needed${need ? `: pass ${need}` : ''}.`);
    for (;;) {
      const a = (await this.line(`${question}${def ? ` [${def}]` : ''} `)).trim();
      if (a) return a;
      if (def !== undefined) return def;
      if (!required) return '';
      this.output.write('Please type an answer.\n');
    }
  }

  // choices: [{label, value, hint}]. Returns the chosen value. Nothing is preselected unless def is given.
  async choose(question, choices, { def, need } = {}) {
    if (!this.interactive) throw usage(`${question.replace(/[:?]\s*$/, '')}: there is no terminal to ask in${need ? `, pass ${need}` : ''}.`);
    this.output.write(`${question}\n`);
    choices.forEach((c, i) => this.output.write(`  ${i + 1}. ${c.label}${c.hint ? `  (${c.hint})` : ''}\n`));
    for (;;) {
      const a = (await this.line(`Choose 1-${choices.length}${def !== undefined ? ` [${choices.findIndex((c) => c.value === def) + 1}]` : ''}: `)).trim();
      if (!a && def !== undefined) return def;
      const n = Number(a);
      if (Number.isInteger(n) && n >= 1 && n <= choices.length) return choices[n - 1].value;
      const byName = choices.find((c) => String(c.value) === a);
      if (byName) return byName.value;
      this.output.write('Type the number of your choice.\n');
    }
  }

  async confirm(question, { def = false, need } = {}) {
    if (!this.interactive) throw usage(`${question.replace(/[:?]\s*$/, '')}: there is no terminal to ask in${need ? `, pass ${need}` : ''}.`);
    const a = (await this.line(`${question} ${def ? '[Y/n]' : '[y/N]'} `)).trim().toLowerCase();
    if (!a) return def;
    return a === 'y' || a === 'yes';
  }

  // A secret: on a TTY the typed characters are not echoed.
  async secret(question, { need } = {}) {
    if (!this.interactive) throw usage(`${question.replace(/[:?]\s*$/, '')} is needed${need ? `: pass ${need}` : ''}.`);
    const tty = this.input.isTTY && typeof this.input.setRawMode === 'function';
    if (!tty) return (await this.line(question + ' ')).trim();
    return new Promise((resolve, reject) => {
      this.output.write(question + ' ');
      let s = '';
      const done = (fn) => { this.input.setRawMode(false); this.input.pause(); this.input.removeListener('data', on); this.output.write('\n'); fn(); };
      const on = (buf) => {
        for (const ch of buf.toString('utf8')) {
          if (ch === '\r' || ch === '\n') return done(() => resolve(s.trim()));
          if (ch === '\u0003') return done(() => reject(new CliError('Stopped.', { type: 'interrupted', exit: EXIT.interrupted })));
          if (ch === '\u007f' || ch === '\b') s = s.slice(0, -1); else s += ch;
        }
      };
      this.input.setRawMode(true); this.input.resume(); this.input.on('data', on);
    });
  }

  close() { if (this.rl) this.rl.close(); else this.closed = true; }
}

module.exports = { Prompter };
