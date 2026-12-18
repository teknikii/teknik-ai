'use strict';
// Minimal OpenAI-compatible model for the OpenCode nightly check (.github/workflows/opencode-nightly.yml).
// Unlike app/dev/mock-providers.js it ends every stream with a finish_reason, which OpenCode 2.6+ requires.
//   node test/cli-mock-model.js [port]     model id: mock-coder
const http = require('http');
const PORT = Number(process.argv[2] || 4466);
const text = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((p) => p.text || '').join(' ') : '');
function reply(b) {
  const msgs = b.messages || []; const last = msgs[msgs.length - 1] || {};
  const names = (b.tools || []).map((t) => t.function && t.function.name);
  if (last.role === 'tool') return { text: 'Done: ' + text(last.content).slice(0, 80) };
  const u = [...msgs].reverse().find((m) => m.role === 'user');
  const t = text(u && u.content);
  if (/please remember/i.test(t) && names.includes('teknik_remember')) return { tool: { name: 'teknik_remember', args: { text: 'The nightly check ran.' } } };
  return { text: `Hello from the Teknik mock model. You said: ${t.slice(0, 80)}` };
}
http.createServer((req, res) => {
  if (req.url === '/v1/models') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ object: 'list', data: [{ id: 'mock-coder' }] })); }
  let body = ''; req.on('data', (c) => { body += c; });
  req.on('end', () => {
    let b = {}; try { b = JSON.parse(body); } catch { /* empty */ }
    const r = reply(b);
    const base = { id: 'chatcmpl-1', object: 'chat.completion.chunk', created: 1, model: b.model };
    if (!b.stream) {
      const msg = r.tool ? { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: r.tool.name, arguments: JSON.stringify(r.tool.args) } }] } : { role: 'assistant', content: r.text };
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ id: 'x', object: 'chat.completion', model: b.model, choices: [{ index: 0, message: msg, finish_reason: r.tool ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }));
    }
    const ev = r.tool
      ? [{ ...base, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: r.tool.name, arguments: JSON.stringify(r.tool.args) } }] }, finish_reason: null }] },
        { ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }]
      : [{ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: r.text }, finish_reason: null }] },
        { ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }];
    ev.push({ ...base, choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(ev.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('') + 'data: [DONE]\n\n');
  });
}).listen(PORT, '127.0.0.1', () => console.log(`mock model on http://127.0.0.1:${PORT}`));
