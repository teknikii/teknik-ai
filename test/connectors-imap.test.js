'use strict';
// Any-provider email + calendar: the hand-written IMAP / SMTP / CalDAV clients against fake servers
// that speak the real protocols (IMAP and SMTP over TLS), the agent tools, and the watcher.
// Uses its own database, teknik_ai_test_conn (wiped at start).
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const envFile = fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8');
process.env.DATABASE_URL = envFile.match(/DATABASE_URL=(.*)/)[1].replace(/\/teknik_ai$/, '/teknik_ai_test_conn');
process.env.NODE_ENV = 'test';
process.env.TEKNIK_SECRET_KEY = crypto.randomBytes(32).toString('base64');
process.env.TEKNIK_CONNECTORS_INSECURE_TLS = '1'; // the fakes use a throwaway self-signed certificate
process.env.TEKNIK_FILES_DIR = path.join(require('os').tmpdir(), `tk-conn-files-${process.pid}`);

const F = require('./connectors-fakes');
const db = require('../core/db');
const auth = require('../core/auth');
const tools = require('../core/connectors/tools');
const watchers = require('../core/connectors/watchers');
const { createServer } = require('../core/server');

const USER = 'me@example.test'; const PASS = 'app pass "quoted" \\ ok';
let core, base, key, imapF, smtpF, davF, imapPort, smtpPort, davPort, userId;

async function call(method, p, body, k = key) {
  const r = await fetch(base + p, { method, headers: { authorization: `Bearer ${k}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* text */ }
  return { status: r.status, json, text };
}
const run = (name, args) => tools.run(name, args, { userId });

test.before(async () => {
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await db.migrate();
  const cert = F.selfSigned();
  imapF = F.makeImap({ user: USER, pass: PASS }, cert); imapPort = await F.listen(imapF.server);
  smtpF = F.makeSmtp({ user: USER, pass: PASS }, cert); smtpPort = await F.listen(smtpF.server);
  davF = F.makeCalDav({ user: USER, pass: PASS }); davPort = await F.listen(davF.server);
  key = await auth.createApiKey('owner', 'test');
  userId = (await db.query("SELECT id FROM users WHERE name = 'owner'")).rows[0].id;
  core = createServer(); await new Promise((r) => core.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${core.address().port}`;
  // mail already in the inbox
  imapF.add('INBOX', F.rawMessage({ from: '"Ana Boss" <ana@work.test>', to: USER, subject: '=?UTF-8?B?UXVhcnRlcmx5IHJlcG9ydCDinJM=?=', body: 'Please send the numbers by Friday.\nThanks, Ana', messageId: '<m1@work.test>' }));
  imapF.add('INBOX', F.rawMessage({ from: 'news@shop.test', to: USER, subject: 'Big sale', body: 'Buy things', messageId: '<n1@shop.test>', headers: 'List-Unsubscribe: <https://shop.test/u>' }));
  // an event with a time zone, where we are an attendee
  davF.events.set('/cal/ev1.ics', { etag: 'e1', ics: ['BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'UID:ev1@test', 'SUMMARY:Planning\\, Q1', 'LOCATION:Room 4',
    'DTSTART;TZID=America/Chicago:20991215T090000', 'DTEND;TZID=America/Chicago:20991215T100000', 'ORGANIZER;CN=Ana:mailto:ana@work.test',
    `ATTENDEE;CN=Me;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:${USER}`, 'BEGIN:VALARM', 'TRIGGER:-PT10M', 'END:VALARM', 'END:VEVENT', 'END:VCALENDAR', ''].join('\r\n') });
});
test.after(async () => { core.closeAllConnections?.(); core.close(); imapF.server.close(); smtpF.server.close(); davF.server.close(); await db.pool.end();
  // Core may hold a LISTEN connection (key revocations) that never closes by itself.
  setTimeout(() => process.exit(0), 50).unref();
});

const accountBody = (extra = {}) => ({
  email: USER, password: PASS, label: 'Work',
  imap_host: '127.0.0.1', imap_port: imapPort, smtp_host: '127.0.0.1', smtp_port: smtpPort, smtp_secure: true,
  caldav_url: `http://127.0.0.1:${davF.server.address().port}/cal/`, ...extra,
});

test('connecting checks the login; a wrong password is refused and nothing is saved', async () => {
  const bad = await call('POST', '/api/connectors/imap', accountBody({ password: 'wrong' }));
  assert.equal(bad.status, 400); assert.match(bad.json.error.message, /Could not connect/);
  assert.equal((await call('GET', '/api/connectors')).json.data.length, 0);
  const ok = await call('POST', '/api/connectors/imap', accountBody());
  assert.equal(ok.status, 201, ok.text);
  assert.deepEqual(ok.json.capabilities, ['mail', 'calendar']);
  assert.ok(!JSON.stringify(ok.json).includes(PASS), 'the password is never returned');
  const row = (await db.query('SELECT secret, config FROM connector_accounts')).rows[0];
  assert.ok(!row.secret.includes('app pass') && !JSON.stringify(row.config).includes('app pass'), 'password encrypted at rest');
});

test('mail_search and mail_read decode MIME and encoded-word subjects', async () => {
  const s = await run('mail_search', { query: 'numbers' });
  assert.equal(s.ok, true, s.result);
  assert.match(s.result, /Quarterly report ✓/);
  assert.match(s.result, /Ana Boss <ana@work\.test>/);
  const id = s.result.match(/id: (\S+)/)[1];
  const r = await run('mail_read', { id });
  assert.equal(r.ok, true, r.result);
  assert.match(r.result, /Please send the numbers by Friday\./);
  const all = await run('mail_search', {});
  assert.match(all.result, /Big sale/);
});

test('mail_draft_reply saves a threaded draft and never sends', async () => {
  const id = (await run('mail_search', { query: 'numbers' })).result.match(/id: (\S+)/)[1];
  const before = smtpF.sent.length;
  const r = await run('mail_draft_reply', { id, text: 'Numbers attached tomorrow.' });
  assert.equal(r.ok, true, r.result);
  assert.equal(smtpF.sent.length, before, 'no SMTP traffic for a draft');
  const draft = imapF.boxes.Drafts.msgs.at(-1).raw.toString();
  assert.match(draft, /In-Reply-To: <m1@work\.test>/);
  assert.match(draft, /Subject: =\?UTF-8\?B\?/);
  assert.match(draft, /To: ana@work\.test/);
  assert.ok(imapF.log.some((l) => l.cmd === 'APPEND' && l.flags && l.flags.includes('\\Draft')));
});

test('mail_send goes out over SMTP (and is copied to Sent); archive moves the mail', async () => {
  const id = (await run('mail_search', { query: 'numbers' })).result.match(/id: (\S+)/)[1];
  const r = await run('mail_send', { reply_to_id: id, text: 'Here you go.' });
  assert.equal(r.ok, true, r.result);
  const m = smtpF.sent.at(-1);
  assert.deepEqual(m.rcpt, ['ana@work.test']);
  assert.equal(m.from, USER);
  assert.match(m.raw, /In-Reply-To: <m1@work\.test>/);
  assert.equal(imapF.boxes.Sent.msgs.length, 1);
  const a = await run('mail_archive', { id });
  assert.equal(a.ok, true, a.result);
  assert.equal(imapF.boxes.Archive.msgs.length, 1);
  assert.ok(!imapF.boxes.INBOX.msgs.some((x) => x.raw.toString().includes('<m1@work.test>')));
});

test('calendar: list converts time zones, respond sets PARTSTAT with If-Match, create PUTs a new event', async () => {
  const l = await run('cal_list', { from: '2099-12-14T00:00:00Z', to: '2099-12-16T00:00:00Z' });
  assert.equal(l.ok, true, l.result);
  assert.match(l.result, /2099-12-15T15:00:00\.000Z to 2099-12-15T16:00:00\.000Z: Planning, Q1 @ Room 4 \[you: needs-action\]/);
  const r = await run('cal_respond', { id: '/cal/ev1.ics', response: 'accept' });
  assert.equal(r.ok, true, r.result);
  const put = davF.puts.at(-1);
  put.ics = put.ics.replace(/\r\n[ \t]/g, '');
  assert.equal(put.ifMatch, '"e1"');
  assert.match(put.ics, new RegExp(`ATTENDEE;CN=Me;PARTSTAT=ACCEPTED:mailto:${USER.replace('.', '\\.')}`));
  assert.match(put.ics, /BEGIN:VALARM/, 'the rest of the event is kept');
  const c = await run('cal_create', { title: 'Lunch', start: '2099-12-20T12:00:00Z', end: '2099-12-20T13:00:00Z', attendees: ['ana@work.test'] });
  assert.equal(c.ok, true, c.result);
  const created = davF.puts.at(-1);
  created.ics = created.ics.replace(/\r\n[ \t]/g, ''); // unfold (RFC 5545 folds lines over 75 bytes)
  assert.equal(created.ifNoneMatch, '*');
  assert.match(created.ics, /DTSTART:20991220T120000Z/);
  assert.match(created.ics, /ATTENDEE;RSVP=TRUE;PARTSTAT=NEEDS-ACTION;ROLE=REQ-PARTICIPANT:mailto:ana@work\.test/);
});

test('tools appear only with an account; sending, labelling, archiving and calendar changes need approval', async () => {
  const dyn = await require('../core/dyntools').forUser(userId);
  const byName = Object.fromEntries(dyn.filter((t) => t.source.kind === 'connector').map((t) => [t.name, t]));
  assert.deepEqual(Object.keys(byName).sort(), ['cal_create', 'cal_list', 'cal_respond', 'mail_archive', 'mail_draft_reply', 'mail_label', 'mail_read', 'mail_search', 'mail_send']);
  for (const n of ['mail_send', 'mail_label', 'mail_archive', 'cal_create', 'cal_respond']) assert.equal(byName[n].needsApproval, true, n);
  for (const n of ['mail_search', 'mail_read', 'mail_draft_reply', 'cal_list']) assert.equal(byName[n].needsApproval, false, n);
  const other = await auth.createApiKey('someone-else', 'k');
  const otherId = (await db.query("SELECT id FROM users WHERE name = 'someone-else'")).rows[0].id;
  assert.equal((await require('../core/dyntools').forUser(otherId)).filter((t) => t.source.kind === 'connector').length, 0);
  assert.equal((await call('GET', '/api/connectors', undefined, other)).json.data.length, 0, 'accounts are private');
});

test('watcher: first check sets a baseline, then fires for important mail only, deduped, and posts to the Inbox without a Crew', async () => {
  const acct = (await call('GET', '/api/connectors')).json.data[0];
  await call('PATCH', `/api/connectors/${acct.id}`, { watch: { enabled: true, vip: ['ana@work.test'], keywords: ['invoice'], events_ahead_min: 0 } });
  watchers._setCrew(null);
  const first = await call('POST', `/api/connectors/${acct.id}/check`);
  assert.equal(first.status, 200, first.text);
  assert.equal(first.json.baseline, true);
  assert.equal(first.json.mail_fired, 0, 'existing mail does not fire');
  imapF.add('INBOX', F.rawMessage({ from: 'ana@work.test', to: USER, subject: 'Lunch?', body: 'Free at noon?', messageId: '<m2@work.test>' }));
  imapF.add('INBOX', F.rawMessage({ from: 'deals@shop.test', to: USER, subject: 'Your invoice deals', body: 'Sale', messageId: '<n2@shop.test>', headers: 'List-Unsubscribe: <https://shop.test/u>' }));
  imapF.add('INBOX', F.rawMessage({ from: 'bob@else.test', to: USER, subject: 'Invoice 42', body: 'Attached', messageId: '<m3@else.test>' }));
  imapF.add('INBOX', F.rawMessage({ from: 'carl@else.test', to: USER, subject: 'Hello', body: 'Just saying hi', messageId: '<m4@else.test>' }));
  const second = await call('POST', `/api/connectors/${acct.id}/check`);
  assert.equal(second.json.mail_new, 4);
  assert.equal(second.json.mail_fired, 2, 'VIP + keyword fire; newsletter and plain mail do not');
  const inbox = await db.query("SELECT m.content FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE c.source = 'connectors' ORDER BY m.id");
  const texts = inbox.rows.map((r) => r.content);
  assert.equal(texts.length, 2);
  assert.ok(texts.some((t) => /from ana@work\.test: "Lunch\?" \(from a VIP\)/i.test(t)), JSON.stringify(texts));
  assert.ok(texts.some((t) => /Invoice 42" \(mentions "invoice"\)/.test(t)));
  const third = await call('POST', `/api/connectors/${acct.id}/check`);
  assert.equal(third.json.mail_new, 0, 'nothing fires twice');
});

test('watcher hands events to the Crew when it exists, and respects the hourly limit', async () => {
  const acct = (await call('GET', '/api/connectors')).json.data[0];
  const got = [];
  watchers._setCrew({ trigger: async (uid, member, ev) => { got.push({ uid, member, ev }); } });
  await call('PATCH', `/api/connectors/${acct.id}`, { watch: { vip: [], keywords: [], notify: 'all', max_per_hour: 3, crew_member_id: 'nova', events_ahead_min: 0 } });
  for (let i = 0; i < 4; i++) imapF.add('INBOX', F.rawMessage({ from: `p${i}@x.test`, to: USER, subject: `Note ${i}`, body: 'x', messageId: `<r${i}@x.test>` }));
  const r = await call('POST', `/api/connectors/${acct.id}/check`);
  // 2 alerts already fired this hour in the previous test, so the budget of 3 leaves 1
  assert.equal(r.json.mail_fired, 1); assert.equal(r.json.skipped_rate, 3);
  assert.equal(got.length, 1);
  assert.equal(got[0].member, 'nova'); assert.equal(got[0].ev.type, 'mail.new'); assert.equal(Number(got[0].uid), Number(userId));
  assert.ok(got[0].ev.data.subject.startsWith('Note '));
  watchers._setCrew(undefined);
});

test('watcher warns about events that start soon, once', async () => {
  const acct = (await call('GET', '/api/connectors')).json.data[0];
  const got = [];
  watchers._setCrew({ trigger: async (uid, member, ev) => { got.push(ev); } });
  await db.query("DELETE FROM connector_seen WHERE seen_at > now() - interval '1 hour'");
  const start = new Date(Date.now() + 10 * 60000); const end = new Date(Date.now() + 40 * 60000);
  const ics = require('../core/connectors/caldav').buildEvent({ uid: 'soon@test', title: 'Standup', start, end });
  davF.events.set('/cal/soon.ics', { ics, etag: 's1' });
  await call('PATCH', `/api/connectors/${acct.id}`, { watch: { events_ahead_min: 30, notify: 'important', vip: ['nobody@x'] } });
  await call('POST', `/api/connectors/${acct.id}/check`);
  await call('POST', `/api/connectors/${acct.id}/check`);
  const soon = got.filter((e) => e.type === 'event.soon');
  assert.equal(soon.length, 1, 'fired once');
  assert.match(soon[0].summary, /"Standup" starts in (9|10) minutes/);
  watchers._setCrew(undefined);
});

test('a broken account backs off and shows the error', async () => {
  const acct = (await call('GET', '/api/connectors')).json.data[0];
  await call('PATCH', `/api/connectors/${acct.id}`, { password: 'changed-and-wrong' });
  const r = await call('POST', `/api/connectors/${acct.id}/check`);
  assert.equal(r.status, 502);
  assert.equal(r.json.account.status, 'error');
  assert.match(r.json.account.last_error, /AUTHENTICATIONFAILED|bad login/);
  assert.ok(new Date(r.json.account.next_check_at) - Date.now() > 9 * 60000, 'backs off beyond the 5 minute interval');
});
