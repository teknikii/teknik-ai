// @teknik/providers: the ONE provider layer shared by Teknik (the app), Teknik for Chrome and Teknik Core.
// No dependencies. Runs in browsers, MV3 extension pages and Node 18+ (global fetch, TextDecoder).
//
// Message format used everywhere in Teknik (OpenAI-like, with parsed tool arguments):
//   {role:'user', content: string | [{type:'text',text} | {type:'image_url', image_url:{url}}]}
//   {role:'assistant', content: string, tool_calls?: [{id, name, arguments: object}]}
//   {role:'tool', tool_call_id, content: string, ok?: boolean}
// Tools: [{name, description, parameters (JSON schema)}]
// Provider: {kind:'openai'|'anthropic', baseUrl, apiKey?, name?, thinking?}
//
// streamChat() yields normalized events:
//   {type:'text', text} {type:'reasoning', text} {type:'tool_call', id, name, arguments, raw, bad}
//   {type:'usage', usage:{prompt_tokens, completion_tokens, total_tokens}} {type:'error', message}
//   {type:'done', finishReason, toolsDropped}
// Failures before the first event throw ProviderError; failures mid-stream yield {type:'error'} and end.
//
// Keep this file the single source. Copies in app/js/providers/ and extension/lib/providers/ are
// synced by bin/sync-providers.sh and checked byte-for-byte by test/providers.test.js.

export const VERSION = '0.3.0';

export class ProviderError extends Error {
  constructor(message, { status = 0, type = 'provider_error' } = {}) { super(message); this.name = 'ProviderError'; this.status = status; this.type = type; }
}

export const PRESETS = [
  { id: 'ollama', name: 'Ollama', kind: 'openai', baseUrl: 'http://localhost:11434/v1', needsKey: false, local: true,
    help: 'Ollama only answers web pages on localhost by default. Start it with OLLAMA_ORIGINS set to this site, for example: OLLAMA_ORIGINS="{ORIGIN}" ollama serve. For the Chrome extension add chrome-extension://* to the list.' },
  { id: 'llamacpp', name: 'llama.cpp / llama-swap', kind: 'openai', baseUrl: 'http://localhost:8080/v1', needsKey: false, local: true,
    help: 'llama-server and llama-swap allow any website by default. If you set --cors-origins (llama-server) or security.cors.allowedOrigins (llama-swap), add {ORIGIN} to it.' },
  { id: 'lmstudio', name: 'LM Studio', kind: 'openai', baseUrl: 'http://localhost:1234/v1', needsKey: false, local: true,
    help: 'Turn on Enable CORS in LM Studio\'s server settings, or start it with: lms server start --cors.' },
  { id: 'openrouter', name: 'OpenRouter', kind: 'openai', baseUrl: 'https://openrouter.ai/api/v1', needsKey: true },
  { id: 'openai', name: 'OpenAI', kind: 'openai', baseUrl: 'https://api.openai.com/v1', needsKey: true },
  { id: 'anthropic', name: 'Anthropic', kind: 'anthropic', baseUrl: 'https://api.anthropic.com/v1', needsKey: true },
  { id: 'groq', name: 'Groq', kind: 'openai', baseUrl: 'https://api.groq.com/openai/v1', needsKey: true },
  { id: 'together', name: 'Together', kind: 'openai', baseUrl: 'https://api.together.xyz/v1', needsKey: true },
  { id: 'deepseek', name: 'DeepSeek', kind: 'openai', baseUrl: 'https://api.deepseek.com/v1', needsKey: true },
  { id: 'mistral', name: 'Mistral', kind: 'openai', baseUrl: 'https://api.mistral.ai/v1', needsKey: true },
  { id: 'custom', name: 'Other (OpenAI-compatible)', kind: 'openai', baseUrl: '', needsKey: false },
];

export const KINDS = ['openai', 'anthropic'];
const trim = (u) => String(u || '').replace(/\/+$/, '');
export const isLocalUrl = (u) => /^https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(:|\/|$)/i.test(u || '');
const here = () => (typeof location !== 'undefined' && location.origin && location.origin !== 'null' ? location.origin : 'this app');
const abortError = () => (typeof DOMException !== 'undefined' ? new DOMException('Aborted', 'AbortError') : Object.assign(new Error('Aborted'), { name: 'AbortError' }));

export function headersFor(p, json = true) {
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
    if (e && e.name === 'AbortError') throw e;
    const hint = isLocalUrl(p.baseUrl)
      ? `Is it running, and does it allow requests from ${here()}? See the CORS note in Settings, Providers.`
      : 'Check the address and your internet connection.';
    throw new ProviderError(`Could not reach ${p.name || 'your AI provider'}. ${hint}`, { type: 'provider_unreachable' });
  }
  if (!res.ok) {
    let msg = `${p.name || 'Provider'} answered ${res.status}`;
    try {
      const text = await res.text();
      try { const j = JSON.parse(text); const e = j.error || j; msg = (e && (e.message || (e.error && e.error.message))) || text || msg; } catch { if (text) msg = text.slice(0, 400); }
    } catch { /* ignore */ }
    const auth = res.status === 401 || res.status === 403;
    if (auth) msg = `${p.name || 'Provider'} rejected the API key (${res.status}). ${msg}`;
    throw new ProviderError(String(msg).slice(0, 600), { status: res.status, type: auth ? 'provider_auth' : 'provider_error' });
  }
  return res;
}

export async function listModels(p, signal) {
  const opts = signal && typeof signal === 'object' && 'aborted' in signal ? { signal } : (signal || {});
  const res = await call(p, '/models', { headers: headersFor(p, false), signal: opts.signal });
  const j = await res.json();
  const list = Array.isArray(j) ? j : (j.data || j.models || []);
  return list.map((m) => (typeof m === 'string' ? m : m.id || m.name)).filter(Boolean).sort((a, b) => a.localeCompare(b));
}

async function* sseEvents(res, signal) {
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  const flush = function* (final) {
    let idx;
    while ((idx = buf.search(/\r?\n\r?\n/)) >= 0 || (final && buf.trim())) {
      let block;
      if (idx >= 0) { block = buf.slice(0, idx); buf = buf.slice(idx).replace(/^\r?\n\r?\n/, ''); } else { block = buf; buf = ''; }
      let event = 'message'; const data = [];
      for (const line of block.split(/\r?\n/)) {
        if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
      }
      if (data.length) yield { event, data: data.join('\n') };
    }
  };
  try {
    for (;;) {
      if (signal && signal.aborted) throw abortError();
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      yield* flush(false);
    }
    buf += dec.decode();
    yield* flush(true);
  } finally {
    try { reader.releaseLock(); } catch { /* ignore */ }
  }
}

const textOf = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.filter((x) => x && x.type === 'text').map((x) => x.text).join('\n') : '');

/* ---------------- message translation ---------------- */

// Teknik messages -> OpenAI chat messages.
export function toOpenAIMessages(system, messages) {
  const out = [];
  if (system) out.push({ role: 'system', content: system });
  for (const m of messages) {
    if (m.role === 'system') out.push({ role: 'system', content: textOf(m.content) });
    else if (m.role === 'user') out.push({ role: 'user', content: m.content });
    else if (m.role === 'assistant') {
      const msg = { role: 'assistant', content: textOf(m.content) };
      if (m.tool_calls && m.tool_calls.length) msg.tool_calls = m.tool_calls.map((t) => ({ id: t.id, type: 'function', function: { name: t.name, arguments: typeof t.arguments === 'string' ? t.arguments : JSON.stringify(t.arguments || {}) } }));
      out.push(msg);
    } else if (m.role === 'tool') out.push({ role: 'tool', tool_call_id: m.tool_call_id, content: textOf(m.content) });
  }
  return out;
}

function imageBlock(url) {
  const m = /^data:([^;,]+);base64,([\s\S]*)$/.exec(url || '');
  if (m) return { type: 'image', source: { type: 'base64', media_type: m[1], data: m[2] } };
  return { type: 'image', source: { type: 'url', url } };
}

function blocksFromContent(content) {
  if (typeof content === 'string') return content ? [{ type: 'text', text: content }] : [];
  return (content || []).map((part) => {
    if (part.type === 'image_url') return imageBlock(part.image_url && part.image_url.url);
    if (part.type === 'image') return part;
    return { type: 'text', text: part.text || '' };
  }).filter((b) => b.type !== 'text' || b.text);
}

// Teknik messages -> Anthropic messages (system goes in the top-level `system` field).
export function toAnthropicMessages(messages) {
  const out = [];
  const push = (role, blocks) => {
    if (!blocks.length) return;
    const last = out[out.length - 1];
    if (last && last.role === role) last.content.push(...blocks); else out.push({ role, content: blocks });
  };
  for (const m of messages) {
    if (m.role === 'user') push('user', blocksFromContent(m.content));
    else if (m.role === 'assistant') {
      const blocks = [];
      const text = textOf(m.content);
      if (text) blocks.push({ type: 'text', text });
      for (const t of m.tool_calls || []) blocks.push({ type: 'tool_use', id: t.id, name: t.name, input: typeof t.arguments === 'string' ? safeParse(t.arguments).value || {} : (t.arguments || {}) });
      push('assistant', blocks);
    } else if (m.role === 'tool') {
      const content = Array.isArray(m.content) ? blocksFromContent(m.content) : textOf(m.content);
      const block = { type: 'tool_result', tool_use_id: m.tool_call_id, content };
      if (m.ok === false) block.is_error = true;
      push('user', [block]);
    }
  }
  return out;
}

// OpenAI tool definitions <-> Teknik tool definitions.
export const toolsFromOpenAI = (tools) => (tools || []).filter((t) => t && (t.function || t.name)).map((t) => (t.function ? { name: t.function.name, description: t.function.description || '', parameters: t.function.parameters || { type: 'object', properties: {} } } : t));
export const toolsToOpenAI = (tools) => (tools || []).map((t) => ({ type: 'function', function: { name: t.name, description: t.description || '', parameters: t.parameters || { type: 'object', properties: {} } } }));
export const toolsToAnthropic = (tools) => (tools || []).map((t) => ({ name: t.name, description: t.description || '', input_schema: t.parameters || { type: 'object', properties: {} } }));

function safeParse(s) { try { return { value: s ? JSON.parse(s) : {} }; } catch { return { value: null, bad: true }; } }

// An OpenAI /chat/completions request body -> {system, messages, tools, options} in Teknik format.
export function fromOpenAIRequest(body) {
  const sys = []; const messages = [];
  for (const m of body.messages || []) {
    if (m.role === 'system' || m.role === 'developer') { sys.push(textOf(m.content)); continue; }
    if (m.role === 'assistant') {
      messages.push({ role: 'assistant', content: textOf(m.content), tool_calls: (m.tool_calls || []).map((t) => ({ id: t.id, name: t.function && t.function.name, arguments: safeParse(t.function && t.function.arguments).value || {} })) });
    } else if (m.role === 'tool') messages.push({ role: 'tool', tool_call_id: m.tool_call_id, content: textOf(m.content) });
    else messages.push({ role: 'user', content: m.content });
  }
  const options = {};
  if (body.max_tokens || body.max_completion_tokens) options.maxTokens = body.max_tokens || body.max_completion_tokens;
  if (typeof body.temperature === 'number') options.temperature = body.temperature;
  if (typeof body.top_p === 'number') options.topP = body.top_p;
  if (body.stop) options.stop = Array.isArray(body.stop) ? body.stop : [body.stop];
  return { system: sys.filter(Boolean).join('\n\n'), messages, tools: toolsFromOpenAI(body.tools), options };
}

/* ---------------- streaming ---------------- */

const FINISH = { end_turn: 'stop', stop_sequence: 'stop', tool_use: 'tool_calls', max_tokens: 'length', pause_turn: 'stop', refusal: 'content_filter' };

function finishTools(acc) {
  return acc.filter(Boolean).map((c, i) => {
    const parsed = safeParse(c.args);
    return { type: 'tool_call', id: c.id || `call_${Date.now().toString(36)}_${i}`, name: c.name, arguments: parsed.value || {}, raw: c.args, bad: !!parsed.bad };
  });
}

async function* streamOpenAI(p, o) {
  const body = { ...(o.extra || {}), model: o.model, messages: toOpenAIMessages(o.system, o.messages), stream: true };
  if (o.includeUsage) body.stream_options = { include_usage: true };
  if (o.tools && o.tools.length) body.tools = toolsToOpenAI(o.tools);
  if (o.maxTokens) body.max_tokens = o.maxTokens;
  if (typeof o.temperature === 'number') body.temperature = o.temperature;
  if (typeof o.topP === 'number') body.top_p = o.topP;
  if (o.stop) body.stop = o.stop;
  const res = await call(p, '/chat/completions', { method: 'POST', headers: headersFor(p), body: JSON.stringify(body), signal: o.signal });
  const acc = []; let finishReason = null;
  for await (const { data } of sseEvents(res, o.signal)) {
    if (data === '[DONE]') break;
    let ev; try { ev = JSON.parse(data); } catch { continue; }
    if (ev.error) { yield { type: 'error', message: ev.error.message || String(ev.error) || 'model error' }; return; }
    if (ev.usage) yield { type: 'usage', usage: ev.usage };
    const ch = ev.choices && ev.choices[0];
    if (!ch) continue;
    if (ch.finish_reason) finishReason = ch.finish_reason;
    const d = ch.delta || ch.message;
    if (!d) continue;
    const r = d.reasoning_content || d.reasoning;
    if (r) yield { type: 'reasoning', text: r };
    if (d.content) yield { type: 'text', text: d.content };
    for (const tc of d.tool_calls || []) {
      const i = tc.index ?? acc.length;
      const c = acc[i] || (acc[i] = { id: null, name: '', args: '' });
      if (tc.id) c.id = tc.id;
      if (tc.function && tc.function.name) c.name += tc.function.name;
      if (tc.function && tc.function.arguments) c.args += typeof tc.function.arguments === 'string' ? tc.function.arguments : JSON.stringify(tc.function.arguments);
    }
  }
  yield* finishTools(acc);
  yield { type: 'done', finishReason: finishReason || (acc.length ? 'tool_calls' : 'stop') };
}

async function* streamAnthropic(p, o) {
  const thinking = !!p.thinking;
  const body = { model: o.model, max_tokens: o.maxTokens || (thinking ? 16000 : 8192), messages: toAnthropicMessages(o.messages), stream: true };
  if (o.system) body.system = o.system;
  if (thinking) body.thinking = { type: 'enabled', budget_tokens: 6000 };
  if (o.tools && o.tools.length) body.tools = toolsToAnthropic(o.tools);
  if (typeof o.temperature === 'number' && !thinking) body.temperature = o.temperature;
  if (typeof o.topP === 'number' && !thinking) body.top_p = o.topP;
  if (o.stop) body.stop_sequences = o.stop;
  const res = await call(p, '/messages', { method: 'POST', headers: headersFor(p), body: JSON.stringify(body), signal: o.signal });
  const acc = []; let usage = {}; let finishReason = null;
  for await (const { event, data } of sseEvents(res, o.signal)) {
    let ev; try { ev = JSON.parse(data); } catch { continue; }
    const type = ev.type || event;
    if (type === 'error') { yield { type: 'error', message: (ev.error && ev.error.message) || 'Anthropic error' }; return; }
    if (type === 'message_start' && ev.message && ev.message.usage) usage = { prompt_tokens: ev.message.usage.input_tokens || 0 };
    else if (type === 'content_block_start') {
      const b = ev.content_block || {};
      if (b.type === 'tool_use') acc[ev.index] = { id: b.id, name: b.name, args: b.input && Object.keys(b.input).length ? JSON.stringify(b.input) : '' };
      else if (b.type === 'text' && b.text) yield { type: 'text', text: b.text };
    } else if (type === 'content_block_delta') {
      const d = ev.delta || {};
      if (d.type === 'text_delta') yield { type: 'text', text: d.text };
      else if (d.type === 'thinking_delta') yield { type: 'reasoning', text: d.thinking };
      else if (d.type === 'input_json_delta' && acc[ev.index]) acc[ev.index].args += d.partial_json || '';
    } else if (type === 'message_delta') {
      if (ev.delta && ev.delta.stop_reason) finishReason = FINISH[ev.delta.stop_reason] || 'stop';
      if (ev.usage) {
        usage = { ...usage, completion_tokens: ev.usage.output_tokens || 0 };
        usage.total_tokens = (usage.prompt_tokens || 0) + (usage.completion_tokens || 0);
        yield { type: 'usage', usage };
      }
    } else if (type === 'message_stop') break;
  }
  yield* finishTools(acc);
  yield { type: 'done', finishReason: finishReason || (acc.filter(Boolean).length ? 'tool_calls' : 'stop') };
}

export function looksLikeToolsUnsupported(e) {
  return e instanceof ProviderError && e.status >= 400 && e.status < 500 && e.status !== 401 && e.status !== 403 && /tool|function/i.test(e.message);
}

/**
 * Stream one model turn. opts: {model, system, messages, tools, signal, maxTokens, temperature, topP, stop,
 * extra (more OpenAI body fields), includeUsage, toolFallback (default true: retry once without tools if the
 * model rejects them)}.
 */
export async function* streamChat(p, opts) {
  const run = p.kind === 'anthropic' ? streamAnthropic : streamOpenAI;
  let gen = run(p, opts);
  let first;
  try {
    first = await gen.next();
  } catch (e) {
    if (opts.toolFallback !== false && opts.tools && opts.tools.length && looksLikeToolsUnsupported(e)) {
      gen = run(p, { ...opts, tools: [] });
      for await (const ev of gen) yield ev.type === 'done' ? { ...ev, toolsDropped: true } : ev;
      return;
    }
    throw e;
  }
  if (!first.done) yield first.value;
  yield* gen;
}

// Collect a whole turn (non-streaming use).
export async function completeChat(p, opts) {
  const out = { text: '', reasoning: '', toolCalls: [], usage: null, finishReason: 'stop', error: null, toolsDropped: false };
  for await (const ev of streamChat(p, opts)) {
    if (ev.type === 'text') out.text += ev.text;
    else if (ev.type === 'reasoning') out.reasoning += ev.text;
    else if (ev.type === 'tool_call') out.toolCalls.push(ev);
    else if (ev.type === 'usage') out.usage = ev.usage;
    else if (ev.type === 'error') out.error = ev.message;
    else if (ev.type === 'done') { out.finishReason = ev.finishReason; out.toolsDropped = !!ev.toolsDropped; }
  }
  return out;
}

/* ---------------- OpenAI wire format output (for gateways like Teknik Core) ---------------- */

// Turns normalized events into OpenAI chat.completion.chunk objects. Call encode(ev) per event; it returns
// an array of chunks (possibly empty). After 'done' (or 'error'), stop.
export function openAIChunkEncoder({ model, id = `chatcmpl-${Date.now().toString(36)}`, created = Math.floor(Date.now() / 1000) } = {}) {
  let sentRole = false; let toolIndex = 0;
  const chunk = (delta, finish = null, extra = {}) => ({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta, finish_reason: finish }], ...extra });
  const role = () => { if (sentRole) return {}; sentRole = true; return { role: 'assistant' }; };
  return {
    encode(ev) {
      switch (ev.type) {
        case 'text': return [chunk({ ...role(), content: ev.text })];
        case 'reasoning': return [chunk({ ...role(), reasoning_content: ev.text })];
        case 'tool_call': {
          const i = toolIndex++;
          return [chunk({ ...role(), tool_calls: [{ index: i, id: ev.id, type: 'function', function: { name: ev.name, arguments: ev.raw ? ev.raw : JSON.stringify(ev.arguments || {}) } }] })];
        }
        case 'usage': return [{ id, object: 'chat.completion.chunk', created, model, choices: [], usage: ev.usage }];
        case 'done': return [chunk(sentRole ? {} : { role: 'assistant', content: '' }, ev.finishReason || 'stop')];
        case 'error': return [{ error: { message: ev.message, type: 'upstream_error' } }];
        default: return [];
      }
    },
  };
}

// Normalized events (collected) -> one OpenAI chat.completion object.
export function openAICompletion(result, { model, id = `chatcmpl-${Date.now().toString(36)}`, created = Math.floor(Date.now() / 1000) } = {}) {
  const message = { role: 'assistant', content: result.text || (result.toolCalls.length ? null : '') };
  if (result.reasoning) message.reasoning_content = result.reasoning;
  if (result.toolCalls.length) message.tool_calls = result.toolCalls.map((t) => ({ id: t.id, type: 'function', function: { name: t.name, arguments: t.bad ? (t.raw || '{}') : JSON.stringify(t.arguments || {}) } }));
  return { id, object: 'chat.completion', created, model, choices: [{ index: 0, message, finish_reason: result.finishReason || 'stop' }], usage: result.usage || undefined };
}
