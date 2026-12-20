'use strict';
// @teknik/tui: a small, dependency-free terminal UI for Teknik Core (MIT).
//
//  - Reads keys from /dev/tty in raw mode, so it works when stdin is a pipe (`curl ... | bash`).
//  - Draws on the alternate screen and always restores the terminal (exit, Ctrl+C, crash).
//  - Views are a stack: the top view gets the keys; overlays (dialogs) draw on top of the view below.
//  - Keys that arrive while a view is busy (loading something) wait in a queue, so typed-ahead input is
//    applied in order, never to the wrong screen.
//  - Teknik colors (teal accent); NO_COLOR or a dumb terminal turns colors off.
const fs = require('fs');
const tty = require('tty');
const { EventEmitter } = require('events');

// ---------------------------------------------------------------- styling
const ESC = '\x1b[';
function makeStyle(on) {
  const w = (open, close) => (s) => (on ? `${ESC}${open}m${s}${ESC}${close}m` : String(s));
  return {
    on,
    bold: w('1', '22'), dim: w('2', '22'), inverse: w('7', '27'), underline: w('4', '24'),
    accent: w('38;5;79', '39'), accentBg: w('48;5;30;38;5;231', '49;39'), muted: w('38;5;245', '39'),
    good: w('38;5;78', '39'), warn: w('38;5;221', '39'), bad: w('38;5;203', '39'), title: w('1;38;5;79', '22;39'),
  };
}
const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]/g;
const strip = (s) => String(s).replace(ANSI_RE, '');
const vlen = (s) => strip(s).length;
// Cut a styled string to `width` visible characters (keeps escape codes, adds a reset if cut).
function cut(s, width) {
  s = String(s);
  if (vlen(s) <= width) return s;
  let out = ''; let n = 0; let i = 0;
  while (i < s.length && n < width - 1) {
    if (s[i] === '\x1b') { const m = s.slice(i).match(/^\x1b\[[0-9;?]*[A-Za-z]/); if (m) { out += m[0]; i += m[0].length; continue; } }
    out += s[i]; i++; n++;
  }
  return `${out}~\x1b[0m`;
}
// Word-wrap plain text to `width` columns (long words are cut).
function wrap(text, width) {
  const out = [];
  for (const para of String(text).split('\n')) {
    let line = '';
    for (const w of para.split(/\s+/).filter((x, i, a) => x || a.length === 1)) {
      if (!line) line = w; else if (line.length + 1 + w.length <= width) line += ` ${w}`; else { out.push(line); line = w; }
      while (line.length > width) { out.push(line.slice(0, width)); line = line.slice(width); }
    }
    out.push(line);
  }
  return out;
}
const padTo = (s, width) => { s = cut(s, width); return s + ' '.repeat(Math.max(0, width - vlen(s))); };
const fmtBytes = (b) => (b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : b >= 1e6 ? `${(b / 1e6).toFixed(0)} MB` : `${Math.max(0, Math.round((b || 0) / 1e3))} KB`);
const fmtTime = (s) => (!Number.isFinite(s) || s < 0 ? '--' : s >= 3600 ? `${Math.floor(s / 3600)}h${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}m` : s >= 60 ? `${Math.floor(s / 60)}m${String(Math.floor(s % 60)).padStart(2, '0')}s` : `${Math.round(s)}s`);

// ---------------------------------------------------------------- keys
// Turn raw input into key objects: {name, ch?, ctrl?}. Several keys can arrive in one chunk.
function parseKeys(data) {
  const s = String(data); const keys = []; let i = 0;
  const SEQ = [
    ['\x1b[A', 'up'], ['\x1bOA', 'up'], ['\x1b[B', 'down'], ['\x1bOB', 'down'], ['\x1b[C', 'right'], ['\x1bOC', 'right'], ['\x1b[D', 'left'], ['\x1bOD', 'left'],
    ['\x1b[H', 'home'], ['\x1bOH', 'home'], ['\x1b[1~', 'home'], ['\x1b[7~', 'home'], ['\x1b[F', 'end'], ['\x1bOF', 'end'], ['\x1b[4~', 'end'], ['\x1b[8~', 'end'],
    ['\x1b[5~', 'pageup'], ['\x1b[6~', 'pagedown'], ['\x1b[3~', 'delete'], ['\x1b[Z', 'shift-tab'], ['\x1b[2~', 'insert'],
  ];
  while (i < s.length) {
    const rest = s.slice(i);
    const seq = SEQ.find(([q]) => rest.startsWith(q));
    if (seq) { keys.push({ name: seq[1] }); i += seq[0].length; continue; }
    const c = s[i];
    if (c === '\x1b') {
      const m = rest.match(/^\x1b\[[0-9;]*[A-Za-z~]/); // unknown CSI sequence: skip it whole
      if (m) { i += m[0].length; continue; }
      keys.push({ name: 'escape' }); i++; continue;
    }
    if (c === '\r' || c === '\n') { keys.push({ name: 'enter' }); i += (c === '\r' && s[i + 1] === '\n') ? 2 : 1; continue; }
    if (c === '\t') { keys.push({ name: 'tab' }); i++; continue; }
    if (c === '\x7f' || c === '\b') { keys.push({ name: 'backspace' }); i++; continue; }
    if (c === '\x03') { keys.push({ name: 'c', ctrl: true }); i++; continue; }
    if (c === '\x04') { keys.push({ name: 'd', ctrl: true }); i++; continue; }
    if (c === '\x15') { keys.push({ name: 'u', ctrl: true }); i++; continue; }
    if (c === '\x01') { keys.push({ name: 'home' }); i++; continue; }
    if (c === '\x05') { keys.push({ name: 'end' }); i++; continue; }
    if (c === '\x0c') { keys.push({ name: 'l', ctrl: true }); i++; continue; }
    const cp = s.codePointAt(i); const ch = String.fromCodePoint(cp);
    if (cp < 32) { i += 1; continue; }
    keys.push({ name: ch === ' ' ? 'space' : ch.length === 1 && /[a-z]/i.test(ch) ? ch.toLowerCase() : ch, ch, shift: ch !== ch.toLowerCase() });
    i += ch.length;
  }
  return keys;
}

// ---------------------------------------------------------------- terminal
// Opens /dev/tty (or test streams). input: readable emitting 'data'; output: writable with columns/rows.
function canTui() {
  if (process.env.TEKNIK_NO_TUI === '1' || process.env.TERM === 'dumb') return false;
  if (process.env.TEKNIK_TUI_TEST) return true;
  try { const fd = fs.openSync('/dev/tty', 'r+'); const ok = tty.isatty(fd); fs.closeSync(fd); return ok; } catch { return false; }
}

class Term extends EventEmitter {
  constructor({ input, output, color } = {}) {
    super();
    this.input = input; this.output = output;
    this.style = makeStyle(color !== undefined ? color : !process.env.NO_COLOR && process.env.TERM !== 'dumb');
    this.stack = []; this.queue = []; this.busy = 0; this.started = false; this.lastFrame = []; this.toastMsg = null; this.frames = 0;
    this._onData = (d) => this.feed(d);
    this._onResize = () => this.render();
  }

  static open(opts = {}) {
    if (opts.input) return new Term(opts);
    const fd = fs.openSync('/dev/tty', 'r+');
    const input = new tty.ReadStream(fd);
    const output = new tty.WriteStream(fs.openSync('/dev/tty', 'w'));
    return new Term({ input, output, ...opts });
  }

  get cols() { return Math.max(40, (this.output && this.output.columns) || 100); }
  get rows() { return Math.max(12, (this.output && this.output.rows) || 30); }

  start({ altScreen = true } = {}) {
    if (this.started) return this;
    this.started = true;
    if (this.input.setRawMode) this.input.setRawMode(true);
    if (this.input.resume) this.input.resume();
    if (this.input.setEncoding) this.input.setEncoding('utf8');
    this.input.on('data', this._onData);
    if (this.output.on) this.output.on('resize', this._onResize);
    this.alt = altScreen;
    this.write(`${altScreen ? '\x1b[?1049h' : ''}\x1b[?25l`);
    // Always give the terminal back, whatever happens.
    this._restore = () => this.stop();
    this._crash = (e) => { this.stop(); console.error(e && e.stack ? e.stack : e); process.exit(1); };
    process.once('exit', this._restore);
    process.once('SIGTERM', this._restore);
    process.once('uncaughtException', this._crash);
    return this;
  }

  stop() {
    if (!this.started) return;
    this.started = false;
    this.input.removeListener('data', this._onData);
    if (this.output.removeListener) this.output.removeListener('resize', this._onResize);
    this.write(`\x1b[0m\x1b[?25h${this.alt ? '\x1b[?1049l' : ''}`);
    if (this.input.setRawMode) { try { this.input.setRawMode(false); } catch { /* closed */ } }
    if (this.input.pause) this.input.pause();
    if (this.input.destroy && this.input !== process.stdin) { try { this.input.destroy(); } catch { /* closed */ } }
    process.removeListener('exit', this._restore);
    process.removeListener('SIGTERM', this._restore);
    process.removeListener('uncaughtException', this._crash);
    if (this._toastTimer) clearTimeout(this._toastTimer);
  }

  write(s) { if (this.output && this.output.write) this.output.write(s); }

  // Give the terminal to something else for a while (a command, another program) and take it back after. Unlike
  // stop(), the input stream stays open, so the caller can read from it meanwhile (cooked mode, cursor shown).
  suspend() {
    if (!this.started || this.suspended) return;
    this.suspended = true;
    this.input.removeListener('data', this._onData);
    this.write(`\x1b[0m\x1b[?25h${this.alt ? '\x1b[?1049l' : ''}`);
    if (this.input.setRawMode) { try { this.input.setRawMode(false); } catch { /* closed */ } }
  }

  resume() {
    if (!this.suspended) return;
    this.suspended = false;
    if (this.input.setRawMode) { try { this.input.setRawMode(true); } catch { /* closed */ } }
    if (this.input.setEncoding) this.input.setEncoding('utf8');
    this.input.removeListener('data', this._onData);
    this.input.on('data', this._onData);
    if (this.input.resume) this.input.resume();
    this.write(`${this.alt ? '\x1b[?1049h' : ''}\x1b[?25l\x1b[2J`);
    this.render();
  }

  feed(data) {
    for (const k of parseKeys(data)) {
      if (k.ctrl && k.name === 'c') { this.emit('interrupt'); this.stop(); if (this.listenerCount('interrupt') === 0) process.exit(130); return; }
      this.queue.push(k);
    }
    this.drain();
  }

  // Hand queued keys to the top view, one by one, but only while nothing is loading.
  drain() {
    if (this._draining) return;
    this._draining = true;
    try {
      while (this.queue.length && !this.busy && this.stack.length) {
        const k = this.queue.shift();
        const v = this.stack[this.stack.length - 1];
        if (v.onKey) v.onKey(k);
        this.render();
      }
    } finally { this._draining = false; }
  }

  // Run an async task with input held back; the view shows `label` while it runs.
  async work(label, fn) {
    this.busy++; this.busyLabel = label; this.render();
    try { return await fn(); } finally { this.busy--; if (!this.busy) this.busyLabel = null; this.render(); setImmediate(() => this.drain()); }
  }

  push(view) { this.stack.push(view); this.render(); setImmediate(() => this.drain()); return view; }
  pop(view) { const i = this.stack.lastIndexOf(view); if (i >= 0) this.stack.splice(i, 1); this.render(); setImmediate(() => this.drain()); }
  replace(old, view) { const i = this.stack.lastIndexOf(old); if (i >= 0) this.stack[i] = view; else this.stack.push(view); this.render(); setImmediate(() => this.drain()); }

  toast(msg, kind = 'info', ms = 3500) {
    this.toastMsg = { msg, kind }; this.render();
    if (this._toastTimer) clearTimeout(this._toastTimer);
    this._toastTimer = setTimeout(() => { this.toastMsg = null; this.render(); }, ms);
    if (this._toastTimer.unref) this._toastTimer.unref();
  }

  // Draw the whole screen: the topmost non-overlay view, then any overlays above it.
  render() {
    if (!this.started && !process.env.TEKNIK_TUI_TEST) return;
    if (this.suspended) return;
    const W = this.cols; const H = this.rows;
    let base = this.stack.length - 1;
    while (base > 0 && this.stack[base].overlay) base--;
    let lines = base >= 0 ? this.stack[base].render(W, H, this) : [];
    for (let i = base + 1; i < this.stack.length; i++) lines = overlayBox(lines, this.stack[i].render(W, H, this), W, H, this.stack[i]);
    if (this.busy && this.busyLabel) lines = overlayBox(lines, [this.style.accent(`${spinnerFrame()} ${this.busyLabel}`)], W, H, { center: true, width: Math.min(W - 4, vlen(this.busyLabel) + 6) });
    if (this.toastMsg) {
      const t = this.toastMsg; const col = t.kind === 'error' ? this.style.bad : t.kind === 'good' ? this.style.good : this.style.accent;
      lines = lines.slice(0, H); while (lines.length < H) lines.push('');
      lines[Math.max(0, H - 2)] = col(padTo(` ${t.msg} `, W));
    }
    lines = lines.slice(0, H);
    while (lines.length < H) lines.push('');
    this.lastFrame = lines.map((l) => strip(cut(l, W)));
    this.frames++;
    // Tests and screenshots: keep the latest screen in a file (plain text, and .ansi with colors).
    if (process.env.TEKNIK_TUI_FRAMES) { try { const f = process.env.TEKNIK_TUI_FRAMES; fs.writeFileSync(`${f}.tmp`, `${this.lastFrame.join('\n')}\n`); fs.renameSync(`${f}.tmp`, f); fs.writeFileSync(`${f}.ansi.tmp`, `${lines.map((l) => `${cut(l, W)}\x1b[0m`).join('\n')}\n`); fs.renameSync(`${f}.ansi.tmp`, `${f}.ansi`); } catch { /* best effort */ } }
    this.write(`\x1b[H${lines.map((l) => `${cut(l, W)}\x1b[0m\x1b[K`).join('\r\n')}\x1b[J`);
    this.emit('frame', this.lastFrame);
  }

  // Wait until the current frame contains `text` (tests and scripted runs).
  waitFor(text, ms = 5000) {
    return new Promise((resolve, reject) => {
      const check = (f) => { if (f.join('\n').includes(text)) { this.removeListener('frame', check); clearTimeout(t); resolve(f); } };
      const t = setTimeout(() => { this.removeListener('frame', check); reject(new Error(`timed out waiting for "${text}"\n${this.lastFrame.join('\n')}`)); }, ms);
      this.on('frame', check); check(this.lastFrame);
    });
  }
}

let spinIdx = 0;
const SPIN = ['|', '/', '-', '\\'];
function spinnerFrame() { spinIdx = (spinIdx + 1) % SPIN.length; return SPIN[spinIdx]; }

// Put a boxed overlay in the middle of `under`.
function overlayBox(under, content, W, H, view = {}) {
  const lines = under.slice(0, H); while (lines.length < H) lines.push('');
  const inner = Math.min(W - 4, view.width || Math.max(30, ...content.map(vlen)) + 2);
  const boxH = Math.min(H - 2, content.length + 2);
  const top = Math.max(1, Math.floor((H - boxH) / 2)); const left = Math.max(1, Math.floor((W - inner - 2) / 2));
  const put = (row, s) => { const plain = padTo(strip(lines[row] || ''), W); lines[row] = `${plain.slice(0, left)}\x1b[0m${s}\x1b[0m${plain.slice(left + inner + 2)}`; };
  put(top, `+${'-'.repeat(inner)}+`);
  for (let i = 0; i < boxH - 2; i++) put(top + 1 + i, `|${padTo(` ${content[i] || ''}`, inner)}|`);
  put(top + boxH - 1, `+${'-'.repeat(inner)}+`);
  return lines;
}

// ---------------------------------------------------------------- list helpers
// A scrollable, filterable list model shared by select, multiselect and search.
class ListModel {
  constructor(items = []) { this.items = items; this.index = 0; this.offset = 0; this.filter = ''; this.firstEnabled(); }
  setItems(items) { this.items = items; if (this.index >= this.visible().length) this.index = Math.max(0, this.visible().length - 1); this.firstEnabled(); }
  visible() {
    const f = this.filter.toLowerCase();
    return f ? this.items.filter((it) => `${it.label} ${it.hint || ''} ${it.keywords || ''}`.toLowerCase().includes(f)) : this.items;
  }
  current() { return this.visible()[this.index]; }
  firstEnabled() { const v = this.visible(); if (v[this.index] && (v[this.index].disabled || v[this.index].heading)) { const i = v.findIndex((x) => !x.disabled && !x.heading); if (i >= 0) this.index = i; } }
  move(d) {
    const v = this.visible(); if (!v.length) return;
    let i = this.index; for (let n = 0; n < v.length; n++) { i = (i + d + v.length) % v.length; if (!v[i].disabled && !v[i].heading) break; }
    this.index = i;
  }
  jump(to) { const v = this.visible(); this.index = to === 'end' ? v.length - 1 : 0; if (v[this.index] && (v[this.index].disabled || v[this.index].heading)) this.move(to === 'end' ? -1 : 1); }
  page(d, h) { for (let n = 0; n < Math.max(1, h - 1); n++) this.move(d); }
  // Lines for a window of `h` rows; `fmt(item, selected)` renders one row.
  window(h, fmt) {
    const v = this.visible();
    if (this.index < this.offset) this.offset = this.index;
    if (this.index >= this.offset + h) this.offset = this.index - h + 1;
    this.offset = Math.max(0, Math.min(this.offset, Math.max(0, v.length - h)));
    const out = v.slice(this.offset, this.offset + h).map((it, k) => fmt(it, this.offset + k === this.index));
    if (this.offset > 0) out[0] = `${out[0]}  (more above)`;
    if (this.offset + h < v.length) out[out.length - 1] = `${out[out.length - 1]}  (more below)`;
    return out;
  }
}

// Common list keys. Returns true if handled.
function listKeys(m, k, h) {
  if (k.name === 'up' || (k.ctrl && k.name === 'p')) m.move(-1);
  else if (k.name === 'down' || (k.ctrl && k.name === 'n')) m.move(1);
  else if (k.name === 'home') m.jump('home');
  else if (k.name === 'end') m.jump('end');
  else if (k.name === 'pageup') m.page(-1, h);
  else if (k.name === 'pagedown') m.page(1, h);
  else return false;
  return true;
}

// ---------------------------------------------------------------- components
// Every component returns a promise and draws as a full screen (or an overlay with {overlay:true}).
// Common options: title, help (line under the title), frame (a function wrapping content lines).

function header(term, title, help) {
  const S = term.style; const out = [S.title(title)];
  if (help) out.push(...String(help).split('\n').map((l) => S.muted(l)));
  out.push('');
  return out;
}
function footer(term, hints) { return term.style.muted(hints.join('   ')); }

// select({title, items:[{label, hint, value, disabled, heading, badge}], filter, initial}) -> value | null (Esc)
function select(term, opts) {
  return new Promise((resolve) => {
    const m = new ListModel(opts.items);
    if (opts.initial !== undefined || opts.initialWhere) { const i = m.visible().findIndex((it) => !it.heading && (opts.initialWhere ? opts.initialWhere(it.value) : it.value === opts.initial)); if (i >= 0) m.index = i; }
    let typing = false;
    const view = {
      overlay: !!opts.overlay, width: opts.width,
      render(W, H) {
        const S = term.style; const out = opts.overlay ? [S.title(opts.title)] : header(term, opts.title, opts.help);
        if (opts.filter !== false && (typing || m.filter)) out.push(`${S.accent('/')} ${m.filter}${typing ? S.inverse(' ') : ''}`);
        const h = Math.max(3, (opts.overlay ? Math.min(H - 8, 14) : H - out.length - 3 - (opts.below ? opts.below().length + 1 : 0)));
        const width = opts.overlay ? Math.min(W - 8, opts.width || 70) : W - 2;
        if (!m.visible().length) out.push(S.muted(m.filter ? '  Nothing matches. Backspace to change the filter.' : '  Nothing here.'));
        out.push(...m.window(h, (it, sel) => {
          if (it.heading) return S.bold(it.label);
          const mark = sel ? S.accent('>') : ' ';
          const label = it.disabled ? S.muted(it.label) : sel ? S.bold(it.label) : it.label;
          const hint = it.hint ? `  ${S.muted(it.hint)}` : '';
          return cut(`${mark} ${label}${it.badge ? ` ${it.badge}` : ''}${hint}`, width);
        }));
        if (opts.below) { const b = opts.below(); out.push('', ...b); }
        if (!opts.overlay) { while (out.length < H - 1) out.push(''); out[H - 1] = footer(term, opts.keys || ['Up/Down move', 'Enter choose', opts.filter !== false ? '/ filter' : null, 'Esc back'].filter(Boolean)); }
        else out.push('', S.muted(opts.keys ? opts.keys.join('   ') : 'Up/Down move   Enter choose   Esc back'));
        return out;
      },
      onKey(k) {
        const h = Math.max(3, term.rows - 6);
        if (typing) {
          if (k.name === 'enter' || k.name === 'escape') { typing = false; if (k.name === 'escape') m.filter = ''; m.index = 0; m.firstEnabled(); return; }
          if (k.name === 'backspace') { m.filter = m.filter.slice(0, -1); m.index = 0; m.firstEnabled(); return; }
          if (listKeys(m, k, h)) return;
          if (k.ch && !k.ctrl) { m.filter += k.ch; m.index = 0; m.firstEnabled(); }
          return;
        }
        if (listKeys(m, k, h)) return;
        if (k.name === 'enter') { const it = m.current(); if (it && !it.disabled && !it.heading) { term.pop(view); resolve(it.value); } return; }
        if (k.name === 'escape' || (k.name === 'q' && opts.qQuits)) { term.pop(view); resolve(null); return; }
        if (opts.filter !== false && k.ch === '/') { typing = true; return; }
        if (opts.onKey) { const r = opts.onKey(k, m.current(), { close: (v) => { term.pop(view); resolve(v); }, setItems: (items) => { const i = m.index; m.items = items; m.index = Math.min(i, items.length - 1); } }); if (r) return; }
        // Typing a letter jumps to the next item starting with it.
        if (k.ch && /^[a-z0-9]$/i.test(k.ch) && opts.filter !== false) { const v = m.visible(); const start = m.index + 1; for (let n = 0; n < v.length; n++) { const i = (start + n) % v.length; if (!v[i].heading && !v[i].disabled && v[i].label.toLowerCase().startsWith(k.ch.toLowerCase())) { m.index = i; break; } } }
      },
    };
    term.push(view);
  });
}

// multiselect({title, items:[{label, hint, value, checked, disabled}], min}) -> [values] | null
function multiselect(term, opts) {
  return new Promise((resolve) => {
    const m = new ListModel(opts.items.map((it) => ({ ...it })));
    const view = {
      render(W, H) {
        const S = term.style; const out = header(term, opts.title, opts.help);
        out.push(...m.window(Math.max(3, H - out.length - 3), (it, sel) => {
          if (it.heading) return S.bold(it.label);
          const box = it.checked ? S.accent('[x]') : '[ ]';
          return `${sel ? S.accent('>') : ' '} ${box} ${sel ? S.bold(it.label) : it.label}${it.hint ? `  ${S.muted(it.hint)}` : ''}`;
        }));
        if (opts.summary) out.push('', opts.summary(m.items.filter((x) => x.checked)));
        while (out.length < H - 1) out.push('');
        out[H - 1] = footer(term, ['Up/Down move', 'Space toggle', 'a all', 'Enter done', 'Esc back']);
        return out;
      },
      onKey(k) {
        if (listKeys(m, k, term.rows - 6)) return;
        if (k.name === 'space') { const it = m.current(); if (it && !it.disabled) it.checked = !it.checked; return; }
        if (k.name === 'a') { const all = m.items.filter((x) => !x.disabled && !x.heading).every((x) => x.checked); for (const x of m.items) if (!x.disabled && !x.heading) x.checked = !all; return; }
        if (k.name === 'enter') {
          const picked = m.items.filter((x) => x.checked && !x.heading).map((x) => x.value);
          if (opts.min && picked.length < opts.min) { term.toast(`Pick at least ${opts.min}.`, 'error'); return; }
          term.pop(view); resolve(picked); return;
        }
        if (k.name === 'escape') { term.pop(view); resolve(null); }
      },
    };
    term.push(view);
  });
}

// Editable single-line text. Returns a state object with key handling, shared by input and search.
function lineEditor(initial = '') {
  const e = { value: String(initial), pos: String(initial).length };
  e.key = (k) => {
    if (k.name === 'left') e.pos = Math.max(0, e.pos - 1);
    else if (k.name === 'right') e.pos = Math.min(e.value.length, e.pos + 1);
    else if (k.name === 'home') e.pos = 0;
    else if (k.name === 'end') e.pos = e.value.length;
    else if (k.name === 'backspace') { if (e.pos > 0) { e.value = e.value.slice(0, e.pos - 1) + e.value.slice(e.pos); e.pos--; } }
    else if (k.name === 'delete') e.value = e.value.slice(0, e.pos) + e.value.slice(e.pos + 1);
    else if (k.ctrl && k.name === 'u') { e.value = e.value.slice(e.pos); e.pos = 0; }
    else if (k.ch && !k.ctrl) { e.value = e.value.slice(0, e.pos) + k.ch + e.value.slice(e.pos); e.pos += k.ch.length; }
    else return false;
    return true;
  };
  e.draw = (S, mask) => { const v = mask ? '*'.repeat(e.value.length) : e.value; return `${v.slice(0, e.pos)}${S.inverse(v[e.pos] || ' ')}${v.slice(e.pos + 1)}`; };
  return e;
}

// input({title, message, value, mask, validate(v) -> error string|null, placeholder}) -> string | null
function input(term, opts) {
  return new Promise((resolve) => {
    const ed = lineEditor(opts.value || ''); let err = null;
    const view = {
      overlay: opts.overlay !== false, width: opts.width || 64,
      render() {
        const S = term.style; const out = [S.title(opts.title)];
        if (opts.message) out.push(...wrap(opts.message, (opts.width || 64) - 4).map((l) => S.muted(l)));
        out.push('', `${S.accent('>')} ${ed.value || !opts.placeholder ? ed.draw(S, opts.mask) : `${S.inverse(' ')}${S.muted(opts.placeholder)}`}`);
        if (err) out.push(S.bad(err));
        out.push('', S.muted('Enter OK   Esc cancel'));
        return out;
      },
      onKey(k) {
        if (k.name === 'enter') { err = opts.validate ? opts.validate(ed.value) : null; if (!err) { term.pop(view); resolve(ed.value); } return; }
        if (k.name === 'escape') { term.pop(view); resolve(null); return; }
        if (ed.key(k)) err = null;
      },
    };
    term.push(view);
  });
}

// confirm({title, message, default:true|false, yes, no}) -> boolean
function confirm(term, opts) {
  return new Promise((resolve) => {
    let yes = opts.default !== false;
    const view = {
      overlay: true, width: opts.width || 60,
      render() {
        const S = term.style; const out = [S.title(opts.title || 'Are you sure?')];
        if (opts.message) out.push(...wrap(opts.message, (opts.width || 60) - 4));
        const y = ` ${opts.yes || 'Yes'} `; const n = ` ${opts.no || 'No'} `;
        out.push('', `${yes ? S.accentBg(y) : y}   ${!yes ? S.accentBg(n) : n}`, '', S.muted('Left/Right choose   Enter OK   y / n   Esc no'));
        return out;
      },
      onKey(k) {
        if (k.name === 'left' || k.name === 'right' || k.name === 'tab' || k.name === 'up' || k.name === 'down') yes = !yes;
        else if (k.name === 'y') { term.pop(view); resolve(true); }
        else if (k.name === 'n' || k.name === 'escape') { term.pop(view); resolve(false); }
        else if (k.name === 'enter') { term.pop(view); resolve(yes); }
      },
    };
    term.push(view);
  });
}

// message({title, lines}) -> resolves when dismissed
function message(term, opts) {
  return new Promise((resolve) => {
    const view = {
      overlay: true, width: opts.width || 72,
      render() { const S = term.style; return [S.title(opts.title), ...[].concat(opts.lines || []).flatMap((l) => wrap(l, (opts.width || 72) - 4)), '', S.muted('Enter or Esc to close')]; },
      onKey(k) { if (k.name === 'enter' || k.name === 'escape' || k.name === 'space') { term.pop(view); resolve(); } },
    };
    term.push(view);
  });
}

// search({title, help, source: async (query) => [{label, hint, value}], debounce, initialQuery, empty}) -> value | null
// Results update as you type; Up/Down move through results, Enter picks.
function search(term, opts) {
  return new Promise((resolve) => {
    const ed = lineEditor(opts.initialQuery || ''); const m = new ListModel([]);
    let loading = false; let error = null; let seq = 0; let timer = null; let more = null;
    const run = (q) => {
      const my = ++seq; loading = true; error = null; term.render();
      Promise.resolve().then(() => opts.source(q)).then((r) => {
        if (my !== seq) return;
        const items = Array.isArray(r) ? r : r.items; more = Array.isArray(r) ? null : r.more || null;
        m.setItems(items || []); m.index = 0; m.firstEnabled();
      }).catch((e) => { if (my === seq) error = e.message; }).finally(() => { if (my === seq) { loading = false; term.render(); } });
    };
    const schedule = () => { clearTimeout(timer); timer = setTimeout(() => run(ed.value), opts.debounce ?? 300); if (timer.unref) timer.unref(); };
    const view = {
      render(W, H) {
        const S = term.style; const out = header(term, opts.title, opts.help);
        out.push(`${S.accent('Search:')} ${ed.draw(S)}  ${loading ? S.accent(spinnerFrame()) : ''}`, '');
        if (error) out.push(S.bad(`  ${error}`));
        else if (!m.items.length && !loading) out.push(S.muted(ed.value || opts.searchEmpty ? '  No results.' : `  ${opts.empty || 'Type to search.'}`));
        out.push(...m.window(Math.max(3, H - out.length - 3), (it, sel) => cut(`${sel ? S.accent('>') : ' '} ${sel ? S.bold(it.label) : it.label}${it.badge ? ` ${it.badge}` : ''}${it.hint ? `  ${S.muted(it.hint)}` : ''}`, W - 2)));
        while (out.length < H - 1) out.push('');
        out[H - 1] = footer(term, ['Type to search', 'Up/Down move', 'Enter choose', more ? 'Ctrl+N more' : null, 'Esc back'].filter(Boolean));
        return out;
      },
      onKey(k) {
        if (k.name === 'up' || k.name === 'down' || k.name === 'pageup' || k.name === 'pagedown') { listKeys(m, k, term.rows - 8); return; }
        if (k.name === 'enter') {
          if (seq === 0 || (timer && ed.value && !m.items.length)) { clearTimeout(timer); run(ed.value); return; }
          const it = m.current(); if (it && !it.disabled) { clearTimeout(timer); seq++; term.pop(view); resolve(it.value); } return;
        }
        if (k.name === 'escape') { clearTimeout(timer); seq++; term.pop(view); resolve(null); return; }
        if (k.ctrl && k.name === 'd' && more) { const my = ++seq; loading = true; Promise.resolve(more()).then((r) => { if (my !== seq) return; m.setItems(m.items.concat(r.items || [])); more = r.more || null; }).finally(() => { if (my === seq) { loading = false; term.render(); } }); return; }
        if (ed.key(k)) schedule();
      },
    };
    term.push(view);
    if (opts.initialQuery !== undefined || opts.runEmpty) run(ed.value);
  });
}

// progress({title}) -> {set(id, {label, done, total, bps, status}), remove(id), close()}
// Shows one bar per task with size, speed and time left.
function progress(term, opts = {}) {
  const tasks = new Map();
  const view = {
    render(W, H) {
      const S = term.style; const out = header(term, opts.title || 'Working', opts.help);
      const barW = Math.max(10, Math.min(40, W - 60));
      for (const [, t] of tasks) {
        const frac = t.total ? Math.min(1, t.done / t.total) : 0;
        const fill = Math.round(frac * barW);
        const bar = `${S.accent('#'.repeat(fill))}${S.muted('-'.repeat(barW - fill))}`;
        const eta = t.total && t.bps ? fmtTime((t.total - t.done) / t.bps) : '--';
        const status = t.status === 'done' ? S.good('done') : t.status === 'error' ? S.bad(`failed: ${t.error || ''}`) : `${Math.round(frac * 100)}%`;
        out.push(cut(t.label, W - 2), `  [${bar}] ${status}  ${fmtBytes(t.done || 0)} of ${t.total ? fmtBytes(t.total) : '?'}  ${t.bps ? `${fmtBytes(t.bps)}/s` : ''}  ${t.status === 'done' ? '' : `${eta} left`}`, '');
      }
      while (out.length < H - 1) out.push('');
      out[H - 1] = footer(term, opts.keys || ['Downloads keep their progress if stopped; run it again to resume']);
      return out;
    },
    onKey(k) { if (opts.onKey) opts.onKey(k); },
  };
  term.push(view);
  let last = 0;
  return {
    set(id, t) { tasks.set(id, { ...(tasks.get(id) || {}), ...t }); if (Date.now() - last > 120 || t.status) { last = Date.now(); term.render(); } },
    remove(id) { tasks.delete(id); term.render(); },
    close() { term.pop(view); },
    tasks,
  };
}

// table(rows, columns:[{key, title, width, align, format}], width) -> lines (plain strings, unstyled header)
function table(rows, columns, width, S = makeStyle(false)) {
  const fixed = columns.reduce((a, c) => a + (c.width || 0), 0);
  const flex = columns.filter((c) => !c.width);
  const flexW = flex.length ? Math.max(6, Math.floor((width - fixed - columns.length) / flex.length)) : 0;
  const cell = (c, v) => { const w = c.width || flexW; const s = c.format ? c.format(v) : String(v ?? ''); return c.align === 'right' ? ' '.repeat(Math.max(0, w - vlen(s))) + cut(s, w) : padTo(s, w); };
  return [S.muted(columns.map((c) => cell(c, c.title)).join(' ')), ...rows.map((r) => columns.map((c) => cell(c, r[c.key])).join(' '))];
}

// ---------------------------------------------------------------- app frame
// A full-screen app: header (logo text + status), left nav, content, footer key hints.
// sections: [{id, title}], draw(sectionId, W, H) -> lines, keys(sectionId, key) -> handled?
function appFrame(term, opts) {
  let sel = opts.initial ? Math.max(0, opts.sections.findIndex((s) => s.id === opts.initial)) : 0;
  let focus = 'nav';
  const view = {
    get section() { return opts.sections[sel].id; },
    setSection(id) { const i = opts.sections.findIndex((s) => s.id === id); if (i >= 0) sel = i; },
    get focus() { return focus; },
    setFocus(f) { focus = f; },
    render(W, H) {
      const S = term.style;
      const status = opts.status ? opts.status() : '';
      const head = `${S.title(opts.brand || ' Teknik Core ')} ${status}`;
      const navW = Math.min(18, Math.max(14, ...opts.sections.map((s) => s.title.length + 4)));
      const bodyH = H - 4; const contentW = W - navW - 3;
      const content = opts.draw(opts.sections[sel].id, contentW, bodyH, focus === 'content') || [];
      const out = [cut(head, W), S.muted('-'.repeat(W))];
      for (let r = 0; r < bodyH; r++) {
        const s = opts.sections[r];
        let nav = '';
        if (s) { const active = r === sel; nav = active ? (focus === 'nav' ? S.accentBg(padTo(` ${s.title}`, navW)) : S.accent(padTo(`>${s.title}`, navW))) : padTo(` ${s.title}`, navW); }
        out.push(`${padTo(nav, navW)} ${S.muted('|')} ${cut(content[r] || '', contentW)}`);
      }
      out.push(S.muted('-'.repeat(W)));
      const hints = focus === 'nav' ? (opts.navHints || ['Up/Down sections', 'Enter or Right open', 'q quit']) : (opts.hints ? opts.hints(opts.sections[sel].id) : []).concat(['Esc or Left back to menu']);
      out.push(footer(term, hints));
      return out;
    },
    onKey(k) {
      if (focus === 'nav') {
        if (k.name === 'up') sel = (sel - 1 + opts.sections.length) % opts.sections.length;
        else if (k.name === 'down' || k.name === 'tab') sel = (sel + 1) % opts.sections.length;
        else if (k.name === 'enter' || k.name === 'right') { focus = 'content'; if (opts.onEnter) opts.onEnter(opts.sections[sel].id); }
        else if (k.name === 'q' || k.name === 'escape') { if (opts.onQuit) opts.onQuit(); }
        else if (opts.navKey && opts.navKey(k)) { /* handled by the app */ }
        else { const i = opts.sections.findIndex((s) => s.key && s.key === k.ch); if (i >= 0) { sel = i; if (opts.onEnter) opts.onEnter(opts.sections[sel].id); } }
        return;
      }
      if (opts.keys && opts.keys(opts.sections[sel].id, k)) return;
      if (k.name === 'escape' || k.name === 'left') focus = 'nav';
    },
  };
  term.push(view);
  return view;
}

module.exports = {
  Term, canTui, parseKeys, makeStyle, strip, vlen, cut, padTo, wrap, fmtBytes, fmtTime, ListModel,
  select, multiselect, input, confirm, message, search, progress, table, appFrame, lineEditor, overlayBox, listKeys,
};
