'use strict';
// A small SMTP submission client (RFC 5321/6409): implicit TLS (465) or STARTTLS (587), AUTH PLAIN/LOGIN.
const net = require('net');
const tls = require('tls');
const os = require('os');

class Smtp {
  constructor(o) { this.o = { timeoutMs: 30000, ...o }; this.buf = ''; this.waiter = null; this.lines = []; }

  _attach(sock) {
    this.sock = sock;
    sock.setEncoding('utf8');
    sock.on('data', (d) => { this.buf += d; this._pump(); });
    sock.on('error', (e) => this._reject(e));
    sock.on('close', () => this._reject(new Error('SMTP connection closed')));
    sock.setTimeout(this.o.timeoutMs, () => { this._reject(new Error('SMTP timed out')); sock.destroy(); });
  }
  _reject(e) { if (this.waiter) { const w = this.waiter; this.waiter = null; w.reject(e); } }
  _pump() {
    let i;
    while ((i = this.buf.indexOf('\r\n')) >= 0) {
      const line = this.buf.slice(0, i); this.buf = this.buf.slice(i + 2);
      this.lines.push(line);
      if (/^\d{3} /.test(line) || /^\d{3}$/.test(line)) {
        const lines = this.lines; this.lines = [];
        const code = Number(line.slice(0, 3));
        if (this.waiter) { const w = this.waiter; this.waiter = null; w.resolve({ code, lines }); }
      }
    }
  }
  _read() { return new Promise((resolve, reject) => { this.waiter = { resolve, reject }; this._pump(); }); }
  async cmd(line, expect) {
    if (line != null) this.sock.write(`${line}\r\n`);
    const r = await this._read();
    if (expect && !expect.includes(r.code)) throw Object.assign(new Error(`SMTP ${r.code}: ${r.lines.join(' ').slice(0, 300)}`), { code: r.code });
    return r;
  }

  async connect() {
    const { host, port = this.o.secure === false ? 587 : 465, secure } = this.o;
    const tlsOpts = { servername: host, rejectUnauthorized: this.o.rejectUnauthorized !== false };
    this._attach(secure === false ? net.connect({ host, port }) : tls.connect({ host, port, ...tlsOpts }));
    await this.cmd(null, [220]);
    const name = (os.hostname() || 'teknik').replace(/[^a-zA-Z0-9.-]/g, '') || 'teknik';
    let ehlo = await this.cmd(`EHLO ${name}`, [250]);
    if (secure === false) {
      if (ehlo.lines.some((l) => /STARTTLS/i.test(l))) {
        await this.cmd('STARTTLS', [220]);
        const raw = this.sock; raw.removeAllListeners('data'); raw.removeAllListeners('close'); raw.removeAllListeners('error'); raw.setTimeout(0);
        const sec = tls.connect({ socket: raw, ...tlsOpts });
        await new Promise((res, rej) => { sec.once('secureConnect', res); sec.once('error', rej); });
        this.buf = ''; this._attach(sec);
        ehlo = await this.cmd(`EHLO ${name}`, [250]);
      } else if (this.o.requireTls !== false) throw new Error('SMTP server does not offer STARTTLS; refusing to send the password in the clear');
    }
    const auth = ehlo.lines.find((l) => /AUTH[ =]/i.test(l)) || '';
    if (this.o.user) {
      if (/PLAIN/i.test(auth) || !/LOGIN/i.test(auth)) {
        await this.cmd(`AUTH PLAIN ${Buffer.from(`\0${this.o.user}\0${this.o.pass}`, 'utf8').toString('base64')}`, [235]);
      } else {
        await this.cmd('AUTH LOGIN', [334]);
        await this.cmd(Buffer.from(this.o.user, 'utf8').toString('base64'), [334]);
        await this.cmd(Buffer.from(this.o.pass, 'utf8').toString('base64'), [235]);
      }
    }
    return this;
  }

  async send(from, recipients, raw) {
    await this.cmd(`MAIL FROM:<${from}>`, [250]);
    for (const r of recipients) await this.cmd(`RCPT TO:<${r}>`, [250, 251]);
    await this.cmd('DATA', [354]);
    const body = raw.replace(/\r?\n/g, '\r\n').replace(/^\./gm, '..');
    this.sock.write(body.endsWith('\r\n') ? body : `${body}\r\n`);
    return this.cmd('.', [250]);
  }

  async quit() { try { await Promise.race([this.cmd('QUIT'), new Promise((r) => setTimeout(r, 1000))]); } catch { /* closing */ } this.sock.destroy(); }
}

async function sendMail(o, { from, recipients, raw }) {
  const c = new Smtp(o);
  try { await c.connect(); const r = await c.send(from, recipients, raw); return r; } finally { await c.quit().catch(() => {}); }
}

async function verify(o) { const c = new Smtp(o); try { await c.connect(); return true; } finally { await c.quit().catch(() => {}); } }

module.exports = { Smtp, sendMail, verify };
