'use strict';
// A fake `opencode serve` for the Code view's agent panel (test/code-agent-panel.test.js). It replays an event stream
// recorded from a real OpenCode 2.6.4 run (opencode-agent-2.6.4.json, written by test/code-agent-opencode.test.js with
// RECORD_AGENT_FIXTURE): the first message writes hello.js and asks before `node hello.js`; the answer runs it; the
// second message edits hello.js. Routes and auth are OpenCode's (basic auth, user `opencode`).
//
// Test-only routes: POST /__test/start {folder, config, password, env} (what the mock adapter's agent.start was
// given), POST /__test/stop. `seen` records every call.
const http = require('http');
const FIX = require('./opencode-agent-2.6.4.json');

function start({ delayMs = 15 } = {}) {
  const seen = { starts: [], calls: [], replies: [], prompts: [], agents: [], interrupts: 0, auth: [] };
  let folder = '/demo'; let password = null;
  const clients = new Set();
  const sub = (o) => JSON.parse(JSON.stringify(o).split('__DIR__').join(folder).split('__HOME__').join('/home/test'));

  // The recorded turns.
  const ev = FIX.events;
  const idx = (type, from = 0) => ev.findIndex((e, i) => i >= from && e.type === type);
  const in1 = idx('session.inbox.enqueued'); const ask = idx('permission.asked', in1); const ok1 = idx('session.execution.succeeded', ask);
  const in2 = idx('session.inbox.enqueued', ok1); const ok2 = idx('session.execution.succeeded', in2);
  const turns = { t1a: ev.slice(in1, ask + 1), t1b: ev.slice(ask + 1, ok1 + 1), t2: ev.slice(in2, ok2 + 1) };
  let title = null; let created = false;

  let queue = Promise.resolve();
  const play = (list) => { queue = queue.then(async () => { for (const e of list) { broadcast(sub(e)); if (e.type === 'session.renamed') title = e.data.title; await new Promise((r) => setTimeout(r, delayMs)); } }); return queue; };
  function broadcast(e) { for (const res of clients) res.write(`data: ${JSON.stringify(e)}\n\n`); }

  const server = http.createServer((req, res) => {
    const origin = req.headers.origin || '*';
    const cors = { 'access-control-allow-origin': origin, 'access-control-allow-headers': 'authorization,content-type,x-opencode-directory', 'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS', vary: 'Origin' };
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
    let body = ''; req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const j = body ? JSON.parse(body) : null;
      const send = (status, o) => { res.writeHead(status, { ...cors, 'content-type': 'application/json' }); res.end(o === undefined ? '' : JSON.stringify(o)); };
      const url = new URL(req.url, 'http://x'); const p = url.pathname;
      if (p === '/__test/start') { seen.starts.push(j); folder = j.folder; password = j.password; return send(200, { ok: true }); }
      if (p === '/__test/stop') { seen.stopped = true; return send(200, { ok: true }); }
      const want = `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`;
      seen.auth.push(req.headers.authorization === want);
      if (!password || req.headers.authorization !== want) return send(401, { _tag: 'UnauthorizedError', message: 'Authentication required' });
      seen.calls.push({ method: req.method, path: p, dir: decodeURIComponent(req.headers['x-opencode-directory'] || ''), body: j });
      if (p === '/api/event') {
        res.writeHead(200, { ...cors, 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        res.write(`data: ${JSON.stringify({ id: 'evt_connected', type: 'server.connected', data: { stream: 'fake' } })}\n\n`);
        clients.add(res); res.on('close', () => clients.delete(res));
        return undefined;
      }
      const sid = FIX.session.id;
      if (p === '/api/session' && req.method === 'POST') { created = true; seen.agents.push(j && j.agent); return send(200, { data: sub(FIX.session) }); }
      if (p === '/api/session' && req.method === 'GET') return send(200, { data: created ? [{ ...sub(FIX.session), title }] : [], cursor: {} });
      const m = p.match(/^\/api\/session\/([^/]+)(\/.*)?$/);
      if (m && m[1] === sid) {
        const rest = m[2] || '';
        if (rest === '/prompt') {
          seen.prompts.push(j.text);
          const n = seen.prompts.length;
          // Later messages (not recorded) just start and finish, so the panel sees a whole run.
          play(n === 1 ? turns.t1a : n === 2 ? turns.t2 : [
            { id: `evt_x${n}u`, type: 'session.inbox.enqueued', data: { inboxID: `msg_fake${n}`, sessionID: sid, item: { type: 'user', payload: { text: j.text }, delivery: 'steer' } } },
            { id: `evt_x${n}a`, type: 'session.execution.started', data: { sessionID: sid } },
            { id: `evt_x${n}b`, type: 'session.text.started', data: { sessionID: sid, assistantMessageID: `msg_x${n}`, ordinal: 0 } },
            { id: `evt_x${n}c`, type: 'session.text.ended', data: { sessionID: sid, assistantMessageID: `msg_x${n}`, ordinal: 0, text: 'It prints a number.' } },
            { id: `evt_x${n}d`, type: 'session.execution.succeeded', data: { sessionID: sid } }]);
          return send(200, { data: { id: `msg_fake${seen.prompts.length}`, sessionID: sid, type: 'user', payload: { text: j.text }, delivery: 'steer' } });
        }
        if (rest === '/message') return send(200, { data: sub(FIX.messages) });
        if (rest === '/permission') return send(200, { data: [] });
        if (rest === '/form') return send(200, { data: [] });
        if (rest === '/agent') { seen.agents.push(j.agent); return send(204); }
        if (rest === '/interrupt') { seen.interrupts++; return send(200, { interrupted: false }); }
        const r = rest.match(/^\/permission\/([^/]+)\/reply$/);
        if (r) { seen.replies.push({ id: r[1], decision: j.decision }); play(turns.t1b); return send(204); }
      }
      const sh = p.match(/^\/api\/shell\/([^/]+)\/output$/);
      if (sh && FIX.shell[sh[1]]) return send(200, { location: { directory: folder }, data: FIX.shell[sh[1]] });
      return send(404, { _tag: 'NotFound', message: `no route ${req.method} ${p}` });
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, seen, url: `http://127.0.0.1:${server.address().port}`, clients })));
}

module.exports = { start };
