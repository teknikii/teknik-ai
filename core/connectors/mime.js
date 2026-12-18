'use strict';
// Minimal MIME: build plain-text messages (UTF-8, base64 body) and parse received ones
// (headers, encoded words, multipart, base64 / quoted-printable, charsets via TextDecoder).
const crypto = require('crypto');
const { htmlToText } = require('../safe-fetch');

// ---------- decoding ----------
function decodeCharset(buf, charset) {
  const cs = String(charset || 'utf-8').toLowerCase().replace(/^"|"$/g, '');
  try { return new TextDecoder(cs === 'us-ascii' ? 'utf-8' : cs).decode(buf); } catch { return buf.toString('utf8'); }
}

function qpDecode(str, header = false) {
  let s = String(str);
  if (header) s = s.replace(/_/g, ' ');
  s = s.replace(/=\r?\n/g, '');
  const bytes = [];
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '=' && /^[0-9A-Fa-f]{2}$/.test(s.slice(i + 1, i + 3))) { bytes.push(parseInt(s.slice(i + 1, i + 3), 16)); i += 2; }
    else { const b = Buffer.from(s[i], 'latin1'); bytes.push(b[0]); }
  }
  return Buffer.from(bytes);
}

// RFC 2047 encoded words: =?charset?B|Q?text?=
function decodeWords(s) {
  if (!s) return '';
  return String(s)
    .replace(/(=\?[^?]+\?[BbQq]\?[^?]*\?=)\s+(?==\?)/g, '$1')
    .replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g, (m, cs, enc, text) => {
      try {
        const buf = enc.toUpperCase() === 'B' ? Buffer.from(text, 'base64') : qpDecode(text, true);
        return decodeCharset(buf, cs.split('*')[0]);
      } catch { return m; }
    });
}

// Header block -> { lowercased name: [values] }, unfolded.
function parseHeaders(text) {
  const out = {};
  const lines = String(text).replace(/\r\n/g, '\n').split('\n');
  let cur = null;
  for (const line of lines) {
    if (/^[ \t]/.test(line) && cur) { cur.v += ' ' + line.trim(); continue; }
    const i = line.indexOf(':');
    if (i <= 0) { cur = null; continue; }
    cur = { k: line.slice(0, i).trim().toLowerCase(), v: line.slice(i + 1).trim() };
    (out[cur.k] = out[cur.k] || []).push(cur);
  }
  const res = {};
  for (const [k, arr] of Object.entries(out)) res[k] = arr.map((x) => x.v);
  return res;
}
const h1 = (headers, name) => (headers[name] && headers[name][0]) || '';

// "Content-Type: text/plain; charset=utf-8; boundary=..." -> { value, params }
function parseParams(v) {
  const parts = []; let cur = ''; let q = false;
  for (const ch of String(v || '')) {
    if (ch === '"') q = !q;
    if (ch === ';' && !q) { parts.push(cur); cur = ''; continue; }
    cur += ch;
  }
  parts.push(cur);
  const params = {};
  for (const p of parts.slice(1)) {
    const i = p.indexOf('=');
    if (i > 0) params[p.slice(0, i).trim().toLowerCase().replace(/\*$/, '')] = p.slice(i + 1).trim().replace(/^"|"$/g, '');
  }
  return { value: parts[0].trim().toLowerCase(), params };
}

function decodeBody(buf, enc, charset) {
  const e = String(enc || '7bit').toLowerCase();
  let raw = buf;
  if (e === 'base64') raw = Buffer.from(buf.toString('latin1').replace(/[^A-Za-z0-9+/=]/g, ''), 'base64');
  else if (e === 'quoted-printable') raw = qpDecode(buf.toString('latin1'));
  return decodeCharset(raw, charset);
}

function splitHeadBody(buf) {
  const s = buf.toString('latin1');
  let i = s.indexOf('\r\n\r\n'); let skip = 4;
  if (i < 0) { i = s.indexOf('\n\n'); skip = 2; }
  if (i < 0) return { head: s, body: Buffer.alloc(0) };
  return { head: s.slice(0, i), body: buf.subarray(i + skip) };
}

// Walk a MIME entity, collecting the first text/plain and text/html parts and attachment names.
function walk(buf, acc, depth = 0) {
  const { head, body } = splitHeadBody(buf);
  const headers = parseHeaders(head);
  const ct = parseParams(h1(headers, 'content-type') || 'text/plain');
  const disp = parseParams(h1(headers, 'content-disposition'));
  if (ct.value.startsWith('multipart/') && ct.params.boundary && depth < 8) {
    const b = `--${ct.params.boundary}`;
    const s = body.toString('latin1');
    const pieces = s.split(b).slice(1);
    for (const p of pieces) {
      if (p.startsWith('--')) break;
      walk(Buffer.from(p.replace(/^\r?\n/, ''), 'latin1'), acc, depth + 1);
    }
    return headers;
  }
  const filename = decodeWords(disp.params.filename || ct.params.name || '');
  if (disp.value === 'attachment' || (filename && !ct.value.startsWith('text/'))) { acc.attachments.push({ name: filename || 'attachment', type: ct.value }); return headers; }
  if (ct.value === 'text/plain' && acc.text == null) acc.text = decodeBody(body, h1(headers, 'content-transfer-encoding'), ct.params.charset);
  else if (ct.value === 'text/html' && acc.html == null) acc.html = decodeBody(body, h1(headers, 'content-transfer-encoding'), ct.params.charset);
  return headers;
}

// Address list "A <a@x>, b@y" -> [{name, address}]
function parseAddresses(v) {
  const s = decodeWords(v || '');
  const out = [];
  const re = /(?:"?([^"<,]*?)"?\s*<([^>]+)>|([^\s,<>"]+@[^\s,<>"]+))/g;
  let m;
  while ((m = re.exec(s))) {
    if (m[2]) out.push({ name: m[1].trim(), address: m[2].trim().toLowerCase() });
    else out.push({ name: '', address: m[3].trim().toLowerCase() });
  }
  return out;
}

const fmtAddr = (a) => (a.name ? `${a.name} <${a.address}>` : a.address);

// Full parse of a raw RFC 5322 message.
function parseMessage(raw) {
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw), 'utf8');
  const acc = { text: null, html: null, attachments: [] };
  const headers = walk(buf, acc);
  let text = acc.text;
  if (!text && acc.html) text = htmlToText(acc.html).text;
  return {
    headers,
    subject: decodeWords(h1(headers, 'subject')),
    from: parseAddresses(h1(headers, 'from'))[0] || null,
    to: parseAddresses((headers.to || []).join(', ')),
    cc: parseAddresses((headers.cc || []).join(', ')),
    date: h1(headers, 'date') ? new Date(h1(headers, 'date')).toISOString() : null,
    messageId: h1(headers, 'message-id'),
    references: h1(headers, 'references'),
    inReplyTo: h1(headers, 'in-reply-to'),
    listUnsubscribe: !!h1(headers, 'list-unsubscribe'),
    precedence: h1(headers, 'precedence').toLowerCase(),
    text: (text || '').replace(/\r\n/g, '\n').trim(),
    attachments: acc.attachments,
  };
}

// ---------- building ----------
const enc = (s) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s, 'utf8').toString('base64')}?=`);
const encAddr = (a) => (typeof a === 'string' ? a : a.name ? `${enc(a.name)} <${a.address}>` : a.address);
const list = (v) => (Array.isArray(v) ? v : String(v || '').split(',')).map((x) => (typeof x === 'string' ? x.trim() : x)).filter(Boolean);

// Returns {raw: string (CRLF), messageId}
function buildMessage({ from, to, cc, bcc, subject, text, inReplyTo, references, date, messageId }) {
  const domain = String(typeof from === 'string' ? from : (from && from.address) || 'teknik.local').split('@').pop().replace(/[<>\s]/g, '') || 'teknik.local';
  const mid = messageId || `<${crypto.randomUUID()}@${domain}>`;
  const lines = [
    `From: ${encAddr(from)}`,
    `To: ${list(to).map(encAddr).join(', ')}`,
  ];
  if (list(cc).length) lines.push(`Cc: ${list(cc).map(encAddr).join(', ')}`);
  if (list(bcc).length) lines.push(`Bcc: ${list(bcc).map(encAddr).join(', ')}`);
  lines.push(`Subject: ${enc(String(subject || ''))}`);
  lines.push(`Date: ${(date || new Date()).toUTCString().replace('GMT', '+0000')}`);
  lines.push(`Message-ID: ${mid}`);
  if (inReplyTo) lines.push(`In-Reply-To: ${inReplyTo}`);
  if (references) lines.push(`References: ${references}`);
  lines.push('MIME-Version: 1.0', 'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: base64', '');
  const b64 = Buffer.from(String(text || '').replace(/\r?\n/g, '\r\n'), 'utf8').toString('base64').replace(/.{1,76}/g, '$&\r\n');
  return { raw: lines.join('\r\n') + '\r\n' + b64, messageId: mid };
}

const reSubject = (s) => (/^re:/i.test(String(s || '').trim()) ? String(s).trim() : `Re: ${String(s || '').trim()}`);

module.exports = { parseMessage, parseHeaders, parseAddresses, decodeWords, buildMessage, reSubject, fmtAddr, qpDecode, decodeCharset };
