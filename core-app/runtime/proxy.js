'use strict';
// The local AI endpoint: an OpenAI-compatible front door to the engine (llama-swap).
//  - maps role names (main, coder, quick; old names fast, teknik, teknik-code, teknik-fast) to the installed models
//  - records speed (tokens per second from llama-server's "timings") for the dashboard
//  - two listeners: an internal one (127.0.0.1, random port) for this app's own Core link, and the public
//    endpoint (127.0.0.1, or the LAN with a key) for the Teknik web app, the editor and other apps.
const http = require('http');
const crypto = require('crypto');

const ROLE_ALIASES = { main: 'main', teknik: 'main', coder: 'coder', 'teknik-code': 'coder', quick: 'fast', fast: 'fast', 'teknik-fast': 'fast' };
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

function createProxy({ engine, settings, stats }) {
  const swapUrl = () => `http://127.0.0.1:${engine.o.swapPort}`;

  function modelList() {
    const r = engine.roles(); const inst = engine.installed();
    const ids = [...inst, ...Object.keys(ROLE_ALIASES).filter((k) => r[ROLE_ALIASES[k]])];
    return { object: 'list', data: [...new Set(ids)].map((id) => ({ id, object: 'model', owned_by: 'teknik-core' })) };
  }
  function mapModel(name) {
    const role = ROLE_ALIASES[name];
    if (role) return engine.roles()[role];
    return name;
  }
  function recordTimings(t) {
    if (!t) return;
    stats.lastTps = t.predicted_per_second ? Math.round(t.predicted_per_second * 10) / 10 : stats.lastTps;
    stats.lastPromptTps = t.prompt_per_second ? Math.round(t.prompt_per_second) : stats.lastPromptTps;
    stats.tokensOut += t.predicted_n || 0; stats.requests += 1; stats.lastAt = new Date().toISOString();
  }

  function handler(isPublic) {
    return async (req, res) => {
      res.setHeader('access-control-allow-origin', '*');
      res.setHeader('access-control-allow-headers', 'authorization, content-type');
      res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
      if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
      const s = settings();
      if (isPublic) {
        const remote = req.socket.remoteAddress;
        const needKey = !LOOPBACK.has(remote) || s.endpoint.requireKey;
        if (needKey) {
          const got = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
          const ok = s.endpoint.key && got.length === s.endpoint.key.length && crypto.timingSafeEqual(Buffer.from(got), Buffer.from(s.endpoint.key));
          if (!ok) { res.writeHead(401, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: { message: 'this endpoint needs the key shown in the Teknik Core app', type: 'unauthorized' } })); }
        }
      }
      const url = new URL(req.url, 'http://x');
      if (req.method === 'GET' && url.pathname === '/v1/models') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify(modelList())); }
      if (!/^\/v1\/(chat\/completions|completions|embeddings)$/.test(url.pathname) || req.method !== 'POST') {
        res.writeHead(404, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: { message: 'not found', type: 'not_found' } }));
      }
      if (engine.state.status !== 'running') {
        res.writeHead(503, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ error: { message: 'Teknik Core: the AI is stopped. Start it from the app or the tray.', type: 'backend_offline' } }));
      }
      const chunks = []; for await (const c of req) chunks.push(c);
      let body; try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { res.writeHead(400); return res.end('bad json'); }
      const target = mapModel(body.model || 'main');
      if (!target) { res.writeHead(503, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: { message: 'no model is installed yet', type: 'model_not_available' } })); }
      body.model = target;
      if (body.stream && url.pathname === '/v1/chat/completions') body.stream_options = { include_usage: true, ...(body.stream_options || {}) };
      const ac = new AbortController();
      res.on('close', () => { if (!res.writableFinished) ac.abort(); });
      let up;
      try {
        up = await fetch(swapUrl() + url.pathname, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: ac.signal });
      } catch (e) {
        res.writeHead(502, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: { message: `engine: ${e.message}`, type: 'upstream_error' } }));
      }
      const ct = up.headers.get('content-type') || 'application/json';
      res.writeHead(up.status, { 'content-type': ct, 'cache-control': 'no-cache' });
      let tail = '';
      try {
        for await (const c of up.body) {
          res.write(c);
          tail = (tail + Buffer.from(c).toString('utf8')).slice(-8192);
        }
      } catch { /* client went away */ }
      res.end();
      // timings arrive in the final SSE event, or in the JSON body
      const m = tail.match(/"timings"\s*:\s*(\{[^}]*\})/g);
      if (m) { try { recordTimings(JSON.parse(m[m.length - 1].replace(/^"timings"\s*:\s*/, ''))); } catch { /* partial */ } }
    };
  }

  const internal = http.createServer(handler(false));
  let pub = null;
  return {
    internal,
    async listenInternal() { await new Promise((r) => internal.listen(0, '127.0.0.1', r)); return internal.address().port; },
    async applyPublic() {
      const s = settings().endpoint;
      if (pub) { await new Promise((r) => pub.close(() => r())); pub.closeAllConnections?.(); pub = null; }
      if (!s.enabled) return null;
      pub = http.createServer(handler(true));
      const host = s.lan ? '0.0.0.0' : '127.0.0.1';
      await new Promise((resolve, reject) => { pub.once('error', reject); pub.listen(s.port, host, resolve); });
      return { host, port: pub.address().port };
    },
    close() { internal.close(); if (pub) pub.close(); },
    _mapModel: mapModel,
  };
}

module.exports = { createProxy, ROLE_ALIASES };
