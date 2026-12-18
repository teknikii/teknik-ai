'use strict';
// A small IMAP4rev1 client (RFC 3501) with only what the connectors need: LOGIN, LIST, SELECT,
// UID SEARCH/FETCH/STORE/COPY/MOVE/EXPUNGE, APPEND, IDLE-free polling. Handles literals both ways,
// quoted strings, nested lists and BODY[...] sections. Implicit TLS (993) or STARTTLS (143).
const net = require('net');
const tls = require('tls');

// ---------- response parsing ----------
// A response is a list of segments: strings, each followed by an optional literal Buffer.
function tokenize(segments) {
  const out = []; const stack = [out];
  const push = (t) => stack[stack.length - 1].push(t);
  for (const seg of segments) {
    if (Buffer.isBuffer(seg)) { push(seg); continue; }
    const s = seg; let i = 0;
    while (i < s.length) {
      const c = s[i];
      if (c === ' ') { i++; continue; }
      if (c === '(') { const l = []; push(l); stack.push(l); i++; continue; }
      if (c === ')') { if (stack.length > 1) stack.pop(); i++; continue; }
      if (c === '"') {
        let v = ''; i++;
        while (i < s.length && s[i] !== '"') { if (s[i] === '\\' && i + 1 < s.length) i++; v += s[i++]; }
        i++; push({ q: v }); continue;
      }
      // atom, may contain [...] with spaces and parens (BODY[HEADER.FIELDS (A B)]) and <partial>
      let v = '';
      while (i < s.length && s[i] !== ' ' && s[i] !== '(' && s[i] !== ')') {
        if (s[i] === '[') { const j = s.indexOf(']', i); const end = j < 0 ? s.length : j + 1; v += s.slice(i, end); i = end; continue; }
        v += s[i++];
      }
      if (v) push(v.toUpperCase() === 'NIL' ? null : v);
    }
  }
  return out;
}

// token -> string (quoted, atom or literal)
function str(t) {
  if (t == null) return null;
  if (Buffer.isBuffer(t)) return t.toString('utf8');
  if (typeof t === 'object' && 'q' in t) return t.q;
  return String(t);
}

function quote(s) {
  const v = String(s);
  if (/[^\x20-\x7e]/.test(v)) return { literal: Buffer.from(v, 'utf8') };
  return `"${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

class ImapClient {
  constructor(o) {
    this.o = { port: o.secure === false ? 143 : 993, timeoutMs: 30000, ...o };
    this.buf = Buffer.alloc(0); this.segs = []; this.need = 0;
    this.tag = 0; this.pending = null; this.untagged = []; this.caps = new Set(); this.waitCont = null;
  }

  _attach(sock) {
    this.sock = sock;
    sock.on('data', (d) => this._data(d));
    sock.on('error', (e) => this._fail(e));
    sock.on('close', () => this._fail(new Error('IMAP connection closed')));
    sock.setTimeout(this.o.timeoutMs, () => { this._fail(new Error('IMAP timed out')); sock.destroy(); });
  }

  _fail(e) {
    if (this.closed) return;
    const p = this.pending; this.pending = null;
    if (p) p.reject(e);
    if (this.waitCont) { const w = this.waitCont; this.waitCont = null; w.reject(e); }
    if (this._greet) { const g = this._greet; this._greet = null; g.reject(e); }
  }

  _data(d) {
    this.buf = Buffer.concat([this.buf, d]);
    for (;;) {
      if (this.need > 0) {
        if (this.buf.length < this.need) return;
        this.segs.push(this.buf.subarray(0, this.need)); this.buf = this.buf.subarray(this.need); this.need = 0; continue;
      }
      const i = this.buf.indexOf('\r\n');
      if (i < 0) return;
      const line = this.buf.subarray(0, i).toString('utf8'); this.buf = this.buf.subarray(i + 2);
      const m = line.match(/\{(\d+)\+?\}$/);
      if (m) { this.segs.push(line.slice(0, -m[0].length)); this.need = Number(m[1]); if (this.need === 0) this.segs.push(Buffer.alloc(0)); continue; }
      this.segs.push(line);
      const segs = this.segs; this.segs = [];
      this._response(segs);
    }
  }

  _response(segs) {
    const first = typeof segs[0] === 'string' ? segs[0] : '';
    if (first.startsWith('+')) { if (this.waitCont) { const w = this.waitCont; this.waitCont = null; w.resolve(first); } return; }
    if (first.startsWith('* ')) {
      const toks = tokenize([first.slice(2), ...segs.slice(1)]);
      if (this._greet) { const g = this._greet; this._greet = null; g.resolve(toks); return; }
      const t0 = String(toks[0] || '').toUpperCase();
      if (t0 === 'CAPABILITY') toks.slice(1).forEach((c) => this.caps.add(String(c).toUpperCase()));
      if ((t0 === 'OK' || t0 === 'PREAUTH') && /\[CAPABILITY /i.test(first)) first.replace(/.*\[CAPABILITY ([^\]]+)\].*/i, '$1').split(' ').forEach((c) => this.caps.add(c.toUpperCase()));
      this.untagged.push(toks);
      return;
    }
    const m = first.match(/^(\S+) (OK|NO|BAD)\s?(.*)$/i);
    if (m && this.pending && m[1] === this.pending.tag) {
      const p = this.pending; this.pending = null;
      const untagged = this.untagged; this.untagged = [];
      if (/\[CAPABILITY /i.test(m[3])) m[3].replace(/.*\[CAPABILITY ([^\]]+)\].*/i, '$1').split(' ').forEach((c) => this.caps.add(c.toUpperCase()));
      if (m[2].toUpperCase() === 'OK') p.resolve({ untagged, text: m[3] });
      else p.reject(Object.assign(new Error(`IMAP ${m[2].toUpperCase()}: ${m[3]}`), { imap: m[2].toUpperCase() }));
    }
  }

  async connect() {
    const { host, port, secure } = this.o;
    const tlsOpts = { servername: host, rejectUnauthorized: this.o.rejectUnauthorized !== false };
    const greeting = new Promise((resolve, reject) => { this._greet = { resolve, reject }; });
    if (secure === false) this._attach(net.connect({ host, port }));
    else this._attach(tls.connect({ host, port, ...tlsOpts }));
    const g = await greeting;
    if (String(g[0]).toUpperCase() === 'BYE') throw new Error('IMAP server said BYE');
    if (secure === false && this.o.starttls !== false) {
      await this.command('CAPABILITY');
      if (this.caps.has('STARTTLS')) {
        await this.command('STARTTLS');
        const raw = this.sock; raw.removeAllListeners('data'); raw.removeAllListeners('close'); raw.removeAllListeners('error'); raw.setTimeout(0);
        const sec = tls.connect({ socket: raw, ...tlsOpts });
        await new Promise((res, rej) => { sec.once('secureConnect', res); sec.once('error', rej); });
        this.buf = Buffer.alloc(0); this.caps.clear();
        this._attach(sec);
      } else if (this.o.requireTls !== false) throw new Error('IMAP server does not offer STARTTLS; refusing to send the password in the clear');
    }
    await this.command(['LOGIN ', quote(this.o.user), ' ', quote(this.o.pass)]);
    if (!this.caps.size || !this.caps.has('IMAP4REV1')) await this.command('CAPABILITY').catch(() => {});
    return this;
  }

  // parts: string or [string | {literal: Buffer}]
  async command(parts) {
    if (this.pending) throw new Error('IMAP command already running');
    const tag = `T${++this.tag}`;
    const list = Array.isArray(parts) ? parts : [parts];
    const done = new Promise((resolve, reject) => { this.pending = { tag, resolve, reject }; });
    done.catch(() => {});
    let line = `${tag} `;
    for (const p of list) {
      if (typeof p === 'string') { line += p; continue; }
      const lit = p.literal;
      const plus = this.caps.has('LITERAL+');
      this.sock.write(`${line}{${lit.length}${plus ? '+' : ''}}\r\n`);
      if (!plus) await new Promise((resolve, reject) => { this.waitCont = { resolve, reject }; });
      this.sock.write(lit);
      line = '';
    }
    this.sock.write(`${line}\r\n`);
    return done;
  }

  async list() {
    const r = await this.command('LIST "" "*"');
    return r.untagged.filter((t) => String(t[0]).toUpperCase() === 'LIST').map((t) => ({
      flags: (t[1] || []).map((f) => String(f).toLowerCase()), delimiter: str(t[2]), name: str(t[3]),
    }));
  }

  async select(mailbox = 'INBOX') {
    const r = await this.command(['SELECT ', quote(mailbox)]);
    const info = { exists: 0, uidvalidity: null, uidnext: null };
    for (const t of r.untagged) {
      if (String(t[1]).toUpperCase() === 'EXISTS') info.exists = Number(t[0]);
      if (String(t[0]).toUpperCase() === 'OK') {
        const s = t.map((x) => (typeof x === 'string' ? x : '')).join(' ');
        const v = s.match(/\[UIDVALIDITY (\d+)\]/i); if (v) info.uidvalidity = Number(v[1]);
        const n = s.match(/\[UIDNEXT (\d+)\]/i); if (n) info.uidnext = Number(n[1]);
      }
    }
    // Some servers put the number inside the bracket atom split by the tokenizer, e.g. "[UIDVALIDITY" "123]"
    for (const t of r.untagged) {
      const s = JSON.stringify(t);
      if (info.uidvalidity == null) { const v = s.match(/UIDVALIDITY\D+(\d+)/i); if (v) info.uidvalidity = Number(v[1]); }
      if (info.uidnext == null) { const n = s.match(/UIDNEXT\D+(\d+)/i); if (n) info.uidnext = Number(n[1]); }
    }
    this.selected = mailbox;
    return info;
  }

  // criteria: array of parts (strings / quoted)
  async uidSearch(criteria) {
    const parts = ['UID SEARCH '];
    const hasLiteral = criteria.some((c) => typeof c === 'object');
    if (hasLiteral) parts.push('CHARSET UTF-8 ');
    criteria.forEach((c, i) => { if (i) parts.push(' '); parts.push(c); });
    const r = await this.command(parts);
    const ids = [];
    for (const t of r.untagged) if (String(t[0]).toUpperCase() === 'SEARCH') t.slice(1).forEach((x) => { const n = Number(x); if (n) ids.push(n); });
    return ids;
  }

  // Returns [{uid, flags, envelope, size, sections: {name: Buffer}}]
  async uidFetch(set, items) {
    const r = await this.command(`UID FETCH ${set} (${items})`);
    const out = [];
    for (const t of r.untagged) {
      if (String(t[1]).toUpperCase() !== 'FETCH' || !Array.isArray(t[2])) continue;
      const kv = t[2]; const m = { sections: {} };
      for (let i = 0; i < kv.length; i += 2) {
        const k = String(kv[i]).toUpperCase(); const v = kv[i + 1];
        if (k === 'UID') m.uid = Number(v);
        else if (k === 'FLAGS') m.flags = (v || []).map((f) => String(f));
        else if (k === 'RFC822.SIZE') m.size = Number(v);
        else if (k === 'ENVELOPE') m.envelope = parseEnvelope(v);
        else if (k.startsWith('BODY[')) m.sections[k.replace(/<\d+>$/, '')] = Buffer.isBuffer(v) ? v : Buffer.from(str(v) || '', 'utf8');
      }
      if (m.uid) out.push(m);
    }
    return out;
  }

  async append(mailbox, flags, raw) {
    return this.command(['APPEND ', quote(mailbox), ` (${flags.join(' ')}) `, { literal: Buffer.from(raw, 'utf8') }]);
  }

  async uidMove(uid, dest) {
    if (this.caps.has('MOVE')) return this.command(['UID MOVE ', String(uid), ' ', quote(dest)]);
    await this.command(['UID COPY ', String(uid), ' ', quote(dest)]);
    await this.command(`UID STORE ${uid} +FLAGS.SILENT (\\Deleted)`);
    return this.caps.has('UIDPLUS') ? this.command(`UID EXPUNGE ${uid}`) : this.command('EXPUNGE');
  }

  async uidCopy(uid, dest) { return this.command(['UID COPY ', String(uid), ' ', quote(dest)]); }

  async logout() {
    try { if (this.sock && !this.sock.destroyed) await Promise.race([this.command('LOGOUT'), new Promise((r) => setTimeout(r, 1500))]); } catch { /* closing anyway */ }
    this.closed = true;
    if (this.sock) this.sock.destroy();
  }
}

function addrList(v) {
  if (!Array.isArray(v)) return [];
  return v.filter(Array.isArray).map((a) => {
    const { decodeWords } = require('./mime');
    const mailbox = str(a[2]); const host = str(a[3]);
    return { name: decodeWords(str(a[0]) || ''), address: mailbox && host ? `${mailbox}@${host}`.toLowerCase() : (mailbox || '') };
  });
}

function parseEnvelope(e) {
  if (!Array.isArray(e)) return null;
  const { decodeWords } = require('./mime');
  const date = str(e[0]);
  return {
    date: date && !Number.isNaN(new Date(date).getTime()) ? new Date(date).toISOString() : null,
    subject: decodeWords(str(e[1]) || ''),
    from: addrList(e[2])[0] || null,
    to: addrList(e[5]), cc: addrList(e[6]),
    inReplyTo: str(e[8]), messageId: str(e[9]),
  };
}

async function open(o) { const c = new ImapClient(o); await c.connect(); return c; }

module.exports = { ImapClient, open, tokenize, quote, str };
