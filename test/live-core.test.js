'use strict';
// Live sessions in Core (docs/contracts.md section 35, WP-R5a): a terminal shares a session (POST /api/live), reads
// commands from /host, posts events; the app lists, streams (with Last-Event-ID resume), sends input, answers
// permission requests through the approvals inbox (kind live) and stops sharing. Database: in-memory PGlite.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
process.env.TEKNIK_DB = 'pglite'; process.env.TEKNIK_PGLITE_DIR = 'memory://'; process.env.NODE_ENV = 'test';
process.env.TEKNIK_FILES_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-files-live-'));
process.env.TEKNIK_SECRET_KEY = crypto.randomBytes(32).toString('base64');
process.env.TEKNIK_ENV_FILE = path.join(os.tmpdir(), `teknik-live-no-env-${process.pid}`); // never read this machine's .env

const db = require('../core/db');
const auth = require('../core/auth');
const live = require('../core/live');
const { createServer } = require('../core/server');

let core; let base; let hostKey; let otherHostKey; let viewKey; let noConvKey; let strangerKey;

async function call(method, p, body, k = hostKey, headers = {}) {
  const r = await fetch(base + p, { method, headers: { authorization: `Bearer ${k}`, 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* sse */ }
  return { status: r.status, json, text };
}

// An SSE reader: next(pred) waits for a matching event; close() aborts.
function sse(p, k, headers = {}) {
  const ac = new AbortController();
  const queue = []; const waiters = [];
  let ended = false; let status = null;
  const ready = fetch(base + p, { signal: ac.signal, headers: { authorization: `Bearer ${k}`, ...headers } }).then(async (r) => {
    status = r.status;
    if (r.status !== 200) { ended = true; flush(); return; }
    const reader = r.body.getReader(); const dec = new TextDecoder(); let buf = '';
    try {
      for (;;) {
        const { value, done } = await reader.read(); if (done) break;
        buf += dec.decode(value, { stream: true });
        let i; while ((i = buf.indexOf('\n\n')) >= 0) {
          const blk = buf.slice(0, i); buf = buf.slice(i + 2);
          const ev = { id: null, event: 'message', data: null };
          for (const line of blk.split('\n')) {
            if (line.startsWith('id: ')) ev.id = Number(line.slice(4));
            else if (line.startsWith('event: ')) ev.event = line.slice(7);
            else if (line.startsWith('data: ')) ev.data = JSON.parse(line.slice(6));
          }
          if (ev.data) { queue.push(ev); flush(); }
        }
      }
    } catch { /* aborted */ }
    ended = true; flush();
  }).catch(() => { ended = true; flush(); });
  function flush() {
    for (const w of waiters.slice()) {
      const i = queue.findIndex(w.pred);
      if (i >= 0) { waiters.splice(waiters.indexOf(w), 1); w.resolve(queue.splice(i, 1)[0]); } else if (ended) { waiters.splice(waiters.indexOf(w), 1); w.resolve(null); }
    }
  }
  return {
    ready, get status() { return status; }, get ended() { return ended; }, all: queue,
    next(pred = () => true, ms = 4000) {
      return new Promise((resolve, reject) => {
        const w = { pred, resolve: (v) => { clearTimeout(t); resolve(v); } };
        const t = setTimeout(() => { waiters.splice(waiters.indexOf(w), 1); reject(new Error(`no matching event on ${p} in ${ms} ms; have ${JSON.stringify(queue)}`)); }, ms);
        waiters.push(w); flush();
      });
    },
    async waitEnd(ms = 4000) { const t0 = Date.now(); while (!ended && Date.now() - t0 < ms) await new Promise((r) => setTimeout(r, 20)); return ended; },
    close() { ac.abort(); },
  };
}

const share = (body = {}, k = hostKey) => call('POST', '/api/live', { kind: 'code', mode: 'full', title: 'Fix the tests', folder: '/home/me/app', host: 'laptop', agent: { name: 'opencode', version: '2.6.4' }, ...body }, k);
const post = (id, events, k = hostKey) => call('POST', `/api/live/${id}/events`, { events }, k);

test.before(async () => {
  await db.migrate();
  hostKey = await auth.createApiKey('owner', 'laptop terminal', ['conversations']);
  otherHostKey = await auth.createApiKey('owner', 'second terminal', ['conversations']);
  viewKey = await auth.createApiKey('owner', 'phone', ['conversations']);
  noConvKey = await auth.createApiKey('owner', 'chat only', ['chat']);
  strangerKey = await auth.createApiKey('someone-else', 'other');
  core = createServer();
  await new Promise((r) => core.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${core.address().port}`;
});
test.after(async () => { live._reset(); core.closeAllConnections?.(); core.close(); await auth.stopRevokeListener().catch(() => {}); await db.pool.end(); });
test.afterEach(() => live._reset());

test('share, host stream, events fan out to viewers, list and get', async () => {
  const c = await share();
  assert.equal(c.status, 201, c.text);
  assert.match(c.json.id, /^[A-Za-z0-9_-]{22}$/);
  assert.deepEqual({ mode: c.json.mode, idle: c.json.expires_idle_s }, { mode: 'full', idle: 120 });
  const id = c.json.id;
  const host = sse(`/api/live/${id}/host`, hostKey);
  await new Promise((r) => setTimeout(r, 50));
  const viewer = sse(`/api/live/${id}/stream`, viewKey);
  await new Promise((r) => setTimeout(r, 50));
  const p = await post(id, [
    { type: 'hello', agent: 'opencode', version: '2.6.4', folder: '/home/me/app', host: 'laptop', model: 'teknik/coder' },
    { type: 'user_message', text: 'run the tests', from: 'terminal' },
    { type: 'status', state: 'busy' },
    { type: 'text', part_id: 'p1', delta: 'Running ' }, { type: 'text', part_id: 'p1', delta: 'now.' }, { type: 'text_end', part_id: 'p1' },
    { type: 'tool', call_id: 'c1', name: 'bash', input_preview: { command: 'npm test' }, status: 'running' },
    { type: 'tool', call_id: 'c1', name: 'bash', input_preview: '', status: 'ok', output_preview: 'x'.repeat(9000) },
  ]);
  assert.equal(p.status, 200, p.text);
  assert.deepEqual(p.json, { ok: true, last_seq: 8 });
  const seen = [];
  for (let i = 0; i < 8; i++) seen.push(await viewer.next());
  assert.deepEqual(seen.map((e) => e.event), ['hello', 'user_message', 'status', 'text', 'text', 'text_end', 'tool', 'tool']);
  assert.deepEqual(seen.map((e) => e.id), [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.equal(seen[6].data.input_preview, '{"command":"npm test"}', 'objects become JSON previews');
  assert.equal(seen[7].data.output_preview.length, 4000, 'output previews are cut to 4000 characters');
  assert.ok(seen[0].data.at && seen[0].data.seq === 1);

  const l = await call('GET', '/api/live', undefined, viewKey);
  assert.equal(l.status, 200);
  assert.equal(l.json.data.length, 1);
  const s = l.json.data[0];
  assert.equal(s.id, id); assert.equal(s.state, 'busy'); assert.equal(s.waiting, 0);
  assert.equal(s.folder, '/home/me/app'); assert.equal(s.host, 'laptop'); assert.equal(s.kind, 'code');
  assert.deepEqual(s.agent, { name: 'opencode', version: '2.6.4' });
  const g = await call('GET', `/api/live/${id}`, undefined, viewKey);
  assert.equal(g.json.events.length, 8);
  // Other users see nothing; host routes need the same key; a key without conversations is refused.
  assert.equal((await call('GET', '/api/live', undefined, strangerKey)).json.data.length, 0);
  assert.equal((await call('GET', `/api/live/${id}`, undefined, strangerKey)).status, 404);
  assert.equal((await call('GET', `/api/live/${id}/stream`, undefined, strangerKey)).status, 404);
  assert.equal((await post(id, [{ type: 'status', state: 'idle' }], otherHostKey)).status, 404, 'another key of the same user is not the host');
  assert.equal((await post(id, [{ type: 'status', state: 'idle' }], strangerKey)).status, 404);
  assert.equal((await call('GET', '/api/live', undefined, noConvKey)).status, 403);
  host.close(); viewer.close();
});

test('Last-Event-ID resumes from the buffer; no header replays it all', async () => {
  const id = (await share()).json.id;
  const host = sse(`/api/live/${id}/host`, hostKey);
  await post(id, [1, 2, 3, 4, 5].map((n) => ({ type: 'text', part_id: 'p', delta: `d${n}` })));
  const v = sse(`/api/live/${id}/stream`, viewKey, { 'last-event-id': '3' });
  const a = await v.next(); const b = await v.next();
  assert.deepEqual([a.id, b.id], [4, 5]);
  v.close();
  const all = sse(`/api/live/${id}/stream`, viewKey);
  assert.equal((await all.next()).id, 1);
  all.close();
  const q = sse(`/api/live/${id}/stream?after=4`, viewKey);
  assert.equal((await q.next()).id, 5, '?after= works like Last-Event-ID');
  q.close(); host.close();
});

test('input: a message and an interrupt reach the host as commands; view-only answers 409', async () => {
  const id = (await share()).json.id;
  const host = sse(`/api/live/${id}/host`, hostKey);
  await new Promise((r) => setTimeout(r, 50));
  const m = await call('POST', `/api/live/${id}/input`, { type: 'message', text: 'also fix lint' }, viewKey);
  assert.equal(m.status, 202, m.text);
  const cmd = await host.next((e) => e.event === 'command');
  assert.equal(cmd.data.type, 'message'); assert.equal(cmd.data.text, 'also fix lint'); assert.equal(cmd.data.seq, 1); assert.ok(cmd.data.id);
  assert.equal((await call('POST', `/api/live/${id}/input`, { type: 'interrupt' }, viewKey)).status, 202);
  assert.deepEqual((await host.next((e) => e.event === 'command')).data, { seq: 2, type: 'interrupt' });
  for (const bad of [{ type: 'message', text: '' }, { type: 'message', text: 'x'.repeat(33 * 1024) }, { type: 'shell' }]) {
    const r = await call('POST', `/api/live/${id}/input`, bad, viewKey);
    assert.equal(r.status, 400, JSON.stringify(bad).slice(0, 40)); assert.equal(r.json.error.type, 'invalid_request');
  }
  const a = await db.query(`SELECT details FROM audit_log WHERE action = 'live.input' ORDER BY id`);
  assert.deepEqual(a.rows.map((x) => x.details), [{ id, type: 'message', length: 13 }, { id, type: 'interrupt', length: 0 }]);
  assert.ok(!JSON.stringify(a.rows).includes('also fix lint'), 'the text itself is never audited');
  host.close();

  // A command sent while the host stream is down waits for the next stream.
  const id2 = (await share({ mode: 'full' })).json.id;
  assert.equal((await call('POST', `/api/live/${id2}/input`, { type: 'message', text: 'queued' }, viewKey)).status, 202);
  const h2 = sse(`/api/live/${id2}/host`, hostKey);
  assert.equal((await h2.next((e) => e.event === 'command')).data.text, 'queued');
  h2.close();

  const v = await share({ mode: 'view' });
  assert.equal(v.json.mode, 'view');
  const r = await call('POST', `/api/live/${v.json.id}/input`, { type: 'message', text: 'hi' }, viewKey);
  assert.equal(r.status, 409); assert.equal(r.json.error.type, 'view_only');
});

test('permission requests are approvals of kind live; decide sends permission_reply; resolved removes the item', async () => {
  const id = (await share({ computer: 'laptop' })).json.id;
  const host = sse(`/api/live/${id}/host`, hostKey);
  await post(id, [{ type: 'permission', request_id: 'per_1', action: 'edit', resources: ['src/a.js'], metadata_preview: { diff: '+1' } }]);
  let l = await call('GET', '/api/approvals', undefined, viewKey);
  assert.equal(l.status, 200, l.text);
  assert.equal(l.json.count, 1);
  const item = l.json.data[0];
  assert.equal(item.id, `live:${id}:per_1`);
  assert.equal(item.kind, 'live'); assert.equal(item.tool, 'edit');
  assert.deepEqual(item.arguments, { resources: ['src/a.js'], metadata: { diff: '+1' } });
  assert.equal(item.title, 'Fix the tests'); assert.equal(item.live_id, id); assert.equal(item.request_id, 'per_1');
  assert.equal(item.host, 'laptop'); assert.equal(item.computer, 'laptop'); assert.equal(item.live, true);
  assert.equal(item.expires_at, null); assert.deepEqual(item.decisions, ['refuse', 'once', 'always']);
  assert.equal((await call('GET', '/api/approvals?kind=live', undefined, viewKey)).json.count, 1);
  assert.equal((await call('GET', '/api/approvals?kind=conversation', undefined, viewKey)).json.count, 0);
  assert.equal((await call('GET', '/api/approvals?kind=crew_task', undefined, viewKey)).json.count, 0);
  assert.equal((await call('GET', '/api/approvals', undefined, strangerKey)).json.count, 0);
  assert.equal((await call('GET', `/api/live/${id}`, undefined, viewKey)).json.waiting, 1);

  assert.equal((await call('POST', `/api/approvals/${encodeURIComponent(item.id)}/decide`, { decision: 'once' }, strangerKey)).status, 404);
  const d = await call('POST', `/api/approvals/${encodeURIComponent(item.id)}/decide`, { decision: 'refuse' }, viewKey);
  assert.equal(d.status, 200, d.text);
  assert.deepEqual(d.json, { id: item.id, decision: 'refuse', status: 'sent' });
  assert.deepEqual((await host.next((e) => e.event === 'command')).data, { seq: 1, type: 'permission_reply', request_id: 'per_1', reply: 'reject' });
  assert.equal((await call('GET', '/api/approvals', undefined, viewKey)).json.count, 0, 'answered: gone from the list');
  assert.equal((await call('POST', `/api/approvals/${encodeURIComponent(item.id)}/decide`, { decision: 'once' }, viewKey)).status, 404, 'a second answer: not found');

  // The terminal answers first: the item disappears and the app's later decide is 404.
  await post(id, [{ type: 'permission', request_id: 'per_2', action: 'bash', resources: ['rm -rf build'] }]);
  assert.equal((await call('GET', '/api/approvals', undefined, viewKey)).json.count, 1);
  await post(id, [{ type: 'permission_resolved', request_id: 'per_2', reply: 'once', by: 'terminal' }]);
  assert.equal((await call('GET', '/api/approvals', undefined, viewKey)).json.count, 0);
  assert.equal((await call('POST', `/api/approvals/${encodeURIComponent(`live:${id}:per_2`)}/decide`, { decision: 'always' }, viewKey)).status, 404);

  await post(id, [{ type: 'permission', request_id: 'per_3', action: 'edit', resources: [] }]);
  const al = await call('POST', `/api/approvals/${encodeURIComponent(`live:${id}:per_3`)}/decide`, { decision: 'always' }, viewKey);
  assert.equal(al.status, 200);
  assert.equal((await host.next((e) => e.event === 'command' && e.data.request_id === 'per_3')).data.reply, 'always');
  const a = await db.query(`SELECT action, details FROM audit_log WHERE action IN ('approval.decided', 'live.decide') ORDER BY id`);
  assert.deepEqual(a.rows.map((r) => r.action), ['approval.decided', 'live.decide', 'approval.decided', 'live.decide']);
  assert.deepEqual(a.rows[0].details, { decision: 'refuse', id: item.id, via: 'inbox' });
  assert.deepEqual(a.rows[1].details, { id, request_id: 'per_1', reply: 'reject' });
  host.close();

  // A view-only session never creates approval items.
  const v = (await share({ mode: 'view' })).json.id;
  await post(v, [{ type: 'permission', request_id: 'per_9', action: 'edit', resources: [] }]);
  assert.equal((await call('GET', '/api/approvals?kind=live', undefined, viewKey)).json.count, 0);
  assert.equal((await call('GET', '/api/approvals?kind=bogus', undefined, viewKey)).status, 400);
});

test('stop: DELETE ends it for viewers, sends stop to the host, keeps GET for a while; host routes then 404', async () => {
  const id = (await share()).json.id;
  const host = sse(`/api/live/${id}/host`, hostKey);
  const viewer = sse(`/api/live/${id}/stream`, viewKey);
  await new Promise((r) => setTimeout(r, 80));
  const d = await call('DELETE', `/api/live/${id}`, undefined, viewKey);
  assert.equal(d.status, 200); assert.deepEqual(d.json, { ended: true });
  assert.deepEqual((await host.next((e) => e.event === 'command')).data, { seq: 1, type: 'stop', reason: 'stopped' });
  const e = await viewer.next((x) => x.event === 'ended');
  assert.equal(e.data.reason, 'stopped');
  assert.ok(await viewer.waitEnd(), 'the viewer stream closes after ended');
  assert.ok(await host.waitEnd(), 'the host stream closes');
  const g = await call('GET', `/api/live/${id}`, undefined, viewKey);
  assert.equal(g.status, 200); assert.equal(g.json.state, 'ended');
  assert.equal((await post(id, [{ type: 'status', state: 'idle' }])).status, 404);
  assert.equal((await call('POST', `/api/live/${id}/input`, { type: 'interrupt' }, viewKey)).status, 404);
  assert.equal((await call('DELETE', `/api/live/${id}`, undefined, viewKey)).status, 404);
  // A late viewer gets the buffer and ended, then the stream closes.
  const late = sse(`/api/live/${id}/stream`, viewKey);
  assert.equal((await late.next((x) => x.event === 'ended')).data.reason, 'stopped');
  const a = await db.query(`SELECT details FROM audit_log WHERE action = 'live.stop' ORDER BY id DESC LIMIT 1`);
  assert.deepEqual(a.rows[0].details, { id, by: 'viewer' });

  // The host ends it with an end event.
  const id2 = (await share()).json.id;
  const v2 = sse(`/api/live/${id2}/stream`, viewKey);
  await new Promise((r) => setTimeout(r, 50));
  await post(id2, [{ type: 'end', reason: 'exit' }]);
  assert.equal((await v2.next((x) => x.event === 'ended')).data.reason, 'exit');
  // Host DELETE is recorded as the host.
  const id3 = (await share()).json.id;
  assert.equal((await call('DELETE', `/api/live/${id3}`)).status, 200);
  assert.deepEqual((await db.query(`SELECT details FROM audit_log WHERE action = 'live.stop' ORDER BY id DESC LIMIT 1`)).rows[0].details, { id: id3, by: 'host' });
  const st = await db.query(`SELECT details FROM audit_log WHERE action = 'live.start' ORDER BY id DESC LIMIT 1`);
  assert.deepEqual(st.rows[0].details, { id: id3, kind: 'code', mode: 'full' });
});

test('revoking the host key closes /host and ends the session', async () => {
  const k = await call('POST', '/api/keys', { name: 'temp terminal', scopes: ['conversations'] }, await auth.createApiKey('owner', 'admin'));
  assert.equal(k.status, 201, k.text);
  const id = (await share({}, k.json.key)).json.id;
  const host = sse(`/api/live/${id}/host`, k.json.key);
  const viewer = sse(`/api/live/${id}/stream`, viewKey);
  await new Promise((r) => setTimeout(r, 80));
  const r = await call('DELETE', `/api/keys/${k.json.id}`, undefined, viewKey);
  assert.equal(r.status, 403, 'a conversations key cannot revoke keys');
  assert.equal((await call('DELETE', `/api/keys/${k.json.id}`, undefined, await auth.createApiKey('owner', 'admin 2'))).status, 200);
  assert.equal((await viewer.next((x) => x.event === 'ended')).data.reason, 'revoked');
  assert.ok(await host.waitEnd(), 'host stream closed');
  assert.equal((await call('GET', `/api/live/${id}`, undefined, viewKey)).json.state, 'ended');
});

test('idle timeout: no /host within the first-host window, or the host stream gone too long, ends it', async () => {
  const saved = { ...live.LIMITS };
  try {
    live.LIMITS.firstHostMs = 50; live.LIMITS.idleMs = 120;
    const id = (await share()).json.id;
    await new Promise((r) => setTimeout(r, 80));
    live.sweep();
    assert.equal((await call('GET', `/api/live/${id}`, undefined, viewKey)).json.state, 'ended');
    assert.equal((await call('GET', `/api/live/${id}`, undefined, viewKey)).json.events.at(-1).reason, 'host_gone');

    const id2 = (await share()).json.id;
    const h = sse(`/api/live/${id2}/host`, hostKey);
    await new Promise((r) => setTimeout(r, 80));
    live.sweep();
    assert.equal((await call('GET', `/api/live/${id2}`, undefined, viewKey)).json.state, 'idle', 'host stream open and recent: alive');
    h.close();
    await new Promise((r) => setTimeout(r, 200));
    live.sweep();
    assert.equal((await call('GET', `/api/live/${id2}`, undefined, viewKey)).json.state, 'ended', 'no host stream for longer than idle: ended');
    live.LIMITS.keepEndedMs = 0;
    await new Promise((r) => setTimeout(r, 5));
    live.sweep();
    assert.equal((await call('GET', `/api/live/${id2}`, undefined, viewKey)).status, 404, 'dropped after the keep window');
  } finally { Object.assign(live.LIMITS, saved); }
});

test('limits and validation: 5 per user, ring buffer, body checks, unknown types refuse the whole call', async () => {
  const ids = [];
  for (let i = 0; i < 5; i++) { const r = await share(); assert.equal(r.status, 201); ids.push(r.json.id); }
  const six = await share();
  assert.equal(six.status, 429); assert.equal(six.json.error.type, 'too_many_sessions');
  assert.equal((await share({}, strangerKey)).status, 201, 'the limit is per user');
  await call('DELETE', `/api/live/${ids[0]}`);
  assert.equal((await share()).status, 201, 'an ended session frees a slot');

  const id = ids[1];
  const unknown = await post(id, [{ type: 'status', state: 'busy' }, { type: 'shell', cmd: 'x' }]);
  assert.equal(unknown.status, 400);
  assert.equal((await call('GET', `/api/live/${id}`, undefined, viewKey)).json.state, 'idle', 'nothing from a refused call is applied');
  assert.equal((await post(id, [])).status, 400);
  assert.equal((await post(id, new Array(201).fill({ type: 'status', state: 'idle' }))).status, 400);
  assert.equal((await post(id, [{ type: 'text', part_id: 'p', delta: 'y'.repeat(300 * 1024) }])).status, 413);
  const long = await post(id, [{ type: 'text', part_id: 'p', delta: 'z'.repeat(20000) }]);
  assert.equal(long.status, 200);
  assert.equal((await call('GET', `/api/live/${id}`, undefined, viewKey)).json.events[0].delta.length, 16 * 1024, 'text is cut to 16 KB');
  for (let i = 0; i < 11; i++) await post(id, new Array(200).fill({ type: 'status', state: 'idle' }));
  const s = live._sessions.get(id);
  assert.equal(s.events.length, 2000, 'ring buffer keeps 2000 events');
  assert.equal(s.events[0].ev.seq, s.seq - 1999);
  const g = await call('GET', `/api/live/${id}`, undefined, viewKey);
  assert.equal(g.json.events.length, 500, 'GET returns the last 500');

  for (const bad of [{ kind: 'shell' }, { mode: 'edit' }, { kind: 'chat' }, { folder: 'a\u0000b' }, { title: 'x'.repeat(201) }, { computer: 'a b' }, { conversation_id: 'nope' }]) {
    const r = await share(bad, otherHostKey);
    assert.equal(r.status, 400, JSON.stringify(bad).slice(0, 50)); assert.equal(r.json.error.type, 'invalid_request');
  }
  const conv = await call('POST', '/api/conversations', { title: 'A terminal chat' }, await auth.createApiKey('owner', 'full'));
  assert.equal(conv.status, 201, conv.text);
  live._reset();
  const chat = await share({ kind: 'chat', conversation_id: conv.json.id });
  assert.equal(chat.status, 201, chat.text);
  const notMine = await share({ kind: 'chat', conversation_id: conv.json.id }, strangerKey);
  assert.equal(notMine.status, 400, 'another user\'s conversation is refused');
  // A browser session (no API key) cannot host.
  assert.equal(live.LiveError.name, 'LiveError');
  assert.throws(() => live.create({ userId: 1, via: 'session' }, {}), (e) => e.status === 403);
});
