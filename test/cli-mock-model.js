'use strict';
// Minimal OpenAI-compatible model for the OpenCode nightly check (.github/workflows/opencode-nightly.yml).
// Unlike app/dev/mock-providers.js it ends every stream with a finish_reason, which OpenCode 2.6+ requires.
//   node test/cli-mock-model.js [port]     model id: mock-coder
// Also a module for in-process tests: require('./cli-mock-model').start(0) -> {server, base, seen}.
//   "please run <command>" asks for pc_shell (whether or not a computer offers it), "please write <path>" for pc_write_file,
//   "please think" streams reasoning first, "please list schedules" calls teknik_schedule (an outward tool OpenCode asks
//   about first: the live-session nightly check answers that from the API), and text is streamed in small pieces.
//   The permission model check (Auto, settings.permissions.model_check) gets SAFE only for a command naming lowrisk-tool.
//   With OpenCode's own tools (the Code view agent, test/code-agent-opencode.test.js): "create <file> with <text> and
//   run <command>" writes the file, then runs the command, then says so; "change <a> to <b> in <file>" edits it.
const http = require('http');
const text = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((p) => p.text || '').join(' ') : '');
function reply(b) {
  const msgs = b.messages || []; const last = msgs[msgs.length - 1] || {};
  const names = (b.tools || []).map((t) => t.function && t.function.name);
  // The permission model check (packages/permissions modelCheckMessages): SAFE only for a command naming lowrisk-tool.
  if (msgs[0] && /You check one shell command/.test(text(msgs[0].content))) return { text: /lowrisk-tool/.test(text(last.content)) ? 'SAFE' : 'RISKY' };
  const own = agentReply(msgs, names);
  if (own) return own;
  if (last.role === 'tool') return { text: 'Done: ' + text(last.content).slice(0, 80) };
  const u = [...msgs].reverse().find((m) => m.role === 'user');
  const t = text(u && u.content);
  if (/please remember/i.test(t) && names.includes('teknik_remember')) return { tool: { name: 'teknik_remember', args: { text: 'The nightly check ran.' } } };
  if (/please list schedules/i.test(t) && names.includes('teknik_schedule')) return { tool: { name: 'teknik_schedule', args: { action: 'list' } } };
  let m;
  if ((m = t.match(/please run (.+)$/im))) return { tool: { name: 'pc_shell', args: { command: m[1].trim() } } };
  if ((m = t.match(/please write (\S+)/i))) return { tool: { name: 'pc_write_file', args: { path: m[1], content: 'hi' } } };
  const images = (u && Array.isArray(u.content) ? u.content.filter((p) => p.type === 'image_url').length : 0);
  return { text: `Hello from the Teknik mock model. You said: ${t.slice(0, 80)}${images ? ` [${images} image]` : ''}`, reasoning: /please think/i.test(t) ? 'Thinking it over.' : '' };
}
// One step of the Code view agent's scripted turns: which step it is comes from the tool results since the last user
// message.
function agentReply(msgs, names) {
  if (!names.includes('write') || !names.includes('shell')) return null;
  let i = msgs.length - 1; let done = 0;
  while (i >= 0 && msgs[i].role !== 'user') { if (msgs[i].role === 'tool') done++; i--; }
  const t = text(msgs[i] && msgs[i].content); let m;
  if ((m = t.match(/create (\S+) with (.+?) and run (.+)$/im))) {
    if (done === 0) return { tool: { name: 'write', args: { path: m[1], content: `${m[2]}\n` } } };
    if (done === 1) return { tool: { name: 'shell', args: { command: m[3].trim(), description: `Run ${m[3].trim()}` } } };
    return { text: `Created ${m[1]} and ran ${m[3].trim()}.` };
  }
  if ((m = t.match(/change (\S+) to (\S+) in (\S+)/i))) {
    if (done === 0) return { tool: { name: 'edit', args: { path: m[3], oldString: m[1], newString: m[2] } } };
    return { text: `Changed ${m[1]} to ${m[2]} in ${m[3]}.` };
  }
  return null;
}

let calls = 0;
const handler = (seen) => (req, res) => {
  if (req.url === '/v1/models') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ object: 'list', data: [{ id: 'mock-coder' }] })); }
  let body = ''; req.on('data', (c) => { body += c; });
  req.on('end', () => {
    let b = {}; try { b = JSON.parse(body); } catch { /* empty */ }
    if (seen) seen.push(b);
    const r = reply(b);
    const callId = `call_${++calls}`;
    const base = { id: 'chatcmpl-1', object: 'chat.completion.chunk', created: 1, model: b.model };
    if (!b.stream) {
      const msg = r.tool ? { role: 'assistant', content: null, tool_calls: [{ id: callId, type: 'function', function: { name: r.tool.name, arguments: JSON.stringify(r.tool.args) } }] } : { role: 'assistant', content: r.text };
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ id: 'x', object: 'chat.completion', model: b.model, choices: [{ index: 0, message: msg, finish_reason: r.tool ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }));
    }
    const ev = r.tool
      ? [{ ...base, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: callId, type: 'function', function: { name: r.tool.name, arguments: JSON.stringify(r.tool.args) } }] }, finish_reason: null }] },
        { ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }]
      : [...(r.reasoning ? [{ ...base, choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: r.reasoning }, finish_reason: null }] }] : []),
        ...(r.text.match(/[\s\S]{1,16}/g) || ['']).map((piece) => ({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: piece }, finish_reason: null }] })),
        { ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }];
    ev.push({ ...base, choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(ev.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('') + 'data: [DONE]\n\n');
  });
};

function start(port = 0) {
  const seen = [];
  const server = http.createServer(handler(seen));
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve({ server, seen, base: `http://127.0.0.1:${server.address().port}` })));
}

if (require.main === module) {
  const PORT = Number(process.argv[2] || 4466);
  http.createServer(handler(null)).listen(PORT, '127.0.0.1', () => console.log(`mock model on http://127.0.0.1:${PORT}`));
}

module.exports = { start, reply };
