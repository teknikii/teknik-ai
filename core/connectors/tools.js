'use strict';
// Email + calendar tools for the agent loop (and the Crew). They only appear when the user has a
// connected account with that capability. Anything that leaves the server (sending mail, accepting an
// invite, creating an event, moving or labelling mail) needs the owner's approval every time.
const accounts = require('./index');

const clip = (s, n) => (s.length > n ? `${s.slice(0, n)}\n[truncated, ${s.length - n} more characters]` : s);
const who = (a) => (a ? (a.name ? `${a.name} <${a.address}>` : a.address) : 'unknown');
const ACCOUNT = { type: 'string', description: 'Which connected account (email address). Optional; defaults to the first one.' };

const DEFS = {
  mail_search: { cap: 'mail', approval: false, description: 'Search email in a connected inbox. Empty query lists the newest messages.',
    parameters: { type: 'object', properties: { query: { type: 'string' }, unread_only: { type: 'boolean' }, limit: { type: 'number', description: '1-25, default 10' }, account: ACCOUNT } } },
  mail_read: { cap: 'mail', approval: false, description: 'Read one email (from mail_search ids) with its full text.',
    parameters: { type: 'object', properties: { id: { type: 'string' }, account: ACCOUNT }, required: ['id'] } },
  mail_draft_reply: { cap: 'mail', approval: false, description: 'Write a reply as a DRAFT in the mailbox. Never sends; the owner sends it or asks you to with mail_send.',
    parameters: { type: 'object', properties: { id: { type: 'string' }, text: { type: 'string' }, reply_all: { type: 'boolean' }, account: ACCOUNT }, required: ['id', 'text'] } },
  mail_send: { cap: 'mail', approval: true, description: 'Send an email (new, or a reply when reply_to_id is set). The owner approves every send.',
    parameters: { type: 'object', properties: { to: { type: 'string', description: 'comma separated addresses' }, cc: { type: 'string' }, subject: { type: 'string' }, text: { type: 'string' }, reply_to_id: { type: 'string' }, account: ACCOUNT }, required: ['text'] } },
  mail_label: { cap: 'mail', approval: true, description: 'Add a label (Gmail label, Outlook category, or IMAP folder copy) to an email.',
    parameters: { type: 'object', properties: { id: { type: 'string' }, label: { type: 'string' }, account: ACCOUNT }, required: ['id', 'label'] } },
  mail_archive: { cap: 'mail', approval: true, description: 'Archive an email (remove it from the inbox).',
    parameters: { type: 'object', properties: { id: { type: 'string' }, account: ACCOUNT }, required: ['id'] } },
  cal_list: { cap: 'calendar', approval: false, description: 'List calendar events in a time range (default: now to 7 days ahead). Times are ISO 8601.',
    parameters: { type: 'object', properties: { from: { type: 'string' }, to: { type: 'string' }, account: ACCOUNT } } },
  cal_create: { cap: 'calendar', approval: true, description: 'Create a calendar event (and invite attendees). The owner approves it.',
    parameters: { type: 'object', properties: { title: { type: 'string' }, start: { type: 'string' }, end: { type: 'string' }, location: { type: 'string' }, description: { type: 'string' }, attendees: { type: 'array', items: { type: 'string' } }, account: ACCOUNT }, required: ['title', 'start', 'end'] } },
  cal_respond: { cap: 'calendar', approval: true, description: 'Accept, decline or tentatively accept an event invite. The owner approves it.',
    parameters: { type: 'object', properties: { id: { type: 'string' }, response: { type: 'string', enum: ['accept', 'decline', 'tentative'] }, account: ACCOUNT }, required: ['id', 'response'] } },
};
const NAMES = Object.keys(DEFS);

function fmtList(items, account) {
  if (!items.length) return `No messages found in ${account}.`;
  return items.map((m, i) => `${i + 1}. ${m.unread ? '[unread] ' : ''}${m.subject || '(no subject)'}\n   from ${who(m.from)}, ${m.date || ''}\n   id: ${m.id}${m.snippet ? `\n   ${m.snippet.slice(0, 160)}` : ''}`).join('\n');
}

function fmtEvents(evs) {
  if (!evs.length) return 'No events in that range.';
  return evs.map((e) => `- ${e.start}${e.all_day ? ' (all day)' : ` to ${e.end}`}: ${e.title}${e.location ? ` @ ${e.location}` : ''}${e.my_status ? ` [you: ${e.my_status}]` : ''}\n  id: ${e.id}${e.organizer ? `, organizer ${e.organizer.email}` : ''}${e.attendees && e.attendees.length ? `, ${e.attendees.length} attendees` : ''}`).join('\n');
}

const needDate = (v, name) => { const d = new Date(v); if (Number.isNaN(d.getTime())) throw Object.assign(new Error(`${name} is not a valid date/time`), { status: 400 }); return d; };

async function run(name, args, { userId }) {
  const def = DEFS[name];
  if (!def) return { ok: false, result: `unknown tool ${name}` };
  try {
    const row = await accounts.pick(userId, def.cap, args.account);
    const d = accounts.driver(row);
    switch (name) {
      case 'mail_search': {
        const limit = Math.min(Math.max(Number(args.limit) || 10, 1), 25);
        return { ok: true, result: clip(`Account: ${row.email}\n${fmtList(await d.mail.search(row, { query: String(args.query || ''), limit, unread_only: !!args.unread_only }), row.email)}`, 12000) };
      }
      case 'mail_read': {
        const m = await d.mail.read(row, String(args.id || ''));
        const att = m.attachments && m.attachments.length ? `\nAttachments: ${m.attachments.map((a) => a.name).join(', ')}` : '';
        return { ok: true, result: clip(`Subject: ${m.subject}\nFrom: ${who(m.from)}\nTo: ${(m.to || []).map(who).join(', ')}${m.cc && m.cc.length ? `\nCc: ${m.cc.map(who).join(', ')}` : ''}\nDate: ${m.date}${att}\n\n${m.text || '(no text)'}`, 20000) };
      }
      case 'mail_draft_reply': {
        if (!String(args.text || '').trim()) return { ok: false, result: 'text is empty' };
        const r = await d.mail.draftReply(row, String(args.id || ''), { text: String(args.text), reply_all: !!args.reply_all });
        return { ok: true, result: `Draft saved in ${row.email} (not sent). To: ${(r.to || []).join(', ')}${r.cc && r.cc.length ? `, Cc: ${r.cc.join(', ')}` : ''}. Subject: ${r.subject}` };
      }
      case 'mail_send': {
        if (!String(args.text || '').trim()) return { ok: false, result: 'text is empty' };
        if (!args.reply_to_id && !args.to) return { ok: false, result: 'to is required for a new email' };
        await d.mail.send(row, { to: args.to, cc: args.cc, subject: args.subject, text: String(args.text), reply_to_id: args.reply_to_id });
        return { ok: true, result: `Sent from ${row.email}.` };
      }
      case 'mail_label': { const r = await d.mail.label(row, String(args.id || ''), String(args.label || '').slice(0, 100)); return { ok: true, result: `Labelled "${r.label}".` }; }
      case 'mail_archive': { await d.mail.archive(row, String(args.id || '')); return { ok: true, result: 'Archived.' }; }
      case 'cal_list': {
        const from = args.from ? needDate(args.from, 'from') : new Date();
        const to = args.to ? needDate(args.to, 'to') : new Date(from.getTime() + 7 * 86400000);
        if (to - from > 93 * 86400000) return { ok: false, result: 'range too long (max about 3 months)' };
        return { ok: true, result: clip(`Calendar: ${row.email}\n${fmtEvents(await d.cal.list(row, from, to))}`, 12000) };
      }
      case 'cal_create': {
        const start = needDate(args.start, 'start'); const end = needDate(args.end, 'end');
        if (end <= start) return { ok: false, result: 'end must be after start' };
        const attendees = (Array.isArray(args.attendees) ? args.attendees : String(args.attendees || '').split(',')).map((x) => String(x).trim()).filter(Boolean).slice(0, 50);
        const r = await d.cal.create(row, { title: String(args.title || '').slice(0, 300), start, end, location: args.location ? String(args.location).slice(0, 300) : '', description: args.description ? String(args.description).slice(0, 5000) : '', attendees });
        return { ok: true, result: `Event created in ${row.email} (id ${r.id}).` };
      }
      case 'cal_respond': {
        if (!['accept', 'decline', 'tentative'].includes(args.response)) return { ok: false, result: 'response must be accept, decline or tentative' };
        await d.cal.respond(row, String(args.id || ''), args.response);
        return { ok: true, result: `Responded "${args.response}".` };
      }
    }
    return { ok: false, result: 'not handled' };
  } catch (e) {
    return { ok: false, result: `${name} failed: ${e.message}` };
  }
}

// Dynamic tools for this user (same shape as core/dyntools.js entries).
async function forUser(userId) {
  const rows = await accounts.list(userId);
  const caps = new Set(rows.flatMap((r) => accounts.capabilities(r)));
  if (!caps.size) return [];
  const emails = rows.map((r) => r.email).join(', ');
  return NAMES.filter((n) => caps.has(DEFS[n].cap)).map((n) => ({
    name: n, source: { kind: 'connector', tool: n },
    description: `${DEFS[n].description} Connected: ${emails}.`.slice(0, 1024),
    parameters: DEFS[n].parameters, needsApproval: DEFS[n].approval, readOnly: /_(search|read|list)$/.test(n),
    run: (args, ctx) => run(n, args || {}, { userId: (ctx && ctx.userId) || userId }),
  }));
}

module.exports = { DEFS, NAMES, run, forUser };
