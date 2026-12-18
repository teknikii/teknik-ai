'use strict';
// CalDAV (RFC 4791) over fetch with Basic auth, plus a small iCalendar reader/writer.
// Event ids are the event's href on the server.
const crypto = require('crypto');

// ---------- iCalendar ----------
function unfold(text) { return String(text).replace(/\r\n/g, '\n').replace(/\n[ \t]/g, ''); }

function parseLine(line) {
  const i = line.indexOf(':');
  if (i < 0) return null;
  const left = line.slice(0, i); const value = line.slice(i + 1);
  const [name, ...ps] = left.split(';');
  const params = {};
  for (const p of ps) { const j = p.indexOf('='); if (j > 0) params[p.slice(0, j).toUpperCase()] = p.slice(j + 1).replace(/^"|"$/g, ''); }
  return { name: name.toUpperCase(), params, value };
}

const unescapeText = (s) => String(s || '').replace(/\\n/gi, '\n').replace(/\\([,;\\])/g, '$1');
const escapeText = (s) => String(s || '').replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');

// Local wall-clock time in an IANA zone -> UTC Date (two-pass offset correction).
function zonedToUtc(y, mo, d, h, mi, s, tz) {
  let guess = Date.UTC(y, mo - 1, d, h, mi, s);
  for (let k = 0; k < 2; k++) {
    let parts;
    try {
      parts = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
        .formatToParts(new Date(guess)).reduce((a, p) => { a[p.type] = Number(p.value); return a; }, {});
    } catch { return new Date(Date.UTC(y, mo - 1, d, h, mi, s)); }
    const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour % 24, parts.minute, parts.second);
    guess -= asUtc - Date.UTC(y, mo - 1, d, h, mi, s);
  }
  return new Date(guess);
}

// DTSTART value + params -> {iso, allDay}
function parseDate(p) {
  if (!p) return null;
  const v = p.value.trim();
  let m = v.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (m || p.params.VALUE === 'DATE') { m = m || v.match(/^(\d{4})(\d{2})(\d{2})/); return { iso: `${m[1]}-${m[2]}-${m[3]}`, allDay: true }; }
  m = v.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/);
  if (!m) return null;
  const [y, mo, d, h, mi, s] = m.slice(1, 7).map(Number);
  if (m[7] === 'Z') return { iso: new Date(Date.UTC(y, mo - 1, d, h, mi, s)).toISOString(), allDay: false };
  if (p.params.TZID) return { iso: zonedToUtc(y, mo, d, h, mi, s, p.params.TZID).toISOString(), allDay: false };
  return { iso: new Date(Date.UTC(y, mo - 1, d, h, mi, s)).toISOString(), allDay: false }; // floating: treat as UTC
}

function parseEvents(ics) {
  const events = []; let cur = null; let depth = 0;
  for (const raw of unfold(ics).split('\n')) {
    const line = raw.trimEnd(); if (!line) continue;
    if (line === 'BEGIN:VEVENT') { cur = { attendees: [] }; depth = 0; continue; }
    if (!cur) continue;
    if (line.startsWith('BEGIN:')) { depth++; continue; }
    if (line.startsWith('END:')) { if (line === 'END:VEVENT' && depth === 0) { events.push(cur); cur = null; } else depth--; continue; }
    if (depth) continue; // inside VALARM etc.
    const p = parseLine(line); if (!p) continue;
    if (p.name === 'UID') cur.uid = p.value;
    else if (p.name === 'SUMMARY') cur.title = unescapeText(p.value);
    else if (p.name === 'DESCRIPTION') cur.description = unescapeText(p.value);
    else if (p.name === 'LOCATION') cur.location = unescapeText(p.value);
    else if (p.name === 'DTSTART') cur.start = parseDate(p);
    else if (p.name === 'DTEND') cur.end = parseDate(p);
    else if (p.name === 'RECURRENCE-ID') cur.recurrenceId = p.value;
    else if (p.name === 'STATUS') cur.status = p.value.toLowerCase();
    else if (p.name === 'ORGANIZER') cur.organizer = { email: p.value.replace(/^mailto:/i, '').toLowerCase(), name: p.params.CN || '' };
    else if (p.name === 'ATTENDEE') cur.attendees.push({ email: p.value.replace(/^mailto:/i, '').toLowerCase(), name: p.params.CN || '', status: (p.params.PARTSTAT || 'NEEDS-ACTION').toLowerCase() });
  }
  return events;
}

const icsDate = (d) => new Date(d).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
function fold(line) { const out = []; let s = line; while (Buffer.byteLength(s) > 74) { out.push(s.slice(0, 70)); s = ` ${s.slice(70)}`; } out.push(s); return out.join('\r\n'); }

function buildEvent({ uid, title, start, end, location, description, organizer, attendees = [] }) {
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Teknik//Connectors//EN', 'CALSCALE:GREGORIAN', 'BEGIN:VEVENT',
    `UID:${uid}`, `DTSTAMP:${icsDate(Date.now())}`, `DTSTART:${icsDate(start)}`, `DTEND:${icsDate(end)}`, `SUMMARY:${escapeText(title)}`];
  if (location) lines.push(`LOCATION:${escapeText(location)}`);
  if (description) lines.push(`DESCRIPTION:${escapeText(description)}`);
  if (organizer) lines.push(`ORGANIZER:mailto:${organizer}`);
  for (const a of attendees) lines.push(`ATTENDEE;RSVP=TRUE;PARTSTAT=NEEDS-ACTION;ROLE=REQ-PARTICIPANT:mailto:${a}`);
  lines.push('END:VEVENT', 'END:VCALENDAR');
  return lines.map(fold).join('\r\n') + '\r\n';
}

// Set our PARTSTAT in raw ics text (keeps everything else exactly).
function setPartstat(ics, email, partstat) {
  const lines = unfold(ics).split('\n'); let found = false;
  const out = lines.map((line) => {
    if (!/^ATTENDEE[;:]/i.test(line)) return line;
    const p = parseLine(line);
    if (!p || p.value.replace(/^mailto:/i, '').toLowerCase() !== email.toLowerCase()) return line;
    found = true;
    const left = line.slice(0, line.indexOf(':')).split(';').filter((x) => !/^PARTSTAT=/i.test(x) && !/^RSVP=/i.test(x));
    return `${left.join(';')};PARTSTAT=${partstat}:${p.value}`;
  });
  return { ics: out.map(fold).join('\r\n'), found };
}

// ---------- DAV ----------
const xmlUnescape = (s) => String(s).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#13;/g, '\r').replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n))).replace(/&amp;/g, '&');
const tag = (name) => new RegExp(`<(?:[\\w-]+:)?${name}\\b[^>]*>([\\s\\S]*?)</(?:[\\w-]+:)?${name}>`, 'gi');
function all(xml, name) { const out = []; let m; const re = tag(name); while ((m = re.exec(xml))) out.push(m[1]); return out; }
const first = (xml, name) => all(xml, name)[0];
const cdata = (s) => String(s || '').replace(/^\s*<!\[CDATA\[([\s\S]*)\]\]>\s*$/, '$1');

class CalDav {
  constructor({ url, username, password, fetchImpl }) {
    this.url = url.endsWith('/') ? url : `${url}/`; this.auth = `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
    this.fetch = fetchImpl || fetch; this.collection = null;
  }
  async req(method, url, { body, headers = {}, depth } = {}) {
    const h = { authorization: this.auth, ...headers };
    if (body) h['content-type'] = h['content-type'] || 'application/xml; charset=utf-8';
    if (depth != null) h.depth = String(depth);
    const r = await this.fetch(new URL(url, this.url).toString(), { method, headers: h, body, signal: AbortSignal.timeout(20000), redirect: 'follow' });
    const text = await r.text();
    if (r.status === 401) throw Object.assign(new Error('CalDAV login failed (check the username and app password)'), { status: 401 });
    return { status: r.status, text, etag: r.headers.get('etag') };
  }

  // Find a calendar collection: the URL itself, or principal -> calendar-home-set -> first VEVENT calendar.
  async discover() {
    if (this.collection) return this.collection;
    const propfind = (props) => `<?xml version="1.0"?><d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop>${props}</d:prop></d:propfind>`;
    let r = await this.req('PROPFIND', this.url, { depth: 0, body: propfind('<d:resourcetype/><d:current-user-principal/><c:calendar-home-set/>') });
    if (r.status >= 400) throw new Error(`CalDAV PROPFIND failed (${r.status})`);
    if (/<(?:[\w-]+:)?calendar\s*\/>/i.test(first(r.text, 'resourcetype') || '')) { this.collection = this.url; return this.collection; }
    let home = first(first(r.text, 'calendar-home-set') || '', 'href');
    if (!home) {
      const principal = first(first(r.text, 'current-user-principal') || '', 'href');
      if (!principal) throw new Error('CalDAV: could not find your calendars at this address');
      r = await this.req('PROPFIND', principal, { depth: 0, body: propfind('<c:calendar-home-set/>') });
      home = first(first(r.text, 'calendar-home-set') || '', 'href');
    }
    if (!home) throw new Error('CalDAV: no calendar home found');
    r = await this.req('PROPFIND', home.trim(), { depth: 1, body: propfind('<d:resourcetype/><d:displayname/><c:supported-calendar-component-set/>') });
    for (const resp of all(r.text, 'response')) {
      const rt = first(resp, 'resourcetype') || '';
      if (!/<(?:[\w-]+:)?calendar\s*\/>/i.test(rt)) continue;
      const comps = first(resp, 'supported-calendar-component-set');
      if (comps && !/VEVENT/i.test(comps)) continue;
      this.collection = new URL(first(resp, 'href').trim(), this.url).toString();
      return this.collection;
    }
    throw new Error('CalDAV: no event calendar found');
  }

  async list(from, to) {
    const col = await this.discover();
    const s = icsDate(from); const e = icsDate(to);
    const body = `<?xml version="1.0"?><c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><d:getetag/><c:calendar-data><c:expand start="${s}" end="${e}"/></c:calendar-data></d:prop><c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT"><c:time-range start="${s}" end="${e}"/></c:comp-filter></c:comp-filter></c:filter></c:calendar-query>`;
    const r = await this.req('REPORT', col, { depth: 1, body });
    if (r.status >= 400) throw new Error(`CalDAV REPORT failed (${r.status})`);
    const out = [];
    for (const resp of all(r.text, 'response')) {
      const href = (first(resp, 'href') || '').trim();
      const data = first(resp, 'calendar-data');
      if (!data) continue;
      for (const ev of parseEvents(xmlUnescape(cdata(data)))) out.push({ ...ev, href, etag: xmlUnescape(first(resp, 'getetag') || '').trim() });
    }
    return out;
  }

  async create(ev) {
    const col = await this.discover();
    const uid = `${crypto.randomUUID()}@teknik`;
    const href = new URL(`${encodeURIComponent(uid)}.ics`, col).toString();
    const r = await this.req('PUT', href, { body: buildEvent({ ...ev, uid }), headers: { 'content-type': 'text/calendar; charset=utf-8', 'if-none-match': '*' } });
    if (r.status >= 300) throw new Error(`CalDAV could not create the event (${r.status})`);
    return { id: new URL(href).pathname, uid };
  }

  async respond(href, email, response) {
    const got = await this.req('GET', href);
    if (got.status >= 400) throw new Error(`CalDAV event not found (${got.status})`);
    const partstat = { accept: 'ACCEPTED', decline: 'DECLINED', tentative: 'TENTATIVE' }[response];
    const { ics, found } = setPartstat(got.text, email, partstat);
    if (!found) throw new Error('You are not an attendee of this event');
    const r = await this.req('PUT', href, { body: ics, headers: { 'content-type': 'text/calendar; charset=utf-8', ...(got.etag ? { 'if-match': got.etag } : {}) } });
    if (r.status >= 300) throw new Error(`CalDAV could not save your response (${r.status})`);
    return true;
  }
}

module.exports = { CalDav, parseEvents, buildEvent, setPartstat, zonedToUtc, icsDate };
