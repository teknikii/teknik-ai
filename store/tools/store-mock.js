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
      return res.end(`<!doctype html><html><head><title>Planning a small vegetable garden</title></head><body style="font:17px/1.6 Georgia,serif;margin:0;background:#fbfaf7;color:#222">
        <div style="max-width:640px;margin:40px auto;padding:0 24px"><p style="font:13px sans-serif;color:#777;letter-spacing:.05em">GARDENING GUIDE</p>
        <h1 style="font-size:36px;line-height:1.15">Planning a small vegetable garden</h1>
        <p id="p1">Most vegetables need six to eight hours of direct sun a day, so pick the sunniest spot you have before anything else.</p>
        <p>Start small. A single raised bed of four by eight feet grows a surprising amount and is easy to keep weeded and watered.</p>
        <p>Feed the soil, not the plants: mix in compost every spring, water deeply twice a week instead of a little every day, and mulch to keep moisture in.</p>
        <p>Plant what you like to eat. Tomatoes, lettuce, beans and herbs are forgiving first crops.</p></div></body></html>`);
    }
    if (p === '/__log') return json(res, 200, log);

    if ((req.headers.authorization || '') !== 'Bearer tk_test') return err(res, 401, 'missing or invalid API key', 'unauthorized');

    if (p === '/api/me') return json(res, 200, { user: 'owner', via: 'key' });
    if (p === '/api/status') {
      return json(res, 200, {
        version: '0.2.0', default_model: 'teknik',
        nodes: [{ name: 'my-computer', version: '0.2.0', models: ['main', 'fast'], capabilities: { tools: ['pc_shell'], workspace: '/home/u/TeknikWork', sandbox: 'bwrap' }, connected_at: new Date().toISOString(), busy: 0 }],
        models: [{ id: 'main', label: 'Main', available: true }, { id: 'coder', label: 'Coder', available: false }, { id: 'quick', label: 'Quick', available: true }],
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
      send('reasoning', { text: 'Reading the request and the page context.' });
      const toolCalls = [];
      if (/\b(run|list the files)\b/i.test(question)) {
        const call = { call_id: 'call_' + crypto.randomBytes(3).toString('hex'), name: 'pc_shell', arguments: { command: 'ls ~/TeknikWork/garden-plan' } };
        send('tool_call', { ...call, needs_approval: true });
        send('approval_required', call);
        const approved = await new Promise((resolve) => { waiters.set(call.call_id, resolve); setTimeout(() => resolve(false), 60000).unref(); });
        const result = approved ? 'bed-layout.md\nplanting-calendar.csv\nseed-list.txt' : 'The owner denied this.';
        send('tool_result', { call_id: call.call_id, name: 'pc_shell', ok: approved, result });
        toolCalls.push({ call, result });
      } else if (/\bsearch\b/i.test(question)) {
        const call = { call_id: 'call_s1', name: 'web_search', arguments: { query: 'tomato sun hours' } };
        send('tool_call', { ...call, needs_approval: false });
        send('tool_result', { call_id: call.call_id, name: 'web_search', ok: true, result: '1. Tomatoes: 6 to 8 hours of sun' });
        toolCalls.push({ call, result: '1. Tomatoes: 6 to 8 hours of sun' });
      }
      const page = text.startsWith('[Page context]') ? (text.match(/^Title: (.*)$/m) || [])[1] : null;
      let reply;
      if (toolCalls.length) reply = 'Your garden plan folder has three files:\n\n- **bed-layout.md**: where each crop goes in the 4 x 8 ft bed\n- **planting-calendar.csv**: sowing and harvest dates by week\n- **seed-list.txt**: what to buy this spring\n\nWant me to turn the calendar into reminders?';
      else if (images) reply = 'The screenshot shows a gardening guide titled **Planning a small vegetable garden**. What stands out:\n\n- The headline advice is to choose the **sunniest spot** first.\n- It recommends a single **4 x 8 ft raised bed** for beginners.\n- The tone is practical and aimed at first-time growers.';
      else if (/simple|explain/i.test(question)) reply = 'In plain words: vegetables are solar powered. Give them **6 to 8 hours of direct sunlight** a day and most of them will grow well; in shade they stay small and produce little.';
      else if (page) reply = 'Here is the short version of **' + page + '**:\n\n1. **Sun first.** Pick a spot with 6 to 8 hours of direct sun.\n2. **Start small.** One 4 x 8 ft raised bed is plenty for a first season.\n3. **Feed the soil.** Add compost each spring, water deeply twice a week, and mulch.\n\nEasy first crops: tomatoes, lettuce, beans and herbs.';
      else reply = 'Sure. What would you like to know?';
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
