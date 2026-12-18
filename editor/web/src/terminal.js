// Integrated terminal: xterm.js in the UI, a real PTY on the Rust side (mock shell in the browser).
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';

export class TerminalPanel {
  constructor({ host, adapter, getCwd }) {
    this.host = host; this.adapter = adapter; this.getCwd = getCwd; this.id = null; this.term = null;
    this.unsubs = [adapter.terminal.onData((id, data) => { if (id === this.id && this.term) this.term.write(data); }),
      adapter.terminal.onExit((id) => { if (id === this.id && this.term) { this.term.write('\r\n[process exited]\r\n'); this.id = null; } })];
    new ResizeObserver(() => this.fit()).observe(host);
  }
  themeColors() {
    const cs = getComputedStyle(document.documentElement);
    const v = (n) => cs.getPropertyValue(n).trim();
    return { background: v('--term-bg'), foreground: v('--text'), cursor: v('--accent'), selectionBackground: v('--selection'), cyan: v('--accent') };
  }
  async start() {
    if (this.term) return;
    this.term = new Terminal({ fontFamily: getComputedStyle(document.documentElement).getPropertyValue('--mono'), fontSize: 13, cursorBlink: true, theme: this.themeColors(), allowProposedApi: false });
    this.fitAddon = new FitAddon(); this.term.loadAddon(this.fitAddon);
    this.term.open(this.host);
    this.fit();
    this.term.onData((d) => { if (this.id !== null) this.adapter.terminal.write(this.id, d); });
    this.id = await this.adapter.terminal.spawn(this.getCwd(), this.term.cols, this.term.rows);
  }
  fit() {
    if (!this.term || !this.host.offsetParent) return;
    try { this.fitAddon.fit(); } catch { return; }
    if (this.id !== null) this.adapter.terminal.resize(this.id, this.term.cols, this.term.rows);
  }
  async restart() { if (this.id !== null) await this.adapter.terminal.kill(this.id); if (this.term) this.term.dispose(); this.term = null; this.id = null; this.host.replaceChildren(); await this.start(); }
  applyTheme() { if (this.term) this.term.options.theme = this.themeColors(); }
  focus() { if (this.term) this.term.focus(); }
}
