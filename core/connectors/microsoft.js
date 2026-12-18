'use strict';
// Outlook mail + calendar over Microsoft Graph. Ids are Graph ids.
const oauth = require('./oauth');
const { htmlToText } = require('../safe-fetch');

const G = () => process.env.TEKNIK_MS_GRAPH_URL || 'https://graph.microsoft.com/v1.0';

async function api(row, method, path, body, headers = {}) {
  const token = await oauth.accessToken(row);
  const r = await fetch(path.startsWith('http') ? path : `${G()}${path}`, {
    method, headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(20000),
  });
  const text = await r.text();
  let j = {}; try { j = text ? JSON.parse(text) : {}; } catch { j = { raw: text }; }
  if (!r.ok) throw Object.assign(new Error(`Microsoft ${r.status}: ${(j.error && j.error.message) || text.slice(0, 200)}`), { status: r.status });
  return j;
}

const addr = (a) => (a && a.emailAddress ? { name: a.emailAddress.name || '', address: String(a.emailAddress.address || '').toLowerCase() } : null);
const rcpt = (list) => (Array.isArray(list) ? list : String(list || '').split(',')).map((x) => String(x).trim()).filter(Boolean).map((address) => ({ emailAddress: { address } }));
const SEL = 'id,conversationId,subject,from,toRecipients,ccRecipients,receivedDateTime,bodyPreview,isRead,internetMessageId,internetMessageHeaders';

function summary(m) {
  const headers = m.internetMessageHeaders || [];
  const h = (n) => (headers.find((x) => x.name.toLowerCase() === n) || {}).value || '';
  return {
    id: m.id, thread_id: m.conversationId, from: addr(m.from), to: (m.toRecipients || []).map(addr),
    subject: m.subject || '', date: m.receivedDateTime || null, snippet: m.bodyPreview || '', unread: m.isRead === false,
    message_id: m.internetMessageId || '', newsletter: !!h('list-unsubscribe') || /bulk|list/i.test(h('precedence')),
  };
}

const mail = {
  async search(row, { query = '', limit = 10, unread_only = false }) {
    let url;
    if (query) url = `/me/messages?$search=${encodeURIComponent(`"${String(query).replace(/"/g, '')}"`)}&$top=${limit}&$select=${SEL}`;
    else url = `/me/mailFolders/inbox/messages?$top=${limit}&$orderby=receivedDateTime desc&$select=${SEL}${unread_only ? '&$filter=isRead eq false' : ''}`;
    const j = await api(row, 'GET', url);
    let out = (j.value || []).map(summary);
    if (unread_only && query) out = out.filter((m) => m.unread);
    return out.slice(0, limit);
  },
  async read(row, id) {
    const m = await api(row, 'GET', `/me/messages/${encodeURIComponent(id)}?$select=${SEL},body,hasAttachments`, null, { prefer: 'outlook.body-content-type="text"' });
    const body = m.body || {};
    const text = body.contentType === 'html' ? htmlToText(body.content || '').text : (body.content || '');
    let attachments = [];
    if (m.hasAttachments) attachments = ((await api(row, 'GET', `/me/messages/${encodeURIComponent(id)}/attachments?$select=name,contentType`)).value || []).map((a) => ({ name: a.name, type: a.contentType }));
    return { ...summary(m), cc: (m.ccRecipients || []).map(addr), text: text.trim(), attachments };
  },
  async draftReply(row, id, { text, reply_all }) {
    const d = await api(row, 'POST', `/me/messages/${encodeURIComponent(id)}/${reply_all ? 'createReplyAll' : 'createReply'}`, { comment: text });
    return { draft_id: d.id, to: (d.toRecipients || []).map((a) => addr(a).address), cc: (d.ccRecipients || []).map((a) => addr(a).address), subject: d.subject };
  },
  async send(row, { to, cc, subject, text, reply_to_id }) {
    if (reply_to_id) {
      await api(row, 'POST', `/me/messages/${encodeURIComponent(reply_to_id)}/reply`, { comment: text, ...(to ? { message: { toRecipients: rcpt(to), ...(cc ? { ccRecipients: rcpt(cc) } : {}) } } : {}) });
      return { sent: true };
    }
    await api(row, 'POST', '/me/sendMail', { message: { subject: subject || '', body: { contentType: 'Text', content: text || '' }, toRecipients: rcpt(to), ccRecipients: rcpt(cc) }, saveToSentItems: true });
    return { sent: true };
  },
  async label(row, id, label) {
    const m = await api(row, 'GET', `/me/messages/${encodeURIComponent(id)}?$select=categories`);
    const categories = [...new Set([...(m.categories || []), String(label)])];
    await api(row, 'PATCH', `/me/messages/${encodeURIComponent(id)}`, { categories });
    return { labeled: true, label: String(label) };
  },
  async archive(row, id) {
    await api(row, 'POST', `/me/messages/${encodeURIComponent(id)}/move`, { destinationId: 'archive' });
    return { archived: true };
  },
  async recent(row, limit = 15) {
    const j = await api(row, 'GET', `/me/mailFolders/inbox/messages?$top=${limit}&$orderby=receivedDateTime desc&$select=${SEL}`);
    return (j.value || []).map(summary);
  },
};

const iso = (dt) => (dt && dt.dateTime ? `${dt.dateTime.replace(/\.\d+$/, '')}${/Z|[+-]\d\d:?\d\d$/.test(dt.dateTime) ? '' : 'Z'}` : null);
const STATUS = { accepted: 'accepted', declined: 'declined', tentativelyAccepted: 'tentative', none: 'needsAction', notResponded: 'needsAction', organizer: 'accepted' };

const cal = {
  async list(row, from, to) {
    const q = new URLSearchParams({ startDateTime: new Date(from).toISOString(), endDateTime: new Date(to).toISOString(), $top: '50', $orderby: 'start/dateTime' });
    const j = await api(row, 'GET', `/me/calendarView?${q}`, null, { prefer: 'outlook.timezone="UTC"' });
    return (j.value || []).filter((e) => !e.isCancelled).map((e) => ({
      id: e.id, title: e.subject || '(no title)', start: e.isAllDay ? (e.start.dateTime || '').slice(0, 10) : iso(e.start), end: e.isAllDay ? (e.end.dateTime || '').slice(0, 10) : iso(e.end),
      all_day: !!e.isAllDay, location: (e.location && e.location.displayName) || '', description: (e.bodyPreview || '').slice(0, 2000),
      organizer: e.organizer ? addr(e.organizer) && { email: addr(e.organizer).address, name: addr(e.organizer).name } : null,
      attendees: (e.attendees || []).map((a) => ({ email: addr(a).address, name: addr(a).name, status: STATUS[(a.status || {}).response] || 'needsAction' })),
      my_status: STATUS[(e.responseStatus || {}).response] || null, url: e.webLink,
    }));
  },
  async create(row, { title, start, end, location, description, attendees = [] }) {
    const e = await api(row, 'POST', '/me/events', {
      subject: title, body: { contentType: 'Text', content: description || '' },
      start: { dateTime: new Date(start).toISOString().replace('Z', ''), timeZone: 'UTC' }, end: { dateTime: new Date(end).toISOString().replace('Z', ''), timeZone: 'UTC' },
      location: location ? { displayName: location } : undefined, attendees: attendees.map((address) => ({ emailAddress: { address }, type: 'required' })),
    });
    return { id: e.id, url: e.webLink };
  },
  async respond(row, id, response) {
    const action = { accept: 'accept', decline: 'decline', tentative: 'tentativelyAccept' }[response];
    await api(row, 'POST', `/me/events/${encodeURIComponent(id)}/${action}`, { sendResponse: true });
    return { responded: response };
  },
};

module.exports = { mail, cal };
