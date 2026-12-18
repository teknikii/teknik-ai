// "Your own AI" mode for the extension: answers the same /api/* paths as a Teknik Core, but inside
// the extension. History in IndexedDB, the provider config in chrome.storage.local, and model calls
// go straight to the user's provider (OpenAI-compatible or Anthropic). Nothing touches a Teknik server.
'use strict';

const TeknikLocal = (() => {
  // The one shared provider layer (packages/providers, synced into lib/providers by bin/sync-providers.sh).
  let modp = null;
  const P = () => modp || (modp = import(chrome.runtime.getURL('lib/providers/index.js')));
  const EXT_HELP = {
    ollama: 'Ollama blocks extensions by default. Start it with OLLAMA_ORIGINS="chrome-extension://*" (add other sites with commas).',
    llamacpp: 'Works out of the box unless you limited --cors-origins (llama-server) or security.cors.allowedOrigins (llama-swap).',
    lmstudio: 'Turn on Enable CORS in the server settings, or run: lms server start --cors.',
  };
  async function presets() {
    const { PRESETS } = await P();
    return PRESETS.map((x) => ({ ...x, help: EXT_HELP[x.id] || (x.help ? x.help.replace(/\{ORIGIN\}/g, 'chrome-extension://*') : x.help) }));
  }
  const TOOLS = [
    { name: 'remember', description: 'Save a lasting fact about the user or their preferences, to remember in future chats. Only when they share something worth keeping or ask you to remember.',
      parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } },
    { name: 'recall', description: 'Search saved long-term memories.',
      parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } },
  ];
  const err = (message, status = 0, type = 'error') => Object.assign(new Error(message), { status, type });
  const nowIso = () => new Date().toISOString();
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

  /* ---------- providers (shared package) ---------- */
  async function listModels(p) { return (await P()).listModels(p); }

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
      let text = ''; const toolCalls = []; let streamError = null;
      const { streamChat } = await P();
      try {
        for await (const ev of streamChat(p, { model, system, messages: history, tools, signal })) {
          if (ev.type === 'text') { text += ev.text; onEvent('delta', { text: ev.text }); }
          else if (ev.type === 'reasoning') onEvent('reasoning', { text: ev.text });
          else if (ev.type === 'tool_call') toolCalls.push(ev);
          else if (ev.type === 'error') streamError = ev.message;
          else if (ev.type === 'done' && ev.toolsDropped) tools = [];
        }
        if (streamError) throw err(streamError, 502, 'provider_error');
      } catch (e) {
        if (e.name === 'AbortError') { await store.addMsg({ conversation_id: conv.id, role: 'assistant', content: text, partial: true, created_at: nowIso() }); throw e; }
        throw e;
      }
      const saved = await store.addMsg({ conversation_id: conv.id, role: 'assistant', content: text, tool_calls: toolCalls.length ? toolCalls.map(({ id, name, arguments: a }) => ({ id, name, arguments: a })) : null, model, created_at: nowIso() });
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

  return { presets, json, stream, listModels, config, isLocalUrl };
})();

self.TeknikLocal = TeknikLocal;
