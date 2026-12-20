// A fake Teknik Core for developing and testing the Chrome extension.
// node extension/dev/mock-core.js [port]   (API key: tk_test)
// Implements just enough of docs/contracts.md: /api/me, /api/status, /api/files,
// conversations with a streaming send that includes a tool approval round, and approvals.
'use strict';
const http = require('http');
const crypto = require('crypto');

function createMockCore() {
  const files = new Map();
  const convs = new Map();
  const waiters = new Map(); // call_id -> resolve(approve)
  const log = { sends: [], approvals: [], aborted: 0 };

  // One chat from another app, to prove the extension filters by source.
  const other = { id: crypto.randomUUID(), title: 'From the app', source: 'app', model: 'teknik', mode: 'chat', tools: [], created_at: new Date().toISOString(), updated_at: new Date().toISOString(), messages: [] };
  convs.set(other.id, other);

  const json = (res, status, obj) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
  const err = (res, status, message, type = 'error') => json(res, status, { error: { message, type, code: status } });
  const readBody = (req) => new Promise((resolve) => { const c = []; req.on('data', (d) => c.push(d)); req.on('end', () => resolve(Buffer.concat(c))); });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  const server = http.createServer(async (req, res) => {
    res.setHeader('access-control-allow-origin', req.headers.origin || '*');
    res.setHeader('access-control-allow-headers', 'authorization, content-type, x-api-key');
    res.setHeader('access-control-allow-methods', 'GET, POST, PATCH, DELETE, OPTIONS');
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
    const url = new URL(req.url, 'http://mock');
    const p = url.pathname;

    if (p === '/test-page') {
      res.writeHead(200, { 'content-type': 'text/html' });
      return res.end(`<!doctype html><html><head><title>Mock Test Page</title></head><body style="font:16px sans-serif;padding:30px;background:#fdf6e3">
        <h1>Gardening notes</h1><p id="p1">Tomatoes need about six hours of sun a day.</p><p>Water deeply twice a week.</p></body></html>`);
    }
    if (p === '/__log') return json(res, 200, log);
    // An older Teknik Core: it answers /health but has no device link (/api/device/* is 404 below).
    if (p === '/health') return json(res, 200, { ok: true, service: 'teknik-core', version: '0.2.0' });
    if (p.startsWith('/api/device/')) return err(res, 404, `no route for ${req.method} ${p}`, 'not_found');

    if ((req.headers.authorization || '') !== 'Bearer tk_test') return err(res, 401, 'missing or invalid API key', 'unauthorized');

    if (p === '/api/me') return json(res, 200, { user: { name: 'owner' }, via: 'key' }); // same shape as the real Core
    if (p === '/api/status') {
      return json(res, 200, {
        version: '0.2.0', default_model: 'teknik',
        nodes: [{ name: 'my-computer', version: '0.2.0', models: ['main', 'fast'], capabilities: { tools: ['pc_shell'], workspace: '/home/u/TeknikWork', sandbox: 'bwrap' }, connected_at: new Date().toISOString(), busy: 0 }],
        models: [{ id: 'teknik', available: true }, { id: 'teknik-code', available: false }, { id: 'teknik-fast', available: true }],
        features: { voice_in: false, voice_out: false, images: false, pc_tools: true, web_search: true },
      });
    }
    if (p === '/api/files' && req.method === 'POST') {
      const body = await readBody(req);
      const id = crypto.randomUUID();
      files.set(id, { mime: req.headers['content-type'], body });
      return json(res, 201, { id, name: url.searchParams.get('name'), mime: req.headers['content-type'], size: body.length, url: `/api/files/${id}` });
    }
    let m = p.match(/^\/api\/files\/([\w-]+)$/);
    if (m && req.method === 'GET') {
      const f = files.get(m[1]);
      if (!f) return err(res, 404, 'not found');
      res.writeHead(200, { 'content-type': f.mime }); return res.end(f.body);
    }
    if (p === '/api/conversations' && req.method === 'GET') {
      const data = [...convs.values()].sort((a, b) => b.updated_at.localeCompare(a.updated_at)).map(({ messages, ...c }) => c);
      return json(res, 200, { data });
    }
    if (p === '/api/conversations' && req.method === 'POST') {
      const b = JSON.parse((await readBody(req)).toString() || '{}');
      const now = new Date().toISOString();
      const c = { id: crypto.randomUUID(), title: null, model: b.model || 'teknik', source: b.source || 'api', mode: 'chat', tools: [], created_at: now, updated_at: now, messages: [] };
      convs.set(c.id, c);
      const { messages, ...out } = c;
      return json(res, 201, out);
    }
    m = p.match(/^\/api\/conversations\/([\w-]+)$/);
    if (m && req.method === 'GET') {
      const c = convs.get(m[1]);
      return c ? json(res, 200, c) : err(res, 404, 'conversation not found', 'not_found');
    }
    m = p.match(/^\/api\/conversations\/([\w-]+)\/approvals$/);
    if (m && req.method === 'POST') {
      const b = JSON.parse((await readBody(req)).toString());
      log.approvals.push(b);
      const w = waiters.get(b.call_id);
      if (!w) return err(res, 404, 'no pending approval');
      waiters.delete(b.call_id); w(!!b.approve);
      return json(res, 200, { ok: true });
    }
    m = p.match(/^\/api\/conversations\/([\w-]+)\/messages$/);
    if (m && req.method === 'POST') {
      const c = convs.get(m[1]);
      if (!c) return err(res, 404, 'conversation not found', 'not_found');
      const b = JSON.parse((await readBody(req)).toString());
      log.sends.push({ conversation: c.id, source: c.source, body: b });
      const text = typeof b.content === 'string' ? b.content : b.content.filter((x) => x.type === 'text').map((x) => x.text).join('\n');
      const images = Array.isArray(b.content) ? b.content.filter((x) => x.type === 'image_url').length : 0;
      const question = text.includes('[/Page context]') ? text.split('[/Page context]\n\n')[1] : text;
      c.messages.push({ id: c.messages.length + 1, role: 'user', content: b.content, created_at: new Date().toISOString() });
      if (!c.title) c.title = question.slice(0, 50) || 'New chat';
      c.updated_at = new Date().toISOString();

      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      let closed = false;
      res.on('close', () => { if (!res.writableFinished) { closed = true; log.aborted++; } });
      const send = (ev, d) => { if (!closed) res.write(`event: ${ev}\ndata: ${JSON.stringify(d)}\n\n`); };
      send('start', { conversation_id: c.id, user_message_id: c.messages.length, model: b.model, via: 'my-computer' });
      send('reasoning', { text: 'Looking at the request.' });
      const toolCalls = [];
      if (/\brun\b/i.test(question)) {
        const call = { call_id: 'call_' + crypto.randomBytes(3).toString('hex'), name: 'pc_shell', arguments: { command: 'ls -la' } };
        send('tool_call', { ...call, needs_approval: true });
        send('approval_required', call);
        const approved = await new Promise((resolve) => { waiters.set(call.call_id, resolve); setTimeout(() => resolve(false), 60000).unref(); });
        const result = approved ? 'total 8\ndrwxr-xr-x notes\n-rw-r--r-- todo.txt' : 'The owner denied this.';
        send('tool_result', { call_id: call.call_id, name: 'pc_shell', ok: approved, result });
        toolCalls.push({ call, result });
      } else if (/\bsearch\b/i.test(question)) {
        const call = { call_id: 'call_s1', name: 'web_search', arguments: { query: 'tomato sun hours' } };
        send('tool_call', { ...call, needs_approval: false });
        send('tool_result', { call_id: call.call_id, name: 'web_search', ok: true, result: '1. Tomatoes: 6 to 8 hours of sun' });
        toolCalls.push({ call, result: '1. Tomatoes: 6 to 8 hours of sun' });
      }
      const page = text.startsWith('[Page context]') ? (text.match(/^Title: (.*)$/m) || [])[1] : null;
      let reply = `**Got it.** You asked: _${question.replace(/[_*]/g, '')}_`;
      if (page) reply += `\n\nI read the page **${page}**.`;
      if (images) reply += `\n\nI can see ${images} image${images > 1 ? 's' : ''}.`;
      if (toolCalls.length) reply += `\n\nThe tool said:\n\n\`\`\`\n${toolCalls[0].result}\n\`\`\``;
      reply += '\n\n- one\n- two\n\nFinished.';
      const slow = /\bslow\b/i.test(question);
      const chunks = slow ? Array(300).fill('word ') : reply.match(/.{1,12}/gs);
      let out = '';
      for (const ch of chunks) {
        if (closed) break;
        out += ch; send('delta', { text: ch });
        await sleep(slow ? 40 : 8);
      }
      for (const t of toolCalls) {
        c.messages.push({ id: c.messages.length + 1, role: 'assistant', content: '', tool_calls: [{ id: t.call.call_id, name: t.call.name, arguments: t.call.arguments }], created_at: new Date().toISOString() });
        c.messages.push({ id: c.messages.length + 1, role: 'tool', content: t.result, tool_call_id: t.call.call_id, name: t.call.name, created_at: new Date().toISOString() });
      }
      c.messages.push({ id: c.messages.length + 1, role: 'assistant', content: out, reasoning: 'Looking at the request.', partial: closed, created_at: new Date().toISOString() });
      send('done', { message_id: c.messages.length, content: out, usage: null, partial: false, model: 'main', via: 'my-computer' });
      return res.end();
    }
    err(res, 404, `no route for ${req.method} ${p}`, 'not_found');
  });
  return { server, log };
}

if (require.main === module) {
  const port = Number(process.argv[2] || 3499);
  createMockCore().server.listen(port, '127.0.0.1', () => console.log(`mock core on http://127.0.0.1:${port} (key tk_test)`));
}
module.exports = { createMockCore };
