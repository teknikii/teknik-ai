// Talks straight from the browser to the user's own AI provider.
// Two dialects: OpenAI-compatible (Ollama, llama.cpp, LM Studio, OpenRouter, OpenAI, Groq, ...) and Anthropic.
// streamChat() yields normalized events: {type:'text'|'reasoning', text} | {type:'tool', index, id?, name?, args?} | {type:'usage', usage}

export class ProviderError extends Error {
  constructor(message, { status = 0, type = 'provider_error' } = {}) { super(message); this.status = status; this.type = type; }
}

const trim = (u) => String(u || '').replace(/\/+$/, '');
const isLocalUrl = (u) => /^https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(:|\/|$)/i.test(u || '');

function headersFor(p, json = true) {
  const h = {};
  if (json) h['content-type'] = 'application/json';
  if (p.kind === 'anthropic') {
    h['x-api-key'] = p.apiKey || '';
    h['anthropic-version'] = '2023-06-01';
    h['anthropic-dangerous-direct-browser-access'] = 'true';
  } else if (p.apiKey) {
    h.authorization = `Bearer ${p.apiKey}`;
  }
  return h;
}

async function call(p, path, init) {
  let res;
  try {
    res = await fetch(trim(p.baseUrl) + path, init);
  } catch (e) {
    if (e.name === 'AbortError') throw e;
    const hint = isLocalUrl(p.baseUrl)
      ? `Is it running, and does it allow requests from ${location.origin}? See the CORS note in Settings, Providers.`
      : 'Check the address and your internet connection.';
    throw new ProviderError(`Could not reach ${p.name || 'your AI provider'}. ${hint}`, { type: 'provider_unreachable' });
  }
  if (!res.ok) {
    let msg = `${p.name || 'Provider'} answered ${res.status}`;
    try {
      const text = await res.text();
      try { const j = JSON.parse(text); const e = j.error || j; msg = (e && (e.message || (e.error && e.error.message))) || text || msg; } catch { if (text) msg = text.slice(0, 400); }
    } catch { /* ignore */ }
    if (res.status === 401 || res.status === 403) msg = `${p.name || 'Provider'} rejected the API key (${res.status}). ${msg}`;
    throw new ProviderError(String(msg).slice(0, 600), { status: res.status, type: res.status === 401 || res.status === 403 ? 'provider_auth' : 'provider_error' });
  }
  return res;
}

export async function listModels(p, signal) {
  const res = await call(p, '/models', { headers: headersFor(p, false), signal });
  const j = await res.json();
  const list = Array.isArray(j) ? j : (j.data || j.models || []);
  return list.map((m) => (typeof m === 'string' ? m : m.id || m.name)).filter(Boolean).sort((a, b) => a.localeCompare(b));
}

async function* sseEvents(res, signal) {
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  try {
    for (;;) {
      if (signal && signal.aborted) throw new DOMException('Aborted', 'AbortError');
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let idx;
      while ((idx = buf.search(/\r?\n\r?\n/)) >= 0) {
        const block = buf.slice(0, idx);
        buf = buf.slice(idx).replace(/^\r?\n\r?\n/, '');
        let event = 'message'; const data = [];
        for (const line of block.split(/\r?\n/)) {
          if (line.startsWith('event:')) event = line.slice(6).trim();
          else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
        }
        if (data.length) yield { event, data: data.join('\n') };
      }
    }
  } finally {
    try { reader.releaseLock(); } catch { /* ignore */ }
  }
}

/* ---------- OpenAI-compatible ---------- */
function toOpenAI(system, messages) {
  const out = [];
  if (system) out.push({ role: 'system', content: system });
  for (const m of messages) {
    if (m.role === 'user') out.push({ role: 'user', content: m.content });
    else if (m.role === 'assistant') {
      const msg = { role: 'assistant', content: typeof m.content === 'string' ? m.content : '' };
      if (m.tool_calls && m.tool_calls.length) msg.tool_calls = m.tool_calls.map((t) => ({ id: t.id, type: 'function', function: { name: t.name, arguments: JSON.stringify(t.arguments || {}) } }));
      out.push(msg);
    } else if (m.role === 'tool') out.push({ role: 'tool', tool_call_id: m.tool_call_id, content: typeof m.content === 'string' ? m.content : '' });
  }
  return out;
}

async function* streamOpenAI(p, { model, system, messages, tools, signal }) {
  const body = { model, messages: toOpenAI(system, messages), stream: true };
  if (tools && tools.length) body.tools = tools.map((t) => ({ type: 'function', function: t }));
  const res = await call(p, '/chat/completions', { method: 'POST', headers: headersFor(p), body: JSON.stringify(body), signal });
  for await (const { data } of sseEvents(res, signal)) {
    if (data === '[DONE]') return;
    let ev; try { ev = JSON.parse(data); } catch { continue; }
    if (ev.error) throw new ProviderError(ev.error.message || 'model error');
    if (ev.usage) yield { type: 'usage', usage: ev.usage };
    const d = ev.choices && ev.choices[0] && ev.choices[0].delta;
    if (!d) continue;
    const r = d.reasoning_content || d.reasoning;
    if (r) yield { type: 'reasoning', text: r };
    if (d.content) yield { type: 'text', text: d.content };
    for (const tc of d.tool_calls || []) {
      yield { type: 'tool', index: tc.index ?? 0, id: tc.id, name: tc.function && tc.function.name, args: tc.function && tc.function.arguments };
    }
  }
}

/* ---------- Anthropic ---------- */
function imagePart(url) {
  const m = /^data:([^;,]+);base64,(.*)$/s.exec(url || '');
  if (m) return { type: 'image', source: { type: 'base64', media_type: m[1], data: m[2] } };
  return { type: 'image', source: { type: 'url', url } };
}

function toAnthropic(messages) {
  const out = [];
  const push = (role, blocks) => {
    if (!blocks.length) return;
    const last = out[out.length - 1];
    if (last && last.role === role) last.content.push(...blocks); else out.push({ role, content: blocks });
  };
  for (const m of messages) {
    if (m.role === 'user') {
      const blocks = typeof m.content === 'string'
        ? [{ type: 'text', text: m.content }]
        : (m.content || []).map((part) => (part.type === 'image_url' ? imagePart(part.image_url && part.image_url.url) : { type: 'text', text: part.text || '' }));
      push('user', blocks.filter((b) => b.type !== 'text' || b.text));
    } else if (m.role === 'assistant') {
      const blocks = [];
      const text = typeof m.content === 'string' ? m.content : '';
      if (text) blocks.push({ type: 'text', text });
      for (const t of m.tool_calls || []) blocks.push({ type: 'tool_use', id: t.id, name: t.name, input: t.arguments || {} });
      push('assistant', blocks);
    } else if (m.role === 'tool') {
      push('user', [{ type: 'tool_result', tool_use_id: m.tool_call_id, content: typeof m.content === 'string' ? m.content : '' , is_error: m.ok === false }]);
    }
  }
  return out;
}

async function* streamAnthropic(p, { model, system, messages, tools, signal }) {
  const body = { model, max_tokens: p.thinking ? 16000 : 8192, messages: toAnthropic(messages), stream: true };
  if (system) body.system = system;
  if (p.thinking) body.thinking = { type: 'enabled', budget_tokens: 6000 };
  if (tools && tools.length) body.tools = tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters }));
  const res = await call(p, '/messages', { method: 'POST', headers: headersFor(p), body: JSON.stringify(body), signal });
  const blocks = {}; let usage = {};
  for await (const { event, data } of sseEvents(res, signal)) {
    let ev; try { ev = JSON.parse(data); } catch { continue; }
    const type = ev.type || event;
    if (type === 'error') throw new ProviderError((ev.error && ev.error.message) || 'Anthropic error');
    if (type === 'message_start' && ev.message && ev.message.usage) usage = { prompt_tokens: ev.message.usage.input_tokens };
    else if (type === 'content_block_start') {
      blocks[ev.index] = ev.content_block;
      if (ev.content_block.type === 'tool_use') yield { type: 'tool', index: ev.index, id: ev.content_block.id, name: ev.content_block.name, args: '' };
    } else if (type === 'content_block_delta') {
      const d = ev.delta || {};
      if (d.type === 'text_delta') yield { type: 'text', text: d.text };
      else if (d.type === 'thinking_delta') yield { type: 'reasoning', text: d.thinking };
      else if (d.type === 'input_json_delta') yield { type: 'tool', index: ev.index, args: d.partial_json };
    } else if (type === 'message_delta' && ev.usage) {
      usage = { ...usage, completion_tokens: ev.usage.output_tokens };
      yield { type: 'usage', usage };
    } else if (type === 'message_stop') return;
  }
}

export function streamChat(p, opts) {
  return p.kind === 'anthropic' ? streamAnthropic(p, opts) : streamOpenAI(p, opts);
}

export { isLocalUrl, toAnthropic, toOpenAI };
