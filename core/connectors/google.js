'use strict';
// Gmail + Google Calendar over REST. Ids: Gmail message ids, Calendar event ids (primary calendar).
const oauth = require('./oauth');
const mime = require('./mime');
const { htmlToText } = require('../safe-fetch');

const GMAIL = () => process.env.TEKNIK_GOOGLE_GMAIL_URL || 'https://gmail.googleapis.com/gmail/v1';
const CAL = () => process.env.TEKNIK_GOOGLE_CAL_URL || 'https://www.googleapis.com/calendar/v3';

async function api(row, method, url, body) {
  const token = await oauth.accessToken(row);
  const r = await fetch(url, {
    method, headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(20000),
  });
  const text = await r.text();
  let j = {}; try { j = text ? JSON.parse(text) : {}; } catch { j = { raw: text }; }
  if (!r.ok) throw Object.assign(new Error(`Google ${r.status}: ${(j.error && (j.error.message || j.error)) || text.slice(0, 200)}`), { status: r.status });
  return j;
}

const hdr = (msg, name) => ((msg.payload && msg.payload.headers) || []).find((h) => h.name.toLowerCase() === name.toLowerCase())?.value || '';
const b64 = (s) => Buffer.from(String(s || '').replace(/-/g, '+').replace(/_/g, '/'), 'base64');

function summary(msg) {
  return {
    id: msg.id, thread_id: msg.threadId,
    from: mime.parseAddresses(hdr(msg, 'From'))[0] || null,
    to: mime.parseAddresses(hdr(msg, 'To')),
    subject: mime.decodeWords(hdr(msg, 'Subject')),
    date: msg.internalDate ? new Date(Number(msg.internalDate)).toISOString() : null,
    snippet: msg.snippet || '', unread: (msg.labelIds || []).includes('UNREAD'),
    message_id: hdr(msg, 'Message-ID'), newsletter: !!hdr(msg, 'List-Unsubscribe') || /bulk|list/i.test(hdr(msg, 'Precedence')),
  };
}

function bodyText(payload) {
  let plain = null; let html = null; const attachments = [];
  const visit = (p) => {
    if (!p) return;
    if (p.filename) { attachments.push({ name: p.filename, type: p.mimeType }); return; }
    if (p.mimeType === 'text/plain' && p.body && p.body.data && plain == null) plain = b64(p.body.data).toString('utf8');
    else if (p.mimeType === 'text/html' && p.body && p.body.data && html == null) html = b64(p.body.data).toString('utf8');
    (p.parts || []).forEach(visit);
  };
  visit(payload);
  return { text: (plain || (html ? htmlToText(html).text : '')).trim(), attachments };
}

const META = 'format=metadata&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Subject&metadataHeaders=Message-ID&metadataHeaders=List-Unsubscribe&metadataHeaders=Precedence';

const mail = {
  async search(row, { query = '', limit = 10, unread_only = false }) {
    const q = [query, unread_only ? 'is:unread' : ''].filter(Boolean).join(' ') || 'in:inbox';
    const list = await api(row, 'GET', `${GMAIL()}/users/me/messages?maxResults=${limit}&q=${encodeURIComponent(q)}`);
    const out = [];
    for (const m of (list.messages || []).slice(0, limit)) out.push(summary(await api(row, 'GET', `${GMAIL()}/users/me/messages/${m.id}?${META}`)));
    return out;
  },
  async read(row, id) {
    const m = await api(row, 'GET', `${GMAIL()}/users/me/messages/${encodeURIComponent(id)}?format=full`);
    return { ...summary(m), cc: mime.parseAddresses(hdr(m, 'Cc')), references: hdr(m, 'References'), ...bodyText(m.payload) };
  },
  async replyMeta(row, id) {
    const m = await this.read(row, id);
    return { m, refs: [m.references, m.message_id].filter(Boolean).join(' ') };
  },
  async draftReply(row, id, { text, reply_all }) {
    const { m, refs } = await this.replyMeta(row, id);
    const to = [m.from && m.from.address].filter(Boolean);
    const cc = reply_all ? [...m.to, ...m.cc].map((a) => a.address).filter((a) => a && a !== row.email) : [];
    const { raw } = mime.buildMessage({ from: row.email, to, cc, subject: mime.reSubject(m.subject), text, inReplyTo: m.message_id, references: refs });
    const d = await api(row, 'POST', `${GMAIL()}/users/me/drafts`, { message: { raw: Buffer.from(raw).toString('base64url'), threadId: m.thread_id } });
    return { draft_id: d.id, to, cc, subject: mime.reSubject(m.subject) };
  },
  async send(row, { to, cc, subject, text, reply_to_id }) {
    let threadId; let inReplyTo; let references; let subj = subject;
    if (reply_to_id) { const { m, refs } = await this.replyMeta(row, reply_to_id); threadId = m.thread_id; inReplyTo = m.message_id; references = refs; subj = subj || mime.reSubject(m.subject); }
    const { raw } = mime.buildMessage({ from: row.email, to, cc, subject: subj, text, inReplyTo, references });
    const s = await api(row, 'POST', `${GMAIL()}/users/me/messages/send`, { raw: Buffer.from(raw).toString('base64url'), ...(threadId ? { threadId } : {}) });
    return { sent: true, id: s.id };
  },
  async label(row, id, label) {
    const labels = await api(row, 'GET', `${GMAIL()}/users/me/labels`);
    let l = (labels.labels || []).find((x) => x.name.toLowerCase() === String(label).toLowerCase());
    if (!l) l = await api(row, 'POST', `${GMAIL()}/users/me/labels`, { name: String(label), labelListVisibility: 'labelShow', messageListVisibility: 'show' });
    await api(row, 'POST', `${GMAIL()}/users/me/messages/${encodeURIComponent(id)}/modify`, { addLabelIds: [l.id] });
    return { labeled: true, label: l.name };
  },
  async archive(row, id) {
    await api(row, 'POST', `${GMAIL()}/users/me/messages/${encodeURIComponent(id)}/modify`, { removeLabelIds: ['INBOX'] });
    return { archived: true };
  },
  // Newest inbox mail for the watcher.
  async recent(row, limit = 15) {
    const list = await api(row, 'GET', `${GMAIL()}/users/me/messages?maxResults=${limit}&q=${encodeURIComponent('in:inbox newer_than:2d')}`);
    const out = [];
    for (const m of (list.messages || []).slice(0, limit)) out.push(summary(await api(row, 'GET', `${GMAIL()}/users/me/messages/${m.id}?${META}`)));
    return out;
  },
};

function eventOut(e, me) {
  const start = e.start || {}; const end = e.end || {};
  const self = (e.attendees || []).find((a) => a.self || (a.email || '').toLowerCase() === me);
  return {
    id: e.id, title: e.summary || '(no title)', start: start.dateTime || start.date, end: end.dateTime || end.date, all_day: !!start.date,
    location: e.location || '', description: (e.description || '').slice(0, 2000), status: e.status,
    organizer: e.organizer ? { email: (e.organizer.email || '').toLowerCase(), name: e.organizer.displayName || '' } : null,
    attendees: (e.attendees || []).map((a) => ({ email: (a.email || '').toLowerCase(), name: a.displayName || '', status: a.responseStatus })),
    my_status: self ? self.responseStatus : null, url: e.htmlLink,
  };
}

const cal = {
  async list(row, from, to) {
    const q = new URLSearchParams({ timeMin: new Date(from).toISOString(), timeMax: new Date(to).toISOString(), singleEvents: 'true', orderBy: 'startTime', maxResults: '50' });
    const j = await api(row, 'GET', `${CAL()}/calendars/primary/events?${q}`);
    return (j.items || []).filter((e) => e.status !== 'cancelled').map((e) => eventOut(e, row.email));
  },
  async create(row, { title, start, end, location, description, attendees = [] }) {
    const e = await api(row, 'POST', `${CAL()}/calendars/primary/events?sendUpdates=all`, {
      summary: title, location, description, start: { dateTime: new Date(start).toISOString() }, end: { dateTime: new Date(end).toISOString() },
      attendees: attendees.map((email) => ({ email })),
    });
    return { id: e.id, url: e.htmlLink };
  },
  async respond(row, id, response) {
    const e = await api(row, 'GET', `${CAL()}/calendars/primary/events/${encodeURIComponent(id)}`);
    const status = { accept: 'accepted', decline: 'declined', tentative: 'tentative' }[response];
    let found = false;
    const attendees = (e.attendees || []).map((a) => {
      if (a.self || (a.email || '').toLowerCase() === row.email) { found = true; return { ...a, responseStatus: status }; }
      return a;
    });
    if (!found) throw new Error('You are not an attendee of this event');
    await api(row, 'PATCH', `${CAL()}/calendars/primary/events/${encodeURIComponent(id)}?sendUpdates=all`, { attendees });
    return { responded: status };
  },
};

module.exports = { mail, cal };
