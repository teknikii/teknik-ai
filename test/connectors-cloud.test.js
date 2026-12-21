'use strict';
// Google (Gmail + Calendar) and Microsoft 365 (Graph) connectors against mock OAuth + REST servers:
// PKCE sign-in, single-use state, token refresh, encryption at rest, tool shapes, and the approval
// rule for mail_send through the real agent loop (a mock model asks to send mail).
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const envFile = fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8');
process.env.DATABASE_URL = envFile.match(/DATABASE_URL=(.*)/)[1].replace(/\/teknik_ai$/, '/teknik_ai_test_conn');
process.env.NODE_ENV = 'test';
process.env.TEKNIK_SECRET_KEY = crypto.randomBytes(32).toString('base64');
process.env.TEKNIK_PUBLIC_URL = 'https://core.example.test';
process.env.TEKNIK_FILES_DIR = path.join(require('os').tmpdir(), `tk-cloud-files-${process.pid}`);

const listen = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));
const b64u = (b) => Buffer.from(b).toString('base64url');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- mock Google + Microsoft ----------
const G = { challenge: null, refreshes: 0, tokens: new Set(), sent: [], drafts: [], patched: [], modified: [], seenTokens: [] };
const M = { challenge: null, refreshes: 0, tokens: new Set(), sent: [], replies: [], drafts: [], accepted: [] };

function readBody(req) { return new Promise((r) => { let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => r(b)); }); }
function send(res, status, obj) { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); }
const b64url = (s) => Buffer.from(s, 'utf8').toString('base64url');

const gmailMsg = (full) => ({
  id: 'g1', threadId: 't1', labelIds: ['INBOX', 'UNREAD'], snippet: 'Can we move the call?', internalDate: String(Date.UTC(2026, 11, 18, 9)),
  payload: { mimeType: 'multipart/alternative', headers: [{ name: 'From', value: 'Kim <kim@client.test>' }, { name: 'To', value: 'owner@gmail.test' }, { name: 'Subject', value: 'Call on Monday' }, { name: 'Message-ID', value: '<k1@client.test>' }],
    parts: full ? [{ mimeType: 'text/plain', body: { data: b64url('Can we move the call to 3pm?\nKim') } }, { mimeType: 'application/pdf', filename: 'agenda.pdf', body: {} }] : [] },
});

async function google(req, res) {
  const url = new URL(req.url, 'http://x'); const body = await readBody(req);
  if (url.pathname === '/token') {
    const p = new URLSearchParams(body);
    if (p.get('client_id') !== 'gid' || p.get('client_secret') !== 'gsecret') return send(res, 401, { error: 'invalid_client' });
    if (p.get('grant_type') === 'authorization_code') {
      if (p.get('code') !== 'good-code') return send(res, 400, { error: 'invalid_grant' });
      if (b64u(crypto.createHash('sha256').update(p.get('code_verifier') || '').digest()) !== G.challenge) return send(res, 400, { error: 'invalid_grant', error_description: 'PKCE mismatch' });
      if (p.get('redirect_uri') !== 'https://core.example.test/api/connectors/oauth/google/callback') return send(res, 400, { error: 'redirect_uri_mismatch' });
      G.tokens.add('g-at-1');
      return send(res, 200, { access_token: 'g-at-1', refresh_token: 'g-rt-SECRET', expires_in: 30, scope: 'x' });
    }
    if (p.get('grant_type') === 'refresh_token' && p.get('refresh_token') === 'g-rt-SECRET') { G.refreshes++; const t = `g-at-${G.refreshes + 1}`; G.tokens.add(t); return send(res, 200, { access_token: t, expires_in: 3600 }); }
    return send(res, 400, { error: 'invalid_grant' });
  }
  const tok = (req.headers.authorization || '').replace(/^Bearer /, '');
  if (!G.tokens.has(tok)) return send(res, 401, { error: { message: 'bad token' } });
  G.seenTokens.push(tok);
  if (url.pathname === '/userinfo') return send(res, 200, { email: 'Owner@Gmail.test' });
  if (url.pathname === '/gmail/users/me/messages') return send(res, 200, { messages: [{ id: 'g1' }] });
  if (url.pathname === '/gmail/users/me/messages/g1') return send(res, 200, gmailMsg(url.searchParams.get('format') === 'full'));
  if (url.pathname === '/gmail/users/me/drafts') { G.drafts.push(JSON.parse(body)); return send(res, 200, { id: 'd1' }); }
  if (url.pathname === '/gmail/users/me/messages/send') { G.sent.push(JSON.parse(body)); return send(res, 200, { id: 's1' }); }
  if (url.pathname === '/gmail/users/me/labels' && req.method === 'GET') return send(res, 200, { labels: [{ id: 'L1', name: 'Clients' }] });
  if (url.pathname === '/gmail/users/me/messages/g1/modify') { G.modified.push(JSON.parse(body)); return send(res, 200, {}); }
  if (url.pathname === '/cal/calendars/primary/events' && req.method === 'GET') {
    return send(res, 200, { items: [{ id: 'e1', summary: 'Call with Kim', start: { dateTime: '2026-12-21T15:00:00Z' }, end: { dateTime: '2026-12-21T15:30:00Z' },
      attendees: [{ email: 'kim@client.test', responseStatus: 'accepted' }, { email: 'owner@gmail.test', self: true, responseStatus: 'needsAction' }] }] });
  }
  if (url.pathname === '/cal/calendars/primary/events/e1' && req.method === 'GET') return send(res, 200, { id: 'e1', attendees: [{ email: 'kim@client.test', responseStatus: 'accepted' }, { email: 'owner@gmail.test', self: true, responseStatus: 'needsAction' }] });
  if (url.pathname === '/cal/calendars/primary/events/e1' && req.method === 'PATCH') { G.patched.push({ q: url.search, body: JSON.parse(body) }); return send(res, 200, {}); }
  return send(res, 404, { error: { message: `no mock for ${req.method} ${url.pathname}` } });
}

async function microsoft(req, res) {
  const url = new URL(req.url, 'http://x'); const body = await readBody(req);
  if (url.pathname === '/common/oauth2/v2.0/token') {
    const p = new URLSearchParams(body);
    if (p.get('client_id') !== 'mid') return send(res, 401, { error: 'invalid_client' });
    if (p.get('grant_type') === 'authorization_code') {
      if (b64u(crypto.createHash('sha256').update(p.get('code_verifier') || '').digest()) !== M.challenge) return send(res, 400, { error: 'invalid_grant' });
      M.tokens.add('m-at-1'); return send(res, 200, { access_token: 'm-at-1', refresh_token: 'm-rt', expires_in: 3600 });
    }
    M.refreshes++; M.tokens.add('m-at-r'); return send(res, 200, { access_token: 'm-at-r', expires_in: 3600 });
  }
  const tok = (req.headers.authorization || '').replace(/^Bearer /, '');
  if (!M.tokens.has(tok)) return send(res, 401, { error: { message: 'bad token' } });
  const p = url.pathname.replace(/^\/graph/, '');
  if (p === '/me') return send(res, 200, { mail: null, userPrincipalName: 'Owner@Outlook.test' });
  if (p === '/me/messages' && url.searchParams.get('$search')) return send(res, 200, { value: [{ id: 'm1', conversationId: 'c1', subject: 'Contract', from: { emailAddress: { name: 'Lee', address: 'lee@corp.test' } }, toRecipients: [], receivedDateTime: '2026-12-18T10:00:00Z', bodyPreview: 'Signed copy attached', isRead: false }] });
  if (p === '/me/messages/m1' && req.method === 'GET') return send(res, 200, { id: 'm1', subject: 'Contract', from: { emailAddress: { name: 'Lee', address: 'lee@corp.test' } }, body: { contentType: 'text', content: 'Signed copy attached.' }, hasAttachments: false });
  if (p === '/me/messages/m1/createReply') { M.drafts.push(JSON.parse(body)); return send(res, 201, { id: 'dr1', subject: 'RE: Contract', toRecipients: [{ emailAddress: { address: 'lee@corp.test' } }] }); }
  if (p === '/me/messages/m1/reply') { M.replies.push(JSON.parse(body)); return send(res, 202, {}); }
  if (p === '/me/sendMail') { M.sent.push(JSON.parse(body)); return send(res, 202, {}); }
  if (p === '/me/calendarView') return send(res, 200, { value: [{ id: 'ev9', subject: 'Review', start: { dateTime: '2026-12-22T17:00:00.0000000' }, end: { dateTime: '2026-12-22T18:00:00.0000000' }, isAllDay: false, location: { displayName: 'Teams' }, responseStatus: { response: 'notResponded' }, attendees: [] }] });
  if (p === '/me/events/ev9/accept') { M.accepted.push(JSON.parse(body)); return send(res, 202, {}); }
  return send(res, 404, { error: { message: `no mock for ${req.method} ${p}` } });
}

// ---------- mock model: asks for mail_send when the user says "send" ----------
const seenModel = [];
function model(req, res) {
  if (req.url === '/v1/models') return send(res, 200, { data: [{ id: 'main' }] });
  let b = ''; req.on('data', (c) => { b += c; });
  req.on('end', () => {
    const j = JSON.parse(b); seenModel.push(j);
    const last = j.messages.at(-1);
    const ev = [];
    if (last.role === 'tool') ev.push({ choices: [{ delta: { content: `Done: ${last.content.slice(0, 60)}` } }] });
    else if (/send/i.test(typeof last.content === 'string' ? last.content : '')) {
      ev.push({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_send', type: 'function', function: { name: 'mail_send', arguments: JSON.stringify({ to: 'kim@client.test', subject: 'Re: Call', text: '3pm works.' }) } }] } }] });
    } else ev.push({ choices: [{ delta: { content: 'Hello' } }] });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(ev.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('') + 'data: [DONE]\n\n');
  });
}

let db, auth, core, base, key, userId;
async function call(method, p, body, k = key) {
  const r = await fetch(base + p, { method, headers: { authorization: `Bearer ${k}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual' });
  const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* html */ }
  return { status: r.status, json, text, headers: r.headers };
}

test.before(async () => {
  const gp = await listen(http.createServer(google)); const mp = await listen(http.createServer(microsoft)); const modelPort = await listen(http.createServer(model));
  Object.assign(process.env, {
    GOOGLE_CLIENT_ID: 'gid', GOOGLE_CLIENT_SECRET: 'gsecret', MS_CLIENT_ID: 'mid', MS_CLIENT_SECRET: 'msecret',
    TEKNIK_GOOGLE_AUTH_URL: `http://127.0.0.1:${gp}/auth`, TEKNIK_GOOGLE_TOKEN_URL: `http://127.0.0.1:${gp}/token`, TEKNIK_GOOGLE_USERINFO_URL: `http://127.0.0.1:${gp}/userinfo`,
    TEKNIK_GOOGLE_GMAIL_URL: `http://127.0.0.1:${gp}/gmail`, TEKNIK_GOOGLE_CAL_URL: `http://127.0.0.1:${gp}/cal`,
    TEKNIK_MS_LOGIN_URL: `http://127.0.0.1:${mp}`, TEKNIK_MS_GRAPH_URL: `http://127.0.0.1:${mp}/graph`,
    TEKNIK_DIRECT_BACKENDS: JSON.stringify([{ name: 'mock', url: `http://127.0.0.1:${modelPort}` }]),
  });
  db = require('../core/db'); auth = require('../core/auth');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await db.migrate();
  key = await auth.createApiKey('owner', 'test');
  // Permission modes: new chats default to Auto; these checks are about approvals as Ask mode (today's behaviour) makes them.
  await require('../core/settings').patch((await db.query("SELECT id FROM users WHERE name = 'owner'")).rows[0].id, { permissions: { default_mode: 'ask' } });
  userId = (await db.query("SELECT id FROM users WHERE name = 'owner'")).rows[0].id;
  core = require('../core/server').createServer(); await new Promise((r) => core.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${core.address().port}`;
  await sleep(300); // direct backend model list
});
test.after(async () => { core.closeAllConnections?.(); core.close(); await db.pool.end(); setTimeout(() => process.exit(0), 50).unref(); });

async function oauthConnect(provider, store, code = 'good-code') {
  const s = await call('POST', `/api/connectors/oauth/${provider}/start`);
  assert.equal(s.status, 200, s.text);
  const u = new URL(s.json.url);
  store.challenge = u.searchParams.get('code_challenge');
  assert.equal(u.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(u.searchParams.get('redirect_uri'), `https://core.example.test/api/connectors/oauth/${provider}/callback`);
  const state = u.searchParams.get('state');
  // the browser comes back without our API key: the state alone links it to the user
  const cb = await fetch(`${base}/api/connectors/oauth/${provider}/callback?code=${code}&state=${state}`);
  return { cb, state, scope: u.searchParams.get('scope'), text: await cb.text() };
}

test('without client ids, Google and Microsoft show setup steps instead of a broken button', async () => {
  const save = process.env.GOOGLE_CLIENT_SECRET; delete process.env.GOOGLE_CLIENT_SECRET;
  const r = await call('GET', '/api/connectors');
  assert.equal(r.json.providers.google.configured, false);
  assert.ok(r.json.providers.google.setup.some((s) => s.includes('https://core.example.test/api/connectors/oauth/google/callback')));
  const st = await call('POST', '/api/connectors/oauth/google/start');
  assert.equal(st.status, 400); assert.match(st.json.error.message, /not set up/);
  process.env.GOOGLE_CLIENT_SECRET = save;
  assert.equal((await call('GET', '/api/connectors')).json.providers.google.configured, true);
});

test('Google sign-in: PKCE + single-use state, tokens encrypted at rest', async () => {
  const { cb, state, scope, text } = await oauthConnect('google', G);
  assert.equal(cb.status, 200, text); assert.match(text, /Connected/);
  assert.match(scope, /gmail\.modify/); assert.match(scope, /calendar\.events/); assert.ok(!/gmail\.send/.test(scope));
  const list = (await call('GET', '/api/connectors')).json.data;
  assert.equal(list.length, 1); assert.equal(list[0].email, 'owner@gmail.test'); assert.deepEqual(list[0].capabilities, ['mail', 'calendar']);
  assert.ok(!JSON.stringify(list).includes('g-rt-SECRET'));
  const rows = await db.query('SELECT * FROM connector_accounts');
  assert.ok(!JSON.stringify(rows.rows).includes('g-rt-SECRET') && !JSON.stringify(rows.rows).includes('g-at-1'), 'no plaintext tokens in the database');
  const again = await fetch(`${base}/api/connectors/oauth/google/callback?code=good-code&state=${state}`);
  assert.equal(again.status, 400, 'a state works once');
  const forged = await fetch(`${base}/api/connectors/oauth/google/callback?code=good-code&state=made-up`);
  assert.equal(forged.status, 400);
});

const run = (name, args) => require('../core/connectors/tools').run(name, args, { userId });

test('Gmail + Calendar tools; the short-lived token is refreshed and saved', async () => {
  const s = await run('mail_search', { query: 'call' });
  assert.equal(s.ok, true, s.result);
  assert.match(s.result, /\[unread\] Call on Monday\n {3}from Kim <kim@client\.test>/);
  assert.ok(G.refreshes >= 1, 'expired access token refreshed'); assert.ok(G.seenTokens.includes('g-at-2'));
  const refreshesAfter = G.refreshes;
  const r = await run('mail_read', { id: 'g1' });
  assert.match(r.result, /Can we move the call to 3pm\?/); assert.match(r.result, /Attachments: agenda\.pdf/);
  assert.equal(G.refreshes, refreshesAfter, 'the refreshed token was stored and reused');
  const d = await run('mail_draft_reply', { id: 'g1', text: 'Sure, 3pm.' });
  assert.equal(d.ok, true, d.result);
  const raw = Buffer.from(G.drafts[0].message.raw, 'base64url').toString();
  assert.equal(G.drafts[0].message.threadId, 't1');
  assert.match(raw, /In-Reply-To: <k1@client\.test>/); assert.match(raw, /Subject: Re: Call on Monday/); assert.match(raw, /To: kim@client\.test/);
  assert.equal(G.sent.length, 0, 'a draft is not a send');
  const l = await run('mail_label', { id: 'g1', label: 'clients' });
  assert.equal(l.ok, true); assert.deepEqual(G.modified.at(-1), { addLabelIds: ['L1'] });
  await run('mail_archive', { id: 'g1' }); assert.deepEqual(G.modified.at(-1), { removeLabelIds: ['INBOX'] });
  const c = await run('cal_list', {});
  assert.match(c.result, /2026-12-21T15:00:00Z to 2026-12-21T15:30:00Z: Call with Kim \[you: needsAction\]/);
  await run('cal_respond', { id: 'e1', response: 'accept' });
  assert.equal(G.patched[0].q, '?sendUpdates=all');
  assert.equal(G.patched[0].body.attendees.find((a) => a.self).responseStatus, 'accepted');
  assert.equal(G.patched[0].body.attendees.find((a) => !a.self).responseStatus, 'accepted', 'other attendees untouched');
});

test('Microsoft 365: sign-in, search, draft, reply-send, calendar view and accept', async () => {
  const { cb, text } = await oauthConnect('microsoft', M);
  assert.equal(cb.status, 200, text);
  const list = (await call('GET', '/api/connectors')).json.data;
  const ms = list.find((a) => a.provider === 'microsoft');
  assert.equal(ms.email, 'owner@outlook.test');
  const s = await run('mail_search', { query: 'contract', account: 'owner@outlook.test' });
  assert.match(s.result, /\[unread\] Contract\n {3}from Lee <lee@corp\.test>/);
  const d = await run('mail_draft_reply', { id: 'm1', text: 'Thanks!', account: 'owner@outlook.test' });
  assert.equal(d.ok, true, d.result); assert.deepEqual(M.drafts[0], { comment: 'Thanks!' });
  await run('mail_send', { reply_to_id: 'm1', text: 'Got it.', account: 'owner@outlook.test' });
  assert.deepEqual(M.replies[0], { comment: 'Got it.' });
  const c = await run('cal_list', { account: 'owner@outlook.test' });
  assert.match(c.result, /2026-12-22T17:00:00Z to 2026-12-22T18:00:00Z: Review @ Teams \[you: needsAction\]/);
  await run('cal_respond', { id: 'ev9', response: 'accept', account: 'owner@outlook.test' });
  assert.deepEqual(M.accepted[0], { sendResponse: true });
  const wrong = await run('mail_search', { account: 'nobody@x.test' });
  assert.equal(wrong.ok, false); assert.match(wrong.result, /Connected: owner@gmail\.test, owner@outlook\.test/);
});

async function streamSend(convId, content, onEvent) {
  const r = await fetch(`${base}/api/conversations/${convId}/messages`, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify({ content }) });
  const reader = r.body.getReader(); const dec = new TextDecoder(); let buf = ''; const out = [];
  for (;;) {
    const { value, done } = await reader.read(); if (done) break;
    buf += dec.decode(value, { stream: true });
    let i; while ((i = buf.indexOf('\n\n')) >= 0) {
      const blk = buf.slice(0, i); buf = buf.slice(i + 2);
      const e = { ev: blk.match(/^event: (\w+)/)[1], data: JSON.parse(blk.split('\ndata: ')[1]) };
      out.push(e); if (onEvent) await onEvent(e);
    }
  }
  return out;
}

test('mail_send through the agent loop waits for approval; deny sends nothing, allow sends', async () => {
  const c1 = (await call('POST', '/api/conversations', {})).json;
  const before = G.sent.length;
  const ev = await streamSend(c1.id, 'send Kim a yes', async (e) => {
    if (e.ev === 'approval_required') { assert.equal(e.data.name, 'mail_send'); await call('POST', `/api/conversations/${c1.id}/approvals`, { call_id: e.data.call_id, approve: false }); }
  });
  assert.ok(ev.some((e) => e.ev === 'approval_required'));
  assert.equal(G.sent.length, before, 'denied: nothing sent');
  assert.ok(seenModel.at(-2).tools.some((t) => t.function.name === 'mail_send'), 'the model was offered the tool');
  const c2 = (await call('POST', '/api/conversations', {})).json;
  await streamSend(c2.id, 'send Kim a yes', async (e) => {
    if (e.ev === 'approval_required') await call('POST', `/api/conversations/${c2.id}/approvals`, { call_id: e.data.call_id, approve: true });
  });
  assert.equal(G.sent.length, before + 1, 'approved: sent once');
  assert.match(Buffer.from(G.sent.at(-1).raw, 'base64url').toString(), /To: kim@client\.test/);
  // non-streaming turns (schedules, the Crew without a person) can never send
  const c3 = (await call('POST', '/api/conversations', {})).json;
  const r = await call('POST', `/api/conversations/${c3.id}/messages`, { content: 'send it', stream: false });
  assert.equal(r.status, 200, r.text);
  assert.match(r.json.tool_events[0].result, /needs the owner to approve/);
  assert.equal(G.sent.length, before + 1);
});

test('disconnecting deletes the account and its tokens', async () => {
  const list = (await call('GET', '/api/connectors')).json.data;
  for (const a of list) assert.equal((await call('DELETE', `/api/connectors/${a.id}`)).status, 200);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM connector_accounts')).rows[0].n, 0);
  assert.equal((await require('../core/dyntools').forUser(userId)).filter((t) => t.source.kind === 'connector').length, 0);
});
