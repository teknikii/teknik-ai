// "Your own AI" mode for the extension: answers the same /api/* paths as a Teknik Core, but inside
// the extension. History in IndexedDB, the provider config in chrome.storage.local, and model calls
// go straight to the user's provider (OpenAI-compatible or Anthropic). Nothing touches a Teknik server.
'use strict';

const TeknikLocal = (() => {
  const PRESETS = [
    { id: 'ollama', name: 'Ollama', kind: 'openai', baseUrl: 'http://localhost:11434/v1', needsKey: false,
      help: 'Ollama blocks extensions by default. Start it with OLLAMA_ORIGINS="chrome-extension://*" (add other sites with commas).' },
    { id: 'llamacpp', name: 'llama.cpp / llama-swap', kind: 'openai', baseUrl: 'http://localhost:8080/v1', needsKey: false,
      help: 'Works out of the box unless you limited --cors-origins (llama-server) or security.cors.allowedOrigins (llama-swap).' },
    { id: 'lmstudio', name: 'LM Studio', kind: 'openai', baseUrl: 'http://localhost:1234/v1', needsKey: false,
      help: 'Turn on Enable CORS in the server settings, or run: lms server start --cors.' },
    { id: 'openrouter', name: 'OpenRouter', kind: 'openai', baseUrl: 'https://openrouter.ai/api/v1', needsKey: true },
    { id: 'openai', name: 'OpenAI', kind: 'openai', baseUrl: 'https://api.openai.com/v1', needsKey: true },
    { id: 'anthropic', name: 'Anthropic', kind: 'anthropic', baseUrl: 'https://api.anthropic.com/v1', needsKey: true },
    { id: 'groq', name: 'Groq', kind: 'openai', baseUrl: 'https://api.groq.com/openai/v1', needsKey: true },
    { id: 'together', name: 'Together', kind: 'openai', baseUrl: 'https://api.together.xyz/v1', needsKey: true },
    { id: 'deepseek', name: 'DeepSeek', kind: 'openai', baseUrl: 'https://api.deepseek.com/v1', needsKey: true },
    { id: 'mistral', name: 'Mistral', kind: 'openai', baseUrl: 'https://api.mistral.ai/v1', needsKey: true },
    { id: 'custom', name: 'Other (OpenAI-compatible)', kind: 'openai', baseUrl: '', needsKey: false },
  ];
  const TOOLS = [
    { name: 'remember', description: 'Save a lasting fact about the user or their preferences, to remember in future chats. Only when they share something worth keeping or ask you to remember.',
      parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } },
    { name: 'recall', description: 'Search saved long-term memories.',
      parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } },
  ];
  const err = (message, status = 0, type = 'error') => Object.assign(new Error(message), { status, type });
  const nowIso = () => new Date().toISOString();
  const trim = (u) => String(u || '').replace(/\/+$/, '');
  const isLocalUrl = (u) => /^https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(:|\/|$)/i.test(u || '');
  const textOf = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.filter((p) => p && p.type === 'text').map((p) => p.text).join(' ') : '');

  /* ---------- storage ---------- */
  let dbp = null;
  function db() {
    if (dbp) return dbp;
    dbp = new Promise((resolve, reject) => {
      const req = indexedDB.open('teknik-ext-local', 1);
      req.onupgradeneeded = () => {
        const d = req.result;
        d.createObjectStore('conversations', { keyPath: 'id' });
        d.createObjectStore('messages', { keyPath: 'id', autoIncrement: true }).createIndex('conversation_id', 'conversation_id');
        d.createObjectStore('memories', { keyPath: 'id', autoIncrement: true });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return dbp;
  }
  const wrap = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
  async function tx(stores, mode, fn) {
    const d = await db();
    return new Promise((resolve, reject) => {
      const t = d.transaction(stores, mode); let out;
      Promise.resolve(fn(t)).then((v) => { out = v; }, reject);
      t.oncomplete = () => resolve(out); t.onerror = () => reject(t.error);
    });
  }
  const store = {
    convs: () => tx(['conversations'], 'readonly', (t) => wrap(t.objectStore('conversations').getAll())),
    conv: (id) => tx(['conversations'], 'readonly', (t) => wrap(t.objectStore('conversations').get(id))),
    putConv: (c) => tx(['conversations'], 'readwrite', (t) => wrap(t.objectStore('conversations').put(c))).then(() => c),
    msgs: (id) => tx(['messages'], 'readonly', (t) => wrap(t.objectStore('messages').index('conversation_id').getAll(id))).then((r) => r.sort((a, b) => a.id - b.id)),
    addMsg: (m) => tx(['messages'], 'readwrite', (t) => wrap(t.objectStore('messages').add(m))).then((id) => ({ ...m, id })),
    memories: () => tx(['memories'], 'readonly', (t) => wrap(t.objectStore('memories').getAll())),
    addMemory: (text) => tx(['memories'], 'readwrite', (t) => wrap(t.objectStore('memories').add({ text, created_at: nowIso() }))),
  };

  async function config() {
    const s = await chrome.storage.local.get('local');
    return s.local || null;
  }

  /* ---------- providers ---------- */
  function headersFor(p, json = true) {
    const h = {};
    if (json) h['content-type'] = 'application/json';
    if (p.kind === 'anthropic') {
      h['x-api-key'] = p.apiKey || ''; h['anthropic-version'] = '2023-06-01'; h['anthropic-dangerous-direct-browser-access'] = 'true';
    } else if (p.apiKey) h.authorization = `Bearer ${p.apiKey}`;
    return h;
  }
  async function call(p, path, init) {
    let res;
    try { res = await fetch(trim(p.baseUrl) + path, init); } catch (e) {
      if (e.name === 'AbortError') throw e;
      throw err(`Could not reach ${p.name || 'your AI provider'}. ${isLocalUrl(p.baseUrl) ? 'Is it running, and does it allow this extension? See Settings.' : 'Check the address and your connection.'}`, 0, 'provider_unreachable');
    }
    if (!res.ok) {
      let msg = `${p.name || 'Provider'} answered ${res.status}`;
      try { const t = await res.text(); try { const j = JSON.parse(t); const e = j.error || j; msg = (e && (e.message || (e.error && e.error.message))) || t || msg; } catch { if (t) msg = t.slice(0, 400); } } catch { /* ignore */ }
      if (res.status === 401 || res.status === 403) msg = `${p.name || 'Provider'} rejected the API key. ${msg}`;
      throw err(String(msg).slice(0, 600), res.status, 'provider_error');
    }
    return res;
  }
  async function listModels(p) {
    const j = await (await call(p, '/models', { headers: headersFor(p, false) })).json();
    const list = Array.isArray(j) ? j : (j.data || j.models || []);
    return list.map((m) => (typeof m === 'string' ? m : m.id || m.name)).filter(Boolean).sort();
  }
  async function* sse(res) {
    const reader = res.body.getReader(); const dec = new TextDecoder(); let buf = '';
    for (;;) {
      const { value, done } = await reader.read(); if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.search(/\r?\n\r?\n/)) >= 0) {
        const block = buf.slice(0, i); buf = buf.slice(i).replace(/^\r?\n\r?\n/, '');
        let event = 'message'; const data = [];
        for (const line of block.split(/\r?\n/)) { if (line.startsWith('event:')) event = line.slice(6).trim(); else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, '')); }
        if (data.length) yield { event, data: data.join('\n') };
      }
    }
  }
  function toOpenAI(system, messages) {
    const out = system ? [{ role: 'system', content: system }] : [];
    for (const m of messages) {
      if (m.role === 'user') out.push({ role: 'user', content: m.content });
      else if (m.role === 'assistant') {
        const msg = { role: 'assistant', content: typeof m.content === 'string' ? m.content : '' };
        if (m.tool_calls && m.tool_calls.length) msg.tool_calls = m.tool_calls.map((t) => ({ id: t.id, type: 'function', function: { name: t.name, arguments: JSON.stringify(t.arguments || {}) } }));
        out.push(msg);
      } else if (m.role === 'tool') out.push({ role: 'tool', tool_call_id: m.tool_call_id, content: String(m.content || '') });
    }
    return out;
  }
  function toAnthropic(messages) {
    const out = [];
    const push = (role, blocks) => { if (!blocks.length) return; const l = out[out.length - 1]; if (l && l.role === role) l.content.push(...blocks); else out.push({ role, content: blocks }); };
    const img = (url) => { const m = /^data:([^;,]+);base64,(.*)$/s.exec(url || ''); return m ? { type: 'image', source: { type: 'base64', media_type: m[1], data: m[2] } } : { type: 'image', source: { type: 'url', url } }; };
    for (const m of messages) {
      if (m.role === 'user') push('user', (typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content.map((p) => (p.type === 'image_url' ? img(p.image_url && p.image_url.url) : { type: 'text', text: p.text || '' }))).filter((b) => b.type !== 'text' || b.text));
      else if (m.role === 'assistant') {
        const b = []; if (m.content) b.push({ type: 'text', text: String(m.content) });
        for (const t of m.tool_calls || []) b.push({ type: 'tool_use', id: t.id, name: t.name, input: t.arguments || {} });
        push('assistant', b);
      } else if (m.role === 'tool') push('user', [{ type: 'tool_result', tool_use_id: m.tool_call_id, content: String(m.content || ''), is_error: m.ok === false }]);
    }
    return out;
  }
  async function* streamChat(p, { model, system, messages, tools, signal }) {
    if (p.kind === 'anthropic') {
      const body = { model, max_tokens: p.thinking ? 16000 : 8192, messages: toAnthropic(messages), stream: true };
      if (system) body.system = system;
      if (p.thinking) body.thinking = { type: 'enabled', budget_tokens: 6000 };
      if (tools.length) body.tools = tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters }));
      const res = await call(p, '/messages', { method: 'POST', headers: headersFor(p), body: JSON.stringify(body), signal });
      for await (const { event, data } of sse(res)) {
        let ev; try { ev = JSON.parse(data); } catch { continue; }
        const type = ev.type || event;
        if (type === 'error') throw err((ev.error && ev.error.message) || 'Anthropic error');
        if (type === 'content_block_start' && ev.content_block.type === 'tool_use') yield { type: 'tool', index: ev.index, id: ev.content_block.id, name: ev.content_block.name };
        else if (type === 'content_block_delta') {
          const d = ev.delta || {};
          if (d.type === 'text_delta') yield { type: 'text', text: d.text };
          else if (d.type === 'thinking_delta') yield { type: 'reasoning', text: d.thinking };
          else if (d.type === 'input_json_delta') yield { type: 'tool', index: ev.index, args: d.partial_json };
        } else if (type === 'message_stop') return;
      }
      return;
    }
    const body = { model, messages: toOpenAI(system, messages), stream: true };
    if (tools.length) body.tools = tools.map((t) => ({ type: 'function', function: t }));
    const res = await call(p, '/chat/completions', { method: 'POST', headers: headersFor(p), body: JSON.stringify(body), signal });
    for await (const { data } of sse(res)) {
      if (data === '[DONE]') return;
      let ev; try { ev = JSON.parse(data); } catch { continue; }
      if (ev.error) throw err(ev.error.message || 'model error');
      const d = ev.choices && ev.choices[0] && ev.choices[0].delta;
      if (!d) continue;
      const r = d.reasoning_content || d.reasoning;
      if (r) yield { type: 'reasoning', text: r };
      if (d.content) yield { type: 'text', text: d.content };
      for (const tc of d.tool_calls || []) yield { type: 'tool', index: tc.index ?? 0, id: tc.id, name: tc.function && tc.function.name, args: tc.function && tc.function.arguments };
    }
  }

  /* ---------- the /api surface the side panel uses ---------- */
  async function json(method, path, opts = {}) {
    const url = new URL(path, 'http://local');
    const p = url.pathname; let m;
    if (method === 'GET' && p === '/api/me') return { user: 'you', via: 'local' };
    if (method === 'GET' && p === '/api/status') {
      const c = await config();
      if (!c) return { local: true, nodes: [], models: [], provider: null };
      let ok = false; let error = null;
      try { await listModels(c); ok = true; } catch (e) { error = e.message; }
      return { local: true, nodes: [], provider: { name: c.name, ok, error }, models: [{ id: c.model, label: c.model, available: ok }] };
    }
    if (p === '/api/files' && method === 'POST') {
      const blob = opts.raw;
      const dataUrl = await new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = () => rej(r.error); r.readAsDataURL(blob); });
      return { id: crypto.randomUUID(), url: dataUrl, mime: blob.type, size: blob.size };
    }
    if (p === '/api/conversations' && method === 'GET') {
      return { data: (await store.convs()).sort((a, b) => b.updated_at.localeCompare(a.updated_at)).slice(0, Number(url.searchParams.get('limit')) || 50) };
    }
    if (p === '/api/conversations' && method === 'POST') {
      const c = { id: crypto.randomUUID(), title: null, model: null, source: (opts.body && opts.body.source) || 'chrome', mode: 'chat', created_at: nowIso(), updated_at: nowIso() };
      return store.putConv(c);
    }
    if ((m = p.match(/^\/api\/conversations\/([^/]+)$/)) && method === 'GET') {
      const c = await store.conv(m[1]);
      if (!c) throw err('conversation not found', 404);
      return { ...c, messages: await store.msgs(m[1]) };
    }
    throw err('That only works when connected to a Teknik Core.', 404);
  }

  async function buildSystem() {
    const mem = (await store.memories()).slice(-60);
    const lines = ['You are Teknik, a helpful AI assistant in a browser side panel. Answer directly and use markdown when it helps.', `Today is ${nowIso().slice(0, 10)}.`];
    if (mem.length) lines.push(`Things you remember about the user:\n${mem.map((x) => `- ${x.text}`).join('\n')}`);
    return lines.join('\n\n');
  }
  async function runTool(name, args) {
    if (name === 'remember') { const t = String(args.text || '').trim().slice(0, 1000); if (!t) return { ok: false, result: 'nothing to remember' }; await store.addMemory(t); return { ok: true, result: `Saved to memory: ${t}` }; }
    if (name === 'recall') {
      const words = String(args.query || '').toLowerCase().split(/\s+/).filter(Boolean);
      const hits = (await store.memories()).filter((x) => !words.length || words.some((w) => x.text.toLowerCase().includes(w)));
      return { ok: true, result: hits.length ? hits.slice(-20).map((x) => `- ${x.text}`).join('\n') : 'No matching memories.' };
    }
    return { ok: false, result: `Tool ${name} is not available here.` };
  }

  async function stream(path, body, onEvent, signal) {
    const m = path.match(/^\/api\/conversations\/([^/]+)\/messages$/);
    if (!m) throw err('not available', 404);
    const p = await config();
    if (!p) throw err('Set up your AI in Settings first.', 400);
    const conv = await store.conv(m[1]);
    if (!conv) throw err('conversation not found', 404);
    const model = p.model;
    await store.addMsg({ conversation_id: conv.id, role: 'user', content: body.content, created_at: nowIso() });
    if (!conv.title) { const t = textOf(body.content).replace(/\[Page context\][\s\S]*?\[\/Page context\]\s*/, '').replace(/\s+/g, ' ').trim() || 'New chat'; conv.title = t.length > 60 ? `${t.slice(0, 57)}...` : t; }
    conv.model = model; conv.updated_at = nowIso();
    await store.putConv(conv);
    const history = (await store.msgs(conv.id)).filter((x) => !(x.role === 'assistant' && x.partial && !x.content));
    const system = await buildSystem();
    let tools = p.tools === false ? [] : TOOLS;
    onEvent('start', { conversation_id: conv.id, model, via: p.name });
    for (let round = 0; round < 6; round++) {
      let text = ''; const calls = [];
      try {
        for await (const ev of streamChat(p, { model, system, messages: history, tools, signal })) {
          if (ev.type === 'text') { text += ev.text; onEvent('delta', { text: ev.text }); }
          else if (ev.type === 'reasoning') onEvent('reasoning', { text: ev.text });
          else if (ev.type === 'tool') {
            const c = calls[ev.index] || (calls[ev.index] = { id: null, name: '', args: '' });
            if (ev.id) c.id = ev.id; if (ev.name) c.name += ev.name; if (ev.args) c.args += ev.args;
          }
        }
      } catch (e) {
        if (e.name === 'AbortError') { await store.addMsg({ conversation_id: conv.id, role: 'assistant', content: text, partial: true, created_at: nowIso() }); throw e; }
        if (round === 0 && !text && tools.length && e.status >= 400 && e.status < 500 && /tool|function/i.test(e.message)) { tools = []; round--; continue; }
        throw e;
      }
      const toolCalls = calls.filter(Boolean).map((c, i) => { let a = {}; let bad = false; try { a = c.args ? JSON.parse(c.args) : {}; } catch { bad = true; } return { id: c.id || `call_${Date.now()}_${i}`, name: c.name, arguments: a, bad }; });
      const saved = await store.addMsg({ conversation_id: conv.id, role: 'assistant', content: text, tool_calls: toolCalls.length ? toolCalls.map(({ bad, ...t }) => t) : null, model, created_at: nowIso() });
      history.push(saved);
      if (!toolCalls.length) break;
      for (const c of toolCalls) {
        onEvent('tool_call', { call_id: c.id, name: c.name, arguments: c.arguments, needs_approval: false });
        const r = c.bad ? { ok: false, result: 'Your arguments were not valid JSON.' } : await runTool(c.name, c.arguments);
        onEvent('tool_result', { call_id: c.id, name: c.name, ok: r.ok, result: r.result });
        history.push(await store.addMsg({ conversation_id: conv.id, role: 'tool', content: r.result, tool_call_id: c.id, name: c.name, ok: r.ok, created_at: nowIso() }));
      }
    }
    conv.updated_at = nowIso(); await store.putConv(conv);
    onEvent('done', {});
  }

  return { PRESETS, json, stream, listModels, config, isLocalUrl };
})();

self.TeknikLocal = TeknikLocal;
