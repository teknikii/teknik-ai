// @teknik/local-core: "your own AI" with no Teknik Core. The part of the app's own-AI mode that does not care
// where things are kept: the same /api/* answers as a Core (conversations, projects, memories, settings), the
// turn loop over the user's own provider with the remember/recall tools, titles, export/import and the Teknik
// Cloud sync adapter. No dependencies and no imports: the storage, the settings and the provider layer are passed
// in, so it runs in browsers (IndexedDB + localStorage, app/js/backend-local.js) and in Node (files, the `teknik`
// command through packages/local-store).
//
// Keep this file the single source. The copy in app/js/local-core/ is synced by bin/sync-providers.sh and checked
// byte-for-byte by test/local-core.test.js.
//
// createLocalBackend({ store, config, streamChat, listModels, ApiError?, uuid?, now? })
//   store:  listConversations, getConversation, putConversation, deleteConversation, messages, addMessage,
//           allMessages, memories, addMemory, deleteMemory, listProjects, getProject, putProject, deleteProject
//           (all async; messages get a numeric id from addMessage, in order)
//   config: load() -> {providers:[{id, name, kind, baseUrl, apiKey, model, models, tools}], activeProvider,
//           settings:{instructions, default_model, tools}}, update(fn) (fn changes the loaded object; update saves)
//   streamChat, listModels: from packages/providers
// Returns { request(method, path, body), streamMessage(convId, body, {signal, onEvent}), status(), exportAll(),
//   importAll(data), runTool(name, args), memories(q), buildSystem(conv), forgetProbe(id) }.

export const VERSION = '1.0.0';
export const MAX_ROUNDS = 6;
export const TOOLS = [
  { name: 'remember', description: 'Save a lasting fact about the user or their preferences, to remember in future chats. Only when they share something worth keeping or ask you to remember.',
    parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } },
  { name: 'recall', description: 'Search saved long-term memories.',
    parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } },
];
export const EXPORT_FORMAT = 'teknik-local-export';

export class LocalApiError extends Error {
  constructor(message, status = 500, type = 'error') { super(message); this.name = 'ApiError'; this.status = status; this.type = type; }
}

export const nowIso = () => new Date().toISOString();
export function uuid() {
  const c = globalThis.crypto;
  if (c && c.randomUUID) return c.randomUUID();
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (ch) => { const r = Math.random() * 16 | 0; return (ch === 'x' ? r : (r & 3 | 8)).toString(16); });
}

export function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.filter((p) => p && p.type === 'text').map((p) => p.text).join(' ');
  return '';
}

export function titleFrom(content) {
  const t = textOf(content).replace(/\s+/g, ' ').trim();
  if (!t) return 'New chat';
  return t.length > 60 ? `${t.slice(0, 57).trimEnd()}...` : t;
}

/* ---------- model ids and providers (pure, on a loaded config) ---------- */
// Model ids in local mode are "<providerId>::<model>" so several providers can coexist.
export function modelId(providerId, model) { return `${providerId}::${model}`; }
export function parseModelId(id) {
  const i = String(id || '').indexOf('::');
  return i < 0 ? { providerId: null, model: id } : { providerId: id.slice(0, i), model: id.slice(i + 2) };
}
export function providerById(cfg, id) { return cfg.providers.find((p) => p.id === id) || null; }
export function activeProvider(cfg) { return providerById(cfg, cfg.activeProvider) || cfg.providers[0] || null; }
export function defaultModel(cfg) {
  if (cfg.settings.default_model) {
    const { providerId } = parseModelId(cfg.settings.default_model);
    if (providerById(cfg, providerId)) return cfg.settings.default_model;
  }
  const p = activeProvider(cfg);
  return p && p.model ? modelId(p.id, p.model) : null;
}

/* ---------- memories ---------- */
export function searchMemories(list, q) {
  const all = [...(list || [])].sort((a, b) => b.id - a.id);
  if (!q) return all;
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  return all.filter((m) => { const t = m.text.toLowerCase(); return words.some((w) => t.includes(w)); });
}

// The remember/recall tools over any store with memories() and addMemory(text).
export async function runMemoryTool(store, name, args) {
  args = args || {};
  if (name === 'remember') {
    const text = String(args.text || '').trim().slice(0, 1000);
    if (!text) return { ok: false, result: 'nothing to remember' };
    await store.addMemory(text);
    return { ok: true, result: `Saved to memory: ${text}` };
  }
  if (name === 'recall') {
    const found = searchMemories(await store.memories(), String(args.query || ''));
    return { ok: true, result: found.length ? found.slice(0, 20).map((x) => `- ${x.text}`).join('\n') : 'No matching memories.' };
  }
  return { ok: false, result: `Tool ${name} is not available here.` };
}

/* ---------- projects ---------- */
const TEXT_EXT = /\.(txt|md|markdown|csv|tsv|json|ya?ml|xml|html?|css|js|mjs|ts|tsx|jsx|py|rb|go|rs|java|c|h|cpp|cs|sh|sql|toml|ini|cfg|conf|log)$/i;
const PROJECT_BUDGET = 60000;

export function fileKind(f) {
  if (String(f.mime || '').startsWith('image/')) return 'image';
  if (String(f.mime || '').startsWith('text/') || /json|xml|yaml|javascript|markdown|csv/.test(f.mime || '') || TEXT_EXT.test(f.name || '')) return 'text';
  return 'other';
}

export function dataUrlText(url) {
  const m = String(url || '').match(/^data:[^;,]*(;base64)?,(.*)$/s);
  if (!m) return '';
  try {
    if (!m[1]) return decodeURIComponent(m[2]);
    const bin = atob(m[2]);
    return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
  } catch { return ''; }
}

const projectFiles = (p) => (p.files || []).map(({ text, ...f }) => ({ ...f, kind: f.kind || fileKind(f) }));

/* ---------- history sent to the model ---------- */
export function historyFor(messages) {
  // Keep images only in the last 4 user messages; drop tool calls that never got a result.
  const rows = messages.filter((m) => !(m.role === 'assistant' && m.partial && !textOf(m.content) && !(m.tool_calls || []).length));
  const userIdx = rows.map((m, i) => (m.role === 'user' ? i : -1)).filter((i) => i >= 0);
  const keep = new Set(userIdx.slice(-4));
  const answered = new Set(rows.filter((m) => m.role === 'tool').map((m) => m.tool_call_id));
  return rows.map((m, i) => {
    if (m.role === 'user' && Array.isArray(m.content) && !keep.has(i)) return { ...m, content: m.content.map((p) => (p.type === 'image_url' ? { type: 'text', text: '[earlier image]' } : p)) };
    if (m.role === 'assistant' && m.tool_calls) { const tc = m.tool_calls.filter((t) => answered.has(t.id)); return { ...m, tool_calls: tc.length ? tc : null }; }
    return m;
  });
}

const abortError = () => {
  if (typeof DOMException === 'function') return new DOMException('Aborted', 'AbortError');
  return Object.assign(new Error('Aborted'), { name: 'AbortError' });
};

/* ---------- the backend ---------- */
export function createLocalBackend({ store, config, streamChat, listModels, ApiError = LocalApiError, uuid: newId = uuid, now = nowIso }) {
  const cfgs = config;
  const notFound = (what) => new ApiError(`${what} not found`, 404, 'not_found');

  /* status / models */
  const reach = new Map(); // providerId -> {ok, at, error}

  async function probe(p) {
    const prev = reach.get(p.id);
    if (prev && Date.now() - prev.at < 60000) return prev;
    let r;
    try {
      const models = await listModels(p, AbortSignal.timeout ? AbortSignal.timeout(8000) : undefined);
      cfgs.update((c) => { const x = providerById(c, p.id); if (x) x.models = models.slice(0, 500); });
      r = { ok: true, at: Date.now() };
    } catch (e) { r = { ok: false, at: Date.now(), error: e.message }; }
    reach.set(p.id, r);
    return r;
  }

  async function status() {
    let cfg = cfgs.load();
    await Promise.all(cfg.providers.map((p) => probe(p)));
    cfg = cfgs.load();
    const models = [];
    for (const p of cfg.providers) {
      const r = reach.get(p.id) || { ok: false };
      const names = new Set([...(p.models || [])]);
      if (p.model) names.add(p.model);
      for (const m of names) models.push({ id: modelId(p.id, m), label: `${m}`, group: p.name, available: r.ok || !!p.model, provider: p.id });
    }
    const active = activeProvider(cfg);
    return {
      local: true, version: 'local',
      providers: cfg.providers.map((p) => ({ id: p.id, name: p.name, kind: p.kind, ok: !!(reach.get(p.id) || {}).ok, error: (reach.get(p.id) || {}).error })),
      active: active ? active.id : null,
      nodes: [], models, default_model: defaultModel(cfg),
      features: { voice_in: false, voice_out: false, images: false, pc_tools: false, web_search: false },
    };
  }

  function forgetProbe(id) { if (id) reach.delete(id); else reach.clear(); }

  /* conversations */
  async function listConversations(q) {
    let all = await store.listConversations();
    if (q) {
      const needle = q.toLowerCase();
      const msgs = await store.allMessages();
      const hit = new Set(msgs.filter((m) => (m.role === 'user' || m.role === 'assistant') && textOf(m.content).toLowerCase().includes(needle)).map((m) => m.conversation_id));
      all = all.filter((c) => (c.title || '').toLowerCase().includes(needle) || hit.has(c.id));
    }
    return all.sort((a, b) => (b.updated_at || '').localeCompare(a.updated_at || ''));
  }

  async function createConversation(body) {
    const cfg = cfgs.load();
    let projectId = null;
    if (body.project_id) { if (!(await store.getProject(body.project_id))) throw notFound('project'); projectId = body.project_id; }
    const c = { id: newId(), title: body.title || null, model: body.model || defaultModel(cfg), system_prompt: body.system_prompt || null,
      source: 'local', mode: 'chat', tools: ['remember', 'recall'], project_id: projectId, created_at: now(), updated_at: now() };
    if (projectId) { const p = await store.getProject(projectId); p.updated_at = now(); await store.putProject(p); }
    return store.putConversation(c);
  }

  async function getConversation(id) {
    const c = await store.getConversation(id);
    if (!c) throw notFound('conversation');
    return { ...c, messages: await store.messages(id) };
  }

  async function patchConversation(id, b) {
    const c = await store.getConversation(id);
    if (!c) throw notFound('conversation');
    if (typeof b.title === 'string') c.title = b.title.slice(0, 200);
    if (typeof b.model === 'string' && b.model) c.model = b.model;
    if ('system_prompt' in b) c.system_prompt = b.system_prompt || null;
    if ('project_id' in b) {
      if (b.project_id && !(await store.getProject(b.project_id))) throw notFound('project');
      c.project_id = b.project_id || null;
    }
    c.updated_at = now();
    return store.putConversation(c);
  }

  /* projects */
  async function projectSummaries() {
    const [projects, convs] = await Promise.all([store.listProjects(), store.listConversations()]);
    return projects.map((p) => ({ id: p.id, name: p.name, instructions: p.instructions, created_at: p.created_at, updated_at: p.updated_at,
      chat_count: convs.filter((c) => c.project_id === p.id).length, file_count: (p.files || []).length }))
      .sort((a, b) => (b.updated_at || '').localeCompare(a.updated_at || ''));
  }

  async function getProject(id) {
    const p = await store.getProject(id);
    if (!p) throw notFound('project');
    const convs = (await store.listConversations()).filter((c) => c.project_id === id)
      .sort((a, b) => (b.updated_at || '').localeCompare(a.updated_at || ''));
    return { ...p, files: projectFiles(p), conversations: convs };
  }

  async function projectContext(id) {
    const p = id && await store.getProject(id);
    if (!p) return '';
    const lines = [`This chat is part of the project "${p.name}".`];
    if ((p.instructions || '').trim()) lines.push(`Project instructions:\n${p.instructions.trim()}`);
    let budget = PROJECT_BUDGET; const images = []; const skipped = [];
    for (const f of p.files || []) {
      const kind = f.kind || fileKind(f);
      if (kind === 'image') { images.push(f.name); continue; }
      if (kind !== 'text' || !f.text || budget <= 200) { skipped.push(f.name); continue; }
      let body = f.text.slice(0, Math.min(30000, budget));
      if (body.length < f.text.length) body += `\n[file truncated, ${f.text.length - body.length} more characters not shown]`;
      budget -= body.length;
      lines.push(`<project_file name="${f.name.replace(/"/g, "'")}">\n${body}\n</project_file>`);
    }
    if (images.length) lines.push(`Project images the user can attach to a message: ${images.join(', ')}.`);
    if (skipped.length) lines.push(`Project files not shown here (too large or not text): ${skipped.join(', ')}.`);
    return lines.join('\n\n');
  }

  /* settings + memories */
  function getSettings() {
    const cfg = cfgs.load();
    return { instructions: cfg.settings.instructions || '', default_model: defaultModel(cfg), tools: cfg.settings.tools !== false, auto_approve: [] };
  }

  function patchSettings(b) {
    cfgs.update((c) => {
      if (typeof b.instructions === 'string') c.settings.instructions = b.instructions.slice(0, 8000);
      if (typeof b.default_model === 'string') {
        c.settings.default_model = b.default_model;
        const { providerId } = parseModelId(b.default_model);
        if (providerById(c, providerId)) c.activeProvider = providerId;
      }
      if (typeof b.tools === 'boolean') c.settings.tools = b.tools;
    });
    return getSettings();
  }

  async function memories(q) { return searchMemories(await store.memories(), q); }

  /* export / import */
  async function exportAll() {
    const conversations = [];
    for (const c of await store.listConversations()) conversations.push({ ...c, messages: await store.messages(c.id) });
    const cfg = cfgs.load();
    return { format: EXPORT_FORMAT, version: 1, exported_at: now(), conversations, memories: await store.memories(), projects: await store.listProjects(), settings: { instructions: cfg.settings.instructions } };
  }

  async function importAll(data) {
    if (!data || data.format !== EXPORT_FORMAT || !Array.isArray(data.conversations)) throw new Error('This is not a Teknik export file.');
    let convs = 0; let mems = 0;
    for (const c of data.conversations) {
      if (!c || !c.id) continue;
      const { messages = [], ...conv } = c;
      await store.deleteConversation(conv.id);
      await store.putConversation({ ...conv, source: conv.source || 'local' });
      for (const m of messages) { const { id, ...rest } = m; await store.addMessage({ ...rest, conversation_id: conv.id }); }
      convs++;
    }
    for (const pr of Array.isArray(data.projects) ? data.projects : []) if (pr && pr.id && pr.name) await store.putProject({ files: [], instructions: '', ...pr });
    const have = new Set((await store.memories()).map((m) => m.text));
    for (const m of data.memories || []) if (m && m.text && !have.has(m.text)) { await store.addMemory(m.text); mems++; }
    if (data.settings && typeof data.settings.instructions === 'string' && !cfgs.load().settings.instructions) patchSettings({ instructions: data.settings.instructions });
    return { conversations: convs, memories: mems };
  }

  /* router */
  async function request(method, path, body) {
    const url = new URL(path, 'http://local');
    const p = url.pathname;
    let m;
    try {
      if (method === 'GET' && p === '/api/me') return { user: { name: 'You' }, via: 'local' };
      if (method === 'GET' && p === '/api/status') return status();
      if (p === '/api/settings') return method === 'GET' ? getSettings() : patchSettings(body || {});
      if (p === '/api/conversations') {
        if (method === 'GET') {
          let data = await listConversations(url.searchParams.get('q') || '');
          const pf = url.searchParams.get('project_id');
          if (pf === 'none') data = data.filter((c) => !c.project_id); else if (pf) data = data.filter((c) => c.project_id === pf);
          return { data };
        }
        if (method === 'POST') return createConversation(body || {});
      }
      if ((m = p.match(/^\/api\/conversations\/([^/]+)$/))) {
        if (method === 'GET') return getConversation(m[1]);
        if (method === 'PATCH') return patchConversation(m[1], body || {});
        if (method === 'DELETE') { await store.deleteConversation(m[1]); return { deleted: true, id: m[1] }; }
      }
      if (p === '/api/memories') {
        if (method === 'GET') return { data: await memories(url.searchParams.get('q') || '') };
        if (method === 'POST') {
          const text = String((body && body.text) || '').trim().slice(0, 1000);
          if (!text) throw new ApiError('text required', 400, 'invalid_request');
          return store.addMemory(text);
        }
      }
      if ((m = p.match(/^\/api\/memories\/(\d+)$/)) && method === 'DELETE') { await store.deleteMemory(Number(m[1])); return { deleted: true }; }
      if ((m = p.match(/^\/api\/memories\/(\d+)$/)) && method === 'PATCH') {
        const text = String((body && body.text) || '').trim().slice(0, 1000);
        if (!text) throw new ApiError('text required', 400, 'invalid_request');
        await store.deleteMemory(Number(m[1])); return store.addMemory(text);
      }
      if (p === '/api/projects') {
        if (method === 'GET') return { data: await projectSummaries() };
        if (method === 'POST') {
          const name = String((body && body.name) || '').trim().slice(0, 80);
          if (!name) throw new ApiError('name required', 400, 'invalid_request');
          const pr = { id: newId(), name, instructions: String((body && body.instructions) || '').slice(0, 20000), files: [], created_at: now(), updated_at: now() };
          await store.putProject(pr);
          return { ...pr, files: [], conversations: [] };
        }
      }
      if ((m = p.match(/^\/api\/projects\/([^/]+)$/))) {
        if (method === 'GET') return getProject(m[1]);
        const pr = await store.getProject(m[1]);
        if (!pr) throw notFound('project');
        if (method === 'PATCH') {
          if (body && 'name' in body) { const n = String(body.name || '').trim().slice(0, 80); if (!n) throw new ApiError('name required', 400, 'invalid_request'); pr.name = n; }
          if (body && 'instructions' in body) pr.instructions = String(body.instructions || '').slice(0, 20000);
          pr.updated_at = now();
          await store.putProject(pr);
          const { files, ...rest } = pr; return rest;
        }
        if (method === 'DELETE') {
          for (const c of (await store.listConversations()).filter((x) => x.project_id === pr.id)) { c.project_id = null; await store.putConversation(c); }
          await store.deleteProject(pr.id);
          return { deleted: true, id: pr.id };
        }
      }
      if ((m = p.match(/^\/api\/projects\/([^/]+)\/files$/)) && method === 'POST') {
        const pr = await store.getProject(m[1]);
        if (!pr) throw notFound('project');
        const f = body && body.file;
        if (!f || !f.id || !f.url) throw new ApiError('file not found', 404, 'not_found');
        const kind = fileKind(f);
        const entry = { id: f.id, name: f.name || 'file', mime: f.mime || '', size: f.size || 0, url: f.url, kind, added_at: now() };
        if (kind === 'text') entry.text = dataUrlText(f.url).slice(0, 200000);
        pr.files = [...(pr.files || []).filter((x) => x.id !== f.id), entry];
        pr.updated_at = now();
        await store.putProject(pr);
        return { files: projectFiles(pr) };
      }
      if ((m = p.match(/^\/api\/projects\/([^/]+)\/files\/([^/]+)$/)) && method === 'DELETE') {
        const pr = await store.getProject(m[1]);
        if (!pr) throw notFound('project');
        const before = (pr.files || []).length;
        pr.files = (pr.files || []).filter((x) => x.id !== m[2]);
        if (pr.files.length === before) throw new ApiError('file not in this project', 404, 'not_found');
        await store.putProject(pr);
        return { files: projectFiles(pr) };
      }
    } catch (e) {
      if (e instanceof ApiError) throw e;
      throw new ApiError(e.message || 'Local storage error', 500, 'local_error');
    }
    throw new ApiError('That is only available when connected to a Teknik Core.', 404, 'not_available_locally');
  }

  /* the turn loop */
  async function buildSystem(conv) {
    const cfg = cfgs.load();
    const lines = [
      'You are Teknik, a helpful AI assistant. Answer directly and use markdown when it helps.',
      `Today is ${new Date().toISOString().slice(0, 10)}.`,
    ];
    if (cfg.settings.instructions) lines.push(`The user's instructions:\n${cfg.settings.instructions}`);
    const mem = (await store.memories()).slice(-60);
    if (mem.length) lines.push(`Things you remember about the user:\n${mem.map((x) => `- ${x.text}`).join('\n')}`);
    if (conv.project_id) { const pc = await projectContext(conv.project_id); if (pc) lines.push(pc); }
    if (conv.system_prompt) lines.push(conv.system_prompt);
    return lines.join('\n\n');
  }

  const runTool = (name, args) => runMemoryTool(store, name, args);

  async function streamMessage(convId, body, { signal, onEvent }) {
    const conv = await store.getConversation(convId);
    if (!conv) throw notFound('conversation');
    const cfg = cfgs.load();
    const modelRef = body.model || conv.model || defaultModel(cfg);
    const { providerId, model } = parseModelId(modelRef);
    const provider = providerById(cfg, providerId) || activeProvider(cfg);
    if (!provider) throw new ApiError('Add an AI provider in Settings first.', 400, 'no_provider');
    const modelName = (providerId && providerById(cfg, providerId)) ? model : (provider.model || model);
    if (!modelName) throw new ApiError(`Pick a model for ${provider.name} in Settings.`, 400, 'no_model');

    const userMsg = await store.addMessage({ conversation_id: convId, role: 'user', content: body.content, created_at: now() });
    if (!conv.title) conv.title = titleFrom(body.content);
    conv.model = modelId(provider.id, modelName);
    conv.updated_at = now();
    await store.putConversation(conv);

    let tools = cfg.settings.tools !== false && provider.tools !== false ? TOOLS : [];
    const system = await buildSystem(conv);
    const history = historyFor(await store.messages(convId));
    let started = false; let last = null;

    for (let round = 0; round < MAX_ROUNDS; round++) {
      let text = ''; let reasoning = ''; let usage = null; const toolCalls = []; let streamError = null;
      let gen;
      try {
        gen = streamChat(provider, { model: modelName, system, messages: history, tools, signal });
        const first = await gen.next();
        if (!started) { started = true; onEvent('start', { conversation_id: convId, user_message_id: userMsg.id, model: modelName, via: provider.name }); }
        const handle = (ev) => {
          if (ev.type === 'text') { text += ev.text; onEvent('delta', { text: ev.text }); }
          else if (ev.type === 'reasoning') { reasoning += ev.text; onEvent('reasoning', { text: ev.text }); }
          else if (ev.type === 'usage') usage = ev.usage;
          else if (ev.type === 'tool_call') toolCalls.push(ev);
          else if (ev.type === 'error') streamError = ev.message;
          else if (ev.type === 'done' && ev.toolsDropped) tools = [];
        };
        if (!first.done) handle(first.value);
        for (let r = await gen.next(); !r.done; r = await gen.next()) handle(r.value);
        if (streamError) throw Object.assign(new Error(streamError), { status: 502, type: 'provider_error' });
      } catch (e) {
        if (e.name === 'AbortError') {
          await store.addMessage({ conversation_id: convId, role: 'assistant', content: text, reasoning: reasoning || null, model: modelName, partial: true, created_at: now() });
          throw e;
        }
        if (!started) throw new ApiError(e.message, e.status || 502, e.type || 'provider_error');
        const saved = await store.addMessage({ conversation_id: convId, role: 'assistant', content: text, reasoning: reasoning || null, model: modelName, partial: true, created_at: now() });
        onEvent('error', { message: e.message, message_id: saved.id });
        return;
      }

      const stored = toolCalls.length ? toolCalls.map(({ id, name, arguments: a }) => ({ id, name, arguments: a })) : null;
      const saved = await store.addMessage({ conversation_id: convId, role: 'assistant', content: text, reasoning: reasoning || null, tool_calls: stored, model: modelName, usage, partial: false, created_at: now() });
      history.push(saved);
      last = { message_id: saved.id, content: text, reasoning: reasoning || null, usage, partial: false, model: modelName, via: provider.name };
      if (!stored) break;

      for (const call of toolCalls) {
        onEvent('tool_call', { call_id: call.id, name: call.name, arguments: call.arguments, needs_approval: false });
        const result = call.bad
          ? { ok: false, result: `Your arguments were not valid JSON: ${String(call.raw).slice(0, 200)}` }
          : await runTool(call.name, call.arguments);
        onEvent('tool_result', { call_id: call.id, name: call.name, ok: result.ok, result: result.result });
        const toolMsg = await store.addMessage({ conversation_id: convId, role: 'tool', content: result.result, tool_call_id: call.id, name: call.name, ok: result.ok, created_at: now() });
        history.push(toolMsg);
      }
      if (signal && signal.aborted) throw abortError();
    }
    conv.updated_at = now();
    await store.putConversation(conv);
    onEvent('done', last);
  }

  return { request, streamMessage, status, exportAll, importAll, runTool, memories, buildSystem, forgetProbe, getSettings, patchSettings };
}

/* ---------- Teknik Cloud sync adapter (packages/cloud-client sync()) ---------- */
// What own-AI mode syncs (docs/contracts.md 24.3): conversations/<id> (with messages), projects/<id>,
// memories/<sha256("memory:"+text)[:32]>, settings/app, settings/providers.
// providers: {get() -> {activeProvider, providers}, set(data)} lets the host decide how the provider list is kept:
// the browser merges it into its own list (app/js/cloud-sync.js); the terminal keeps the synced item as it came,
// because its providers are its profiles. sha256Hex comes from packages/cloud-client.
export function makeSyncAdapter({ store, config, sha256Hex, providers }) {
  const memId = async (text) => (await sha256Hex(`memory:${text}`)).slice(0, 32);
  return {
    async list() {
      const out = [];
      for (const conv of await store.listConversations()) {
        const msgs = (await store.messages(conv.id)).map(({ id, conversation_id, ...m }) => m);
        out.push({ collection: 'conversations', id: conv.id, data: { ...conv, messages: msgs }, updated_at: conv.updated_at || conv.created_at });
      }
      for (const p of await store.listProjects()) out.push({ collection: 'projects', id: p.id, data: p, updated_at: p.updated_at || p.created_at });
      const seen = new Set();
      for (const m of await store.memories()) {
        if (seen.has(m.text)) continue; seen.add(m.text);
        out.push({ collection: 'memories', id: await memId(m.text), data: { text: m.text, created_at: m.created_at }, updated_at: m.created_at });
      }
      const cfg = config.load();
      out.push({ collection: 'settings', id: 'app', data: { instructions: cfg.settings.instructions || '', default_model: cfg.settings.default_model || null, tools: cfg.settings.tools !== false } });
      const pv = providers && await providers.get();
      if (pv) out.push({ collection: 'settings', id: 'providers', data: pv });
      return out;
    },
    async apply(collection, id, data) {
      if (collection === 'conversations') {
        await store.deleteConversation(id);
        if (!data) return;
        const { messages = [], ...conv } = data;
        await store.putConversation({ ...conv, id });
        for (const m of messages) await store.addMessage({ ...m, conversation_id: id });
      } else if (collection === 'projects') {
        if (!data) await store.deleteProject(id); else await store.putProject({ ...data, id });
      } else if (collection === 'memories') {
        const all = await store.memories();
        const same = [];
        for (const m of all) if ((await memId(m.text)) === id) same.push(m);
        if (!data) { for (const m of same) await store.deleteMemory(m.id); return; }
        // The created time goes along where the store keeps it (the file store), so the item does not change here.
        if (!same.length) await store.addMemory(data.text, data.created_at);
      } else if (collection === 'settings' && id === 'app' && data) {
        config.update((c) => {
          // Keep this device's default model when the synced one points at a provider with no key here.
          const usable = (ref) => { const p = ref && providerById(c, parseModelId(ref).providerId); return !!(p && p.apiKey); };
          const keepModel = c.settings.default_model && usable(c.settings.default_model) && !usable(data.default_model);
          c.settings = { ...c.settings, ...data, ...(keepModel ? { default_model: c.settings.default_model } : {}) };
        });
      } else if (collection === 'settings' && id === 'providers' && providers) {
        await providers.set(data);
      }
    },
  };
}
