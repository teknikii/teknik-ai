// Mock AI providers for testing local mode, CORS open like the real ones.
//   node app/dev/mock-providers.js [port]
//   OpenAI-compatible: http://127.0.0.1:<port>/v1      (models: mock-llama, no-tools-model)
//   Anthropic:         http://127.0.0.1:<port>/anthropic/v1   (key sk-ant-test, model claude-mock)
//   GET /_requests     what the mocks received (for tests)
const http = require('http');
const PORT = Number(process.argv[2] || process.env.PORT || 4466);
const seen = [];

const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': 'GET, POST, OPTIONS' };
const json = (res, status, obj) => { res.writeHead(status, { ...cors, 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const lastUser = (msgs) => [...msgs].reverse().find((m) => m.role === 'user');
const textOf = (c) => (typeof c === 'string' ? c : (c || []).filter((p) => p.type === 'text').map((p) => p.text).join(' '));
const images = (c) => (Array.isArray(c) ? c.filter((p) => p.type === 'image_url' || p.type === 'image').length : 0);

async function sse(res, events, delay = 15) {
  res.writeHead(200, { ...cors, 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  for (const e of events) {
    if (res.destroyed) return;
    res.write(e.event ? `event: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n` : `data: ${typeof e.data === 'string' ? e.data : JSON.stringify(e.data)}\n\n`);
    await sleep(delay);
  }
  res.end();
}
const chunks = (s) => s.match(/[\s\S]{1,10}/g) || [];

async function openai(req, res, body) {
  if (body.model === 'no-tools-model' && body.tools) return json(res, 400, { error: { message: 'registry.ollama.ai/library/no-tools-model does not support tools' } });
  const last = body.messages[body.messages.length - 1];
  const ev = [];
  if (last.role === 'tool') {
    for (const c of chunks(`Done. ${last.content}`)) ev.push({ data: { choices: [{ delta: { content: c } }] } });
  } else {
    const u = lastUser(body.messages); const t = textOf(u.content);
    if (/remember/i.test(t) && body.tools) {
      ev.push({ data: { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_mem1', type: 'function', function: { name: 'remember', arguments: '' } }] } }] } });
      ev.push({ data: { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"text":"The user likes ' } }] } }] } });
      ev.push({ data: { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'teal."}' } }] } }] } });
    } else {
      ev.push({ data: { choices: [{ delta: { reasoning_content: 'The user said something. ' } }] } });
      ev.push({ data: { choices: [{ delta: { reasoning_content: 'I will answer briefly.' } }] } });
      const n = images(u.content);
      const reply = `**Local reply** from ${body.model}.${n ? ` I see ${n} image${n > 1 ? 's' : ''}.` : ''} You said: ${t}\n\n\`\`\`js\nconsole.log("local")\n\`\`\``;
      for (const c of chunks(reply)) ev.push({ data: { choices: [{ delta: { content: c } }] } });
    }
  }
  // Real servers end the turn with a finish_reason (OpenCode errors without one).
  const calledTool = ev.some((e) => e.data.choices && e.data.choices[0] && e.data.choices[0].delta && e.data.choices[0].delta.tool_calls);
  ev.push({ data: { choices: [{ index: 0, delta: {}, finish_reason: calledTool ? 'tool_calls' : 'stop' }] } });
  ev.push({ data: { choices: [], usage: { prompt_tokens: 10, completion_tokens: 5 } } });
  ev.push({ data: '[DONE]' });
  return sse(res, ev, /slow/.test(JSON.stringify(body.messages)) ? 120 : 15);
}

async function anthropic(req, res, body) {
  if (req.headers['x-api-key'] !== 'sk-ant-test') return json(res, 401, { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } });
  if (req.headers['anthropic-dangerous-direct-browser-access'] !== 'true') return json(res, 401, { type: 'error', error: { message: 'CORS requests must set anthropic-dangerous-direct-browser-access' } });
  const last = body.messages[body.messages.length - 1];
  const hasResult = Array.isArray(last.content) && last.content.some((b) => b.type === 'tool_result');
  const ev = [{ event: 'message_start', data: { type: 'message_start', message: { id: 'msg_1', usage: { input_tokens: 12 } } } }];
  if (hasResult) {
    ev.push({ event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } });
    for (const c of chunks('Saved it. I will remember.')) ev.push({ event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: c } } });
    ev.push({ event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } });
  } else {
    const t = textOf(Array.isArray(last.content) ? last.content.map((b) => (b.type === 'text' ? b : { type: 'x' })) : last.content);
    ev.push({ event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } } });
    ev.push({ event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Claude mock is thinking.' } } });
    ev.push({ event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } });
    if (/remember/i.test(t) && body.tools) {
      ev.push({ event: 'content_block_start', data: { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_01', name: 'remember', input: {} } } });
      ev.push({ event: 'content_block_delta', data: { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"text": "The user has a dog ' } } });
      ev.push({ event: 'content_block_delta', data: { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: 'named Rex."}' } } });
      ev.push({ event: 'content_block_stop', data: { type: 'content_block_stop', index: 1 } });
    } else {
      const n = Array.isArray(last.content) ? last.content.filter((b) => b.type === 'image').length : 0;
      ev.push({ event: 'content_block_start', data: { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } } });
      for (const c of chunks(`Claude mock here.${n ? ` I see ${n} image.` : ''} You said: ${t}`)) ev.push({ event: 'content_block_delta', data: { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: c } } });
      ev.push({ event: 'content_block_stop', data: { type: 'content_block_stop', index: 1 } });
    }
  }
  ev.push({ event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 7 } } });
  ev.push({ event: 'message_stop', data: { type: 'message_stop' } });
  return sse(res, ev);
}

http.createServer((req, res) => {
  if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/_requests') return json(res, 200, seen);
  if (url.pathname === '/_reset') { seen.length = 0; return json(res, 200, { ok: true }); }
  if (req.method === 'GET' && url.pathname === '/v1/models') return json(res, 200, { object: 'list', data: [{ id: 'mock-llama' }, { id: 'no-tools-model' }] });
  if (req.method === 'GET' && url.pathname === '/anthropic/v1/models') {
    if (req.headers['x-api-key'] !== 'sk-ant-test') return json(res, 401, { type: 'error', error: { message: 'invalid x-api-key' } });
    return json(res, 200, { data: [{ id: 'claude-mock', type: 'model' }] });
  }
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    let body = {}; try { body = JSON.parse(raw || '{}'); } catch { /* ignore */ }
    seen.push({ path: url.pathname, headers: req.headers, body });
    if (url.pathname === '/v1/chat/completions') return openai(req, res, body);
    if (url.pathname === '/anthropic/v1/messages') return anthropic(req, res, body);
    json(res, 404, { error: { message: 'not found' } });
  });
}).listen(PORT, '127.0.0.1', () => console.log(`mock providers on http://127.0.0.1:${PORT}`));
