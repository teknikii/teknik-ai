'use strict';
// Fake mail + calendar servers for the connector tests (not a test file itself).
// IMAP and SMTP speak the real protocols over TLS with a throwaway self-signed certificate.
const tls = require('tls');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

function selfSigned() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-cert-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-subj', '/CN=localhost', '-days', '1',
    '-keyout', path.join(dir, 'k.pem'), '-out', path.join(dir, 'c.pem')], { stdio: 'ignore' });
  return { key: fs.readFileSync(path.join(dir, 'k.pem')), cert: fs.readFileSync(path.join(dir, 'c.pem')) };
}

const listen = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));
const q = (s) => (s == null ? 'NIL' : `"${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`);

// ---------- IMAP ----------
function rawMessage({ from, to, subject, body, messageId, date = new Date(), headers = '' }) {
  return [`From: ${from}`, `To: ${to}`, `Subject: ${subject}`, `Date: ${date.toUTCString()}`, `Message-ID: ${messageId}`, 'MIME-Version: 1.0',
    ...(headers ? [headers] : []), 'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: base64', '',
    Buffer.from(body, 'utf8').toString('base64'), ''].join('\r\n');
}

function parseAddr(s) {
  const v = String(s || '').trim();
  const m = v.includes('<') ? v.match(/^"?([^"<]*?)"?\s*<([^<>@\s]+)@([^<>\s]+)>$/) : v.match(/^()([^<>@\s]+)@([^<>\s]+)$/);
  return m ? `((${q(m[1] ? m[1].trim() : null)} NIL ${q(m[2])} ${q(m[3])}))` : 'NIL';
}
// What a real server searches: headers plus the decoded body.
function searchable(raw) {
  const s = raw.toString('utf8'); const i = s.indexOf('\r\n\r\n');
  const body = i < 0 ? '' : s.slice(i + 4).trim();
  let decoded = body; try { decoded = Buffer.from(body.replace(/\s+/g, ''), 'base64').toString('utf8'); } catch { /* not base64 */ }
  return `${s}\n${decoded}`.toLowerCase();
}

function makeImap(creds, cert) {
  const boxes = { INBOX: { uidvalidity: 7, next: 1, msgs: [] }, Drafts: { uidvalidity: 7, next: 1, msgs: [], flag: '\\Drafts' }, Sent: { uidvalidity: 7, next: 1, msgs: [], flag: '\\Sent' }, Archive: { uidvalidity: 7, next: 1, msgs: [], flag: '\\Archive' } };
  const log = [];
  function add(box, raw, flags = []) { const b = boxes[box]; const uid = b.next++; b.msgs.push({ uid, raw: Buffer.from(raw, 'utf8'), flags: [...flags] }); return uid; }
  function header(raw, name) { const m = raw.toString('utf8').match(new RegExp(`^${name}: (.*)$`, 'mi')); return m ? m[1].trim() : null; }
  function envelope(m) {
    const r = m.raw;
    return `(${q(header(r, 'Date'))} ${q(header(r, 'Subject'))} ${parseAddr(header(r, 'From'))} ${parseAddr(header(r, 'From'))} ${parseAddr(header(r, 'From'))} ${parseAddr(header(r, 'To'))} NIL NIL ${q(header(r, 'In-Reply-To'))} ${q(header(r, 'Message-ID'))})`;
  }
  const server = tls.createServer(cert, (sock) => {
    let buf = Buffer.alloc(0); let sel = null; let pendingAppend = null;
    const w = (s) => sock.write(s);
    w('* OK [CAPABILITY IMAP4rev1 MOVE UIDPLUS] fake ready\r\n');
    sock.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      for (;;) {
        if (pendingAppend) {
          if (buf.length < pendingAppend.n) return;
          const lit = buf.subarray(0, pendingAppend.n); buf = buf.subarray(pendingAppend.n);
          const nl = buf.indexOf('\r\n'); if (nl < 0) { buf = Buffer.concat([lit, buf]); return; }
          buf = buf.subarray(nl + 2);
          const p = pendingAppend; pendingAppend = null;
          add(p.box, lit.toString('utf8'), p.flags); log.push({ cmd: 'APPEND', box: p.box, raw: lit.toString('utf8'), flags: p.flags });
          w(`${p.tag} OK APPEND done\r\n`); continue;
        }
        const i = buf.indexOf('\r\n'); if (i < 0) return;
        const line = buf.subarray(0, i).toString('utf8'); buf = buf.subarray(i + 2);
        const [tag, cmd0, ...rest] = line.split(' ');
        let cmd = (cmd0 || '').toUpperCase(); let args = rest.join(' ');
        if (cmd === 'UID') { const sp = args.indexOf(' '); cmd = `UID ${args.slice(0, sp).toUpperCase()}`; args = args.slice(sp + 1); }
        log.push({ cmd, args });
        if (cmd === 'CAPABILITY') { w('* CAPABILITY IMAP4rev1 MOVE UIDPLUS\r\n'); w(`${tag} OK done\r\n`); }
        else if (cmd === 'LOGIN') {
          const m = args.match(/^"((?:[^"\\]|\\.)*)" "((?:[^"\\]|\\.)*)"$/);
          if (m && m[1] === creds.user && m[2].replace(/\\(.)/g, '$1') === creds.pass) w(`${tag} OK [CAPABILITY IMAP4rev1 MOVE UIDPLUS] logged in\r\n`);
          else w(`${tag} NO [AUTHENTICATIONFAILED] bad login\r\n`);
        } else if (cmd === 'LIST') {
          for (const [n, b] of Object.entries(boxes)) w(`* LIST (\\HasNoChildren${b.flag ? ` ${b.flag}` : ''}) "/" ${q(n)}\r\n`);
          w(`${tag} OK done\r\n`);
        } else if (cmd === 'SELECT') {
          const n = args.replace(/^"|"$/g, ''); const b = boxes[n];
          if (!b) { w(`${tag} NO no such mailbox\r\n`); continue; }
          sel = n; w(`* ${b.msgs.length} EXISTS\r\n* OK [UIDVALIDITY ${b.uidvalidity}] ok\r\n* OK [UIDNEXT ${b.next}] ok\r\n${tag} OK [READ-WRITE] selected\r\n`);
        } else if (cmd === 'CREATE') { const n = args.replace(/^"|"$/g, ''); if (!boxes[n]) boxes[n] = { uidvalidity: 7, next: 1, msgs: [] }; w(`${tag} OK created\r\n`); }
        else if (cmd === 'UID SEARCH') {
          const b = boxes[sel]; let res = b.msgs;
          const t = args.match(/TEXT "([^"]*)"/i); if (t) res = res.filter((m) => searchable(m.raw).includes(t[1].toLowerCase()));
          if (/UNSEEN/i.test(args)) res = res.filter((m) => !m.flags.includes('\\Seen'));
          const u = args.match(/UID (\d+):\*/i); if (u) { res = res.filter((m) => m.uid >= Number(u[1])); if (!res.length && b.msgs.length) res = [b.msgs[b.msgs.length - 1]]; }
          w(`* SEARCH ${res.map((m) => m.uid).join(' ')}\r\n${tag} OK done\r\n`);
        } else if (cmd === 'UID FETCH') {
          const [set, ...items] = args.split(' '); const it = items.join(' ');
          const uids = set.split(',').map(Number); const b = boxes[sel];
          b.msgs.filter((m) => uids.includes(m.uid)).forEach((m, k) => {
            const parts = [`UID ${m.uid}`, `FLAGS (${m.flags.join(' ')})`];
            if (/ENVELOPE/.test(it)) parts.push(`ENVELOPE ${envelope(m)}`, `RFC822.SIZE ${m.raw.length}`);
            let lit = null; let litName = null;
            if (/BODY\.PEEK\[HEADER\.FIELDS/.test(it)) { const lu = header(m.raw, 'List-Unsubscribe'); const h = Buffer.from(lu ? `List-Unsubscribe: ${lu}\r\n\r\n` : '\r\n'); litName = 'BODY[HEADER.FIELDS (LIST-UNSUBSCRIBE PRECEDENCE)]'; lit = h; }
            if (/BODY\.PEEK\[\]/.test(it)) { litName = 'BODY[]<0>'; lit = m.raw; }
            if (lit) { w(`* ${k + 1} FETCH (${parts.join(' ')} ${litName} {${lit.length}}\r\n`); w(lit); w(')\r\n'); }
            else w(`* ${k + 1} FETCH (${parts.join(' ')})\r\n`);
          });
          w(`${tag} OK done\r\n`);
        } else if (cmd === 'UID MOVE' || cmd === 'UID COPY') {
          const [uid, ...d] = args.split(' '); const dest = d.join(' ').replace(/^"|"$/g, '');
          const b = boxes[sel]; const m = b.msgs.find((x) => x.uid === Number(uid));
          if (!m || !boxes[dest]) { w(`${tag} NO nope\r\n`); continue; }
          add(dest, m.raw.toString('utf8'), m.flags);
          if (cmd === 'UID MOVE') b.msgs = b.msgs.filter((x) => x !== m);
          w(`${tag} OK done\r\n`);
        } else if (cmd === 'APPEND') {
          const m = args.match(/^"([^"]+)" \(([^)]*)\) \{(\d+)\+?\}$/);
          if (!m) { w(`${tag} BAD append\r\n`); continue; }
          pendingAppend = { tag, box: m[1], flags: m[2].split(' ').filter(Boolean), n: Number(m[3]) };
          if (!/\+\}$/.test(args)) w('+ go ahead\r\n');
        } else if (cmd === 'LOGOUT') { w(`* BYE bye\r\n${tag} OK bye\r\n`); sock.end(); }
        else w(`${tag} BAD unknown ${cmd}\r\n`);
      }
    });
    sock.on('error', () => {});
  });
  return { server, boxes, add, log, rawMessage };
}

// ---------- SMTP (implicit TLS) ----------
function makeSmtp(creds, cert) {
  const sent = [];
  const server = tls.createServer(cert, (sock) => {
    let buf = ''; let data = null; let env = { rcpt: [] };
    const w = (s) => sock.write(`${s}\r\n`);
    w('220 fake smtp');
    sock.on('data', (d) => {
      buf += d.toString('utf8');
      for (;;) {
        if (data != null) {
          const end = buf.indexOf('\r\n.\r\n'); if (end < 0) return;
          data += buf.slice(0, end); buf = buf.slice(end + 5);
          sent.push({ ...env, raw: data.replace(/^\.\./gm, '.') }); data = null; env = { rcpt: [] }; w('250 queued'); continue;
        }
        const i = buf.indexOf('\r\n'); if (i < 0) return;
        const line = buf.slice(0, i); buf = buf.slice(i + 2);
        if (/^EHLO/i.test(line)) { w('250-fake'); w('250 AUTH PLAIN LOGIN'); }
        else if (/^AUTH PLAIN /i.test(line)) {
          const [, u, p] = Buffer.from(line.slice(11), 'base64').toString('utf8').split('\0');
          w(u === creds.user && p === creds.pass ? '235 ok' : '535 bad auth');
        } else if (/^MAIL FROM:/i.test(line)) { env.from = line.replace(/^MAIL FROM:<|>$/gi, ''); w('250 ok'); }
        else if (/^RCPT TO:/i.test(line)) { env.rcpt.push(line.replace(/^RCPT TO:<|>$/gi, '')); w('250 ok'); }
        else if (/^DATA/i.test(line)) { data = ''; w('354 go'); }
        else if (/^QUIT/i.test(line)) { w('221 bye'); sock.end(); }
        else w('500 what');
      }
    });
    sock.on('error', () => {});
  });
  return { server, sent };
}

// ---------- CalDAV ----------
function makeCalDav(creds) {
  const events = new Map(); // href -> {ics, etag}
  const puts = [];
  const auth = `Basic ${Buffer.from(`${creds.user}:${creds.pass}`).toString('base64')}`;
  const server = http.createServer((req, res) => {
    let body = ''; req.on('data', (c) => { body += c; });
    req.on('end', () => {
      if (req.headers.authorization !== auth) { res.writeHead(401); return res.end(); }
      if (req.method === 'PROPFIND') {
        res.writeHead(207, { 'content-type': 'application/xml' });
        return res.end(`<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:cal="urn:ietf:params:xml:ns:caldav"><d:response><d:href>/cal/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/><cal:calendar/></d:resourcetype></d:prop></d:propstat></d:response></d:multistatus>`);
      }
      if (req.method === 'REPORT') {
        const parts = [...events.entries()].map(([href, e]) => `<d:response><d:href>${href}</d:href><d:propstat><d:prop><d:getetag>"${e.etag}"</d:getetag><cal:calendar-data>${e.ics.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</cal:calendar-data></d:prop></d:propstat></d:response>`);
        res.writeHead(207, { 'content-type': 'application/xml' });
        return res.end(`<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:cal="urn:ietf:params:xml:ns:caldav">${parts.join('')}</d:multistatus>`);
      }
      const href = decodeURIComponent(req.url);
      if (req.method === 'GET') { const e = events.get(href); if (!e) { res.writeHead(404); return res.end(); } res.writeHead(200, { etag: `"${e.etag}"`, 'content-type': 'text/calendar' }); return res.end(e.ics); }
      if (req.method === 'PUT') {
        const e = events.get(href);
        puts.push({ href, ics: body, ifMatch: req.headers['if-match'] || null, ifNoneMatch: req.headers['if-none-match'] || null });
        if (req.headers['if-match'] && (!e || req.headers['if-match'] !== `"${e.etag}"`)) { res.writeHead(412); return res.end(); }
        events.set(href, { ics: body, etag: String(Date.now()) }); res.writeHead(e ? 204 : 201); return res.end();
      }
      res.writeHead(405); res.end();
    });
  });
  return { server, events, puts };
}

module.exports = { selfSigned, listen, makeImap, makeSmtp, makeCalDav, rawMessage };
