'use strict';
// Any IMAP/SMTP mailbox + CalDAV calendar with app passwords, in the same shapes as google.js / microsoft.js.
// Message ids: "<mailbox>:<uid>" (mailbox URI-encoded).
const imap = require('./imap');
const smtp = require('./smtp');
const mime = require('./mime');
const { CalDav } = require('./caldav');
const secrets = require('../secrets');

const creds = (row) => JSON.parse(secrets.decrypt(row.secret) || '{}');
const tlsOpt = () => (process.env.TEKNIK_CONNECTORS_INSECURE_TLS === '1' ? { rejectUnauthorized: false } : {});

function imapOpts(row) {
  const c = row.config.imap || {}; const s = creds(row);
  return { host: c.host, port: Number(c.port) || (c.secure === false ? 143 : 993), secure: c.secure !== false, starttls: c.starttls !== false, requireTls: c.require_tls !== false, user: row.config.username || row.email, pass: s.password, ...tlsOpt() };
}
function smtpOpts(row) {
  const c = row.config.smtp || {}; const s = creds(row);
  return { host: c.host, port: Number(c.port) || (c.secure === false ? 587 : 465), secure: c.secure !== false, requireTls: c.require_tls !== false, user: row.config.username || row.email, pass: s.password, ...tlsOpt() };
}

async function withImap(row, fn) {
  const c = await imap.open(imapOpts(row));
  try { return await fn(c); } finally { await c.logout(); }
}

const makeId = (mailbox, uid) => `${encodeURIComponent(mailbox)}:${uid}`;
function parseId(id) {
  const m = String(id).match(/^(.+):(\d+)$/);
  if (!m) throw Object.assign(new Error('not a valid message id for this account'), { status: 400 });
  return { mailbox: decodeURIComponent(m[1]), uid: Number(m[2]) };
}

const HEAD = 'UID FLAGS ENVELOPE RFC822.SIZE BODY.PEEK[HEADER.FIELDS (LIST-UNSUBSCRIBE PRECEDENCE)]';

function summary(mailbox, f) {
  const env = f.envelope || {};
  const extra = Object.values(f.sections)[0] ? f.sections[Object.keys(f.sections)[0]].toString('utf8') : '';
  return {
    id: makeId(mailbox, f.uid), from: env.from || null, to: env.to || [], subject: env.subject || '', date: env.date,
    snippet: '', unread: !(f.flags || []).some((x) => /\\seen/i.test(x)), message_id: env.messageId || '',
    newsletter: /list-unsubscribe/i.test(extra) || /precedence:\s*(bulk|list)/i.test(extra),
  };
}

async function specialFolder(c, use, fallbackNames) {
  const boxes = await c.list();
  const byFlag = boxes.find((b) => b.flags.includes(`\\${use}`));
  if (byFlag) return byFlag.name;
  const byName = boxes.find((b) => fallbackNames.some((n) => b.name.toLowerCase() === n || b.name.toLowerCase().endsWith(`/${n}`) || b.name.toLowerCase().endsWith(`.${n}`)));
  return byName ? byName.name : null;
}

const mail = {
  async search(row, { query = '', limit = 10, unread_only = false, folder = 'INBOX' }) {
    return withImap(row, async (c) => {
      await c.select(folder);
      const crit = [];
      if (query) crit.push('TEXT', imap.quote(String(query)));
      if (unread_only) crit.push('UNSEEN');
      if (!crit.length) crit.push('ALL');
      const uids = (await c.uidSearch(crit)).sort((a, b) => a - b).slice(-limit);
      if (!uids.length) return [];
      const items = await c.uidFetch(uids.join(','), HEAD);
      return items.sort((a, b) => b.uid - a.uid).map((f) => summary(folder, f));
    });
  },
  async read(row, id) {
    const { mailbox, uid } = parseId(id);
    return withImap(row, async (c) => {
      await c.select(mailbox);
      const [f] = await c.uidFetch(String(uid), 'UID FLAGS BODY.PEEK[]<0.2000000>');
      if (!f) throw Object.assign(new Error('message not found'), { status: 404 });
      const raw = f.sections['BODY[]'] || Buffer.alloc(0);
      const p = mime.parseMessage(raw);
      return { id, from: p.from, to: p.to, cc: p.cc, subject: p.subject, date: p.date, unread: !(f.flags || []).some((x) => /\\seen/i.test(x)),
        message_id: p.messageId, references: p.references, text: p.text, attachments: p.attachments, newsletter: p.listUnsubscribe };
    });
  },
  async draftReply(row, id, { text, reply_all }) {
    const m = await this.read(row, id);
    const to = [m.from && m.from.address].filter(Boolean);
    const cc = reply_all ? [...m.to, ...m.cc].map((a) => a.address).filter((a) => a && a !== row.email) : [];
    const { raw } = mime.buildMessage({ from: row.email, to, cc, subject: mime.reSubject(m.subject), text, inReplyTo: m.message_id, references: [m.references, m.message_id].filter(Boolean).join(' ') });
    const folder = await withImap(row, async (c) => {
      const drafts = (await specialFolder(c, 'drafts', ['drafts', 'draft'])) || 'Drafts';
      await c.append(drafts, ['\\Draft', '\\Seen'], raw);
      return drafts;
    });
    return { draft_id: `${encodeURIComponent(folder)}:new`, folder, to, cc, subject: mime.reSubject(m.subject) };
  },
  async send(row, { to, cc, subject, text, reply_to_id }) {
    let inReplyTo; let references; let subj = subject; let toList = to;
    if (reply_to_id) {
      const m = await this.read(row, reply_to_id);
      inReplyTo = m.message_id; references = [m.references, m.message_id].filter(Boolean).join(' ');
      subj = subj || mime.reSubject(m.subject); toList = toList || (m.from && m.from.address);
    }
    const { raw, messageId } = mime.buildMessage({ from: row.email, to: toList, cc, subject: subj, text, inReplyTo, references });
    const recips = [...mime.parseAddresses(Array.isArray(toList) ? toList.join(',') : toList || ''), ...mime.parseAddresses(Array.isArray(cc) ? cc.join(',') : cc || '')].map((a) => a.address);
    if (!recips.length) throw Object.assign(new Error('no recipients'), { status: 400 });
    await smtp.sendMail(smtpOpts(row), { from: row.email, recipients: recips, raw });
    // Keep a copy in Sent (Gmail and some hosts do this themselves; skip errors).
    await withImap(row, async (c) => { const sent = await specialFolder(c, 'sent', ['sent', 'sent items', 'sent mail']); if (sent) await c.append(sent, ['\\Seen'], raw); }).catch(() => {});
    return { sent: true, message_id: messageId };
  },
  async label(row, id, label) {
    const { mailbox, uid } = parseId(id);
    return withImap(row, async (c) => {
      const boxes = await c.list();
      let dest = boxes.find((b) => b.name.toLowerCase() === String(label).toLowerCase());
      if (!dest) { await c.command(['CREATE ', imap.quote(String(label))]); dest = { name: String(label) }; }
      await c.select(mailbox); await c.uidCopy(uid, dest.name);
      return { labeled: true, label: dest.name };
    });
  },
  async archive(row, id) {
    const { mailbox, uid } = parseId(id);
    return withImap(row, async (c) => {
      let dest = await specialFolder(c, 'archive', ['archive', 'archives']);
      if (!dest) { await c.command('CREATE "Archive"').catch(() => {}); dest = 'Archive'; }
      await c.select(mailbox); await c.uidMove(uid, dest);
      return { archived: true, folder: dest };
    });
  },
  // Watcher: new INBOX mail since the stored UID cursor. First run only sets the cursor.
  async newSince(row, state = {}) {
    return withImap(row, async (c) => {
      const info = await c.select('INBOX');
      const next = { uidvalidity: info.uidvalidity, last_uid: state.last_uid || 0 };
      if (!state.last_uid || state.uidvalidity !== info.uidvalidity) {
        next.last_uid = Math.max(0, (info.uidnext || 1) - 1);
        if (!info.uidnext) { const all = await c.uidSearch(['ALL']); next.last_uid = all.length ? Math.max(...all) : 0; }
        return { items: [], state: next, baseline: true };
      }
      const uids = (await c.uidSearch([`UID ${state.last_uid + 1}:*`])).filter((u) => u > state.last_uid).sort((a, b) => a - b).slice(-50);
      if (!uids.length) return { items: [], state: next };
      const items = (await c.uidFetch(uids.join(','), HEAD)).sort((a, b) => a.uid - b.uid);
      next.last_uid = Math.max(state.last_uid, ...items.map((f) => f.uid));
      return { items: items.map((f) => summary('INBOX', f)), state: next };
    });
  },
  async verify(row) { await withImap(row, async (c) => { await c.select('INBOX'); }); if ((row.config.smtp || {}).host) await smtp.verify(smtpOpts(row)); return true; },
};

function dav(row) {
  const c = row.config.caldav || {}; const s = creds(row);
  if (!c.url) throw Object.assign(new Error('no calendar (CalDAV) address set for this account'), { status: 400 });
  return new CalDav({ url: c.url, username: c.username || row.config.username || row.email, password: s.caldav_password || s.password });
}

const cal = {
  async list(row, from, to) {
    const events = await dav(row).list(from, to);
    return events.map((e) => {
      const me = (e.attendees || []).find((a) => a.email === row.email);
      return { id: e.href, title: e.title || '(no title)', start: e.start && e.start.iso, end: e.end && e.end.iso, all_day: !!(e.start && e.start.allDay),
        location: e.location || '', description: (e.description || '').slice(0, 2000), organizer: e.organizer || null, attendees: e.attendees,
        my_status: me ? me.status : null };
    }).sort((a, b) => String(a.start).localeCompare(String(b.start)));
  },
  async create(row, ev) { return dav(row).create({ ...ev, organizer: (ev.attendees || []).length ? row.email : null }); },
  async respond(row, id, response) { await dav(row).respond(id, row.email, response); return { responded: response }; },
  async verify(row) { await dav(row).discover(); return true; },
};

module.exports = { mail, cal, parseId, makeId };
