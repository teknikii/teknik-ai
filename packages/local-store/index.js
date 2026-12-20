'use strict';
// @teknik/local-store: own-AI history, memories, projects and settings in files, for the `teknik` command and the
// OpenCode plugin in local mode. The Node twin of the app's IndexedDB store (app/js/local/store.js): same methods,
// same records, so packages/local-core runs on either. No dependencies; Node 18+.
//
// Folder (docs/contracts.md section 30, "Data folder"): <TEKNIK_HOME>/local/ (default ~/.local/share/teknik/local,
// %LOCALAPPDATA%\Teknik\local on Windows), or the dir given.
//   index.json                 {version, next_message_id, conversations:[conversation without messages]}
//   conversations/<file>.json  {version, conversation, messages:[...]}  (<file> is the id, or a hash for odd ids)
//   memories.json              {version, next_id, data:[{id, text, created_at}]}
//   projects.json              {version, data:[project with files]}
//   settings.json              {version, settings:{instructions, default_model, tools}, providers_item?}
// Every write is atomic (temp file + rename). Writers in several processes (the `teknik` command and OpenCode) take
// a short lock (a .lock folder) around each change; readers always read the files again, so nothing is cached.
//
// createStore(options) is the OpenCode plugin's store adapter (packages/opencode-plugin/README.md, lib.js loadStore):
// linkConversation, getConversation, importMessages, getSettings, listMemories, runTool, listConversations.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { pathToFileURL } = require('url');

const VERSION = '1.0.0';
const SAFE_FILE = /^[A-Za-z0-9_-]{1,128}$/;
const EXT = /^[\w.:\-]{1,200}$/;
const ROLES = new Set(['user', 'assistant', 'tool']);
const MAX_IMPORT = 200;
const MAX_TEXT = 200000;
const LOCK_STALE_MS = 10000;
const LOCK_WAIT_MS = 5000;

function defaultDir(env = process.env) {
  const home = os.homedir();
  const data = env.TEKNIK_HOME || (process.platform === 'win32'
    ? path.join(env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'Teknik')
    : path.join(home, '.local', 'share', 'teknik'));
  return path.join(data, 'local');
}

function writeAtomic(file, text, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}.tmp`;
  try {
    fs.writeFileSync(tmp, text, { mode });
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* already gone */ }
    throw e;
  }
}

function readJson(file, fallback) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return fallback(); throw e; }
  try { return JSON.parse(text); } catch {
    throw new Error(`${file} is damaged (not valid JSON). Move it away to start that part fresh, or restore it from a backup.`);
  }
}

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const now = () => new Date().toISOString();
const clone = (v) => (v === undefined ? v : JSON.parse(JSON.stringify(v)));

class FileStore {
  constructor(dir) {
    this.dir = path.resolve(dir || defaultDir());
    this.p = {
      index: path.join(this.dir, 'index.json'),
      convs: path.join(this.dir, 'conversations'),
      memories: path.join(this.dir, 'memories.json'),
      projects: path.join(this.dir, 'projects.json'),
      settings: path.join(this.dir, 'settings.json'),
      lock: path.join(this.dir, '.lock'),
    };
  }

  // ---- files and the lock ----
  locked(fn) {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const start = Date.now();
    for (;;) {
      try { fs.mkdirSync(this.p.lock); break; } catch (e) {
        if (e.code !== 'EEXIST') throw e;
        let age = 0; try { age = Date.now() - fs.statSync(this.p.lock).mtimeMs; } catch { continue; }
        if (age > LOCK_STALE_MS) { try { fs.rmdirSync(this.p.lock); } catch { /* someone else did */ } continue; }
        if (Date.now() - start > LOCK_WAIT_MS) throw new Error(`The own-AI store at ${this.dir} is busy (${this.p.lock}). If nothing else is using it, delete that folder.`);
        sleepSync(15);
      }
    }
    try { return fn(); } finally { try { fs.rmdirSync(this.p.lock); } catch { /* gone */ } }
  }

  readIndex() {
    const ix = readJson(this.p.index, () => ({ version: 1, next_message_id: 1, conversations: [] }));
    if (!Array.isArray(ix.conversations)) ix.conversations = [];
    if (!Number.isFinite(ix.next_message_id)) ix.next_message_id = 1;
    return ix;
  }
  writeIndex(ix) { writeAtomic(this.p.index, JSON.stringify(ix) + '\n'); }

  convFile(id) {
    const s = String(id);
    const name = SAFE_FILE.test(s) ? s : `h-${crypto.createHash('sha256').update(s).digest('hex').slice(0, 40)}`;
    return path.join(this.p.convs, `${name}.json`);
  }
  readConv(id) {
    const f = readJson(this.convFile(id), () => null);
    if (!f || !f.conversation || f.conversation.id !== id) return null;
    if (!Array.isArray(f.messages)) f.messages = [];
    return f;
  }
  writeConv(f) { writeAtomic(this.convFile(f.conversation.id), JSON.stringify({ version: 1, conversation: f.conversation, messages: f.messages }) + '\n'); }

  readMemories() {
    const m = readJson(this.p.memories, () => ({ version: 1, next_id: 1, data: [] }));
    if (!Array.isArray(m.data)) m.data = [];
    if (!Number.isFinite(m.next_id)) m.next_id = m.data.reduce((a, x) => Math.max(a, x.id || 0), 0) + 1;
    return m;
  }
  readProjects() {
    const p = readJson(this.p.projects, () => ({ version: 1, data: [] }));
    if (!Array.isArray(p.data)) p.data = [];
    return p;
  }

  // ---- the store interface of app/js/local/store.js ----
  async listConversations() { return clone(this.readIndex().conversations); }
  async getConversation(id) { const f = this.readConv(String(id)); return f ? clone(f.conversation) : undefined; }
  async putConversation(c) {
    if (!c || typeof c.id !== 'string' || !c.id) throw new Error('a conversation needs an id');
    const conv = clone(c);
    this.locked(() => {
      const f = this.readConv(conv.id) || { conversation: conv, messages: [] };
      f.conversation = conv;
      this.writeConv(f);
      const ix = this.readIndex();
      const i = ix.conversations.findIndex((x) => x.id === conv.id);
      if (i >= 0) ix.conversations[i] = conv; else ix.conversations.push(conv);
      this.writeIndex(ix);
    });
    return c;
  }
  async deleteConversation(id) {
    this.locked(() => {
      try { fs.unlinkSync(this.convFile(String(id))); } catch (e) { if (e.code !== 'ENOENT') throw e; }
      const ix = this.readIndex();
      const n = ix.conversations.length;
      ix.conversations = ix.conversations.filter((x) => x.id !== id);
      if (ix.conversations.length !== n) this.writeIndex(ix);
    });
  }
  async messages(convId) {
    const f = this.readConv(String(convId));
    return f ? clone(f.messages).sort((a, b) => a.id - b.id) : [];
  }
  // Like IndexedDB's autoIncrement: ids are unique across conversations and only grow.
  addMessageSync(m) {
    const convId = m.conversation_id;
    const f = this.readConv(String(convId));
    if (!f) throw new Error(`conversation ${convId} not found`);
    const ix = this.readIndex();
    const id = ix.next_message_id++;
    const row = { ...clone(m), id };
    f.messages.push(row);
    this.writeConv(f);
    this.writeIndex(ix);
    return row;
  }
  async addMessage(m) { const row = this.locked(() => this.addMessageSync(m)); return { ...m, id: row.id }; }
  async putMessage(m) {
    this.locked(() => {
      const f = this.readConv(String(m.conversation_id));
      if (!f) throw new Error(`conversation ${m.conversation_id} not found`);
      const i = f.messages.findIndex((x) => x.id === m.id);
      if (i >= 0) f.messages[i] = clone(m); else f.messages.push(clone(m));
      this.writeConv(f);
    });
    return m;
  }
  async allMessages() {
    const out = [];
    for (const c of this.readIndex().conversations) { const f = this.readConv(c.id); if (f) out.push(...f.messages); }
    return out;
  }
  async memories() { return clone(this.readMemories().data); }
  // createdAt: kept when a memory comes from another device (sync), so it reads the same everywhere.
  async addMemory(text, createdAt) {
    return this.locked(() => {
      const mem = this.readMemories();
      const m = { text, created_at: typeof createdAt === 'string' && createdAt ? createdAt : now(), id: mem.next_id++ };
      mem.data.push(m);
      writeAtomic(this.p.memories, JSON.stringify(mem) + '\n');
      return { ...m };
    });
  }
  async deleteMemory(id) {
    this.locked(() => {
      const mem = this.readMemories();
      mem.data = mem.data.filter((m) => m.id !== id);
      writeAtomic(this.p.memories, JSON.stringify(mem) + '\n');
    });
  }
  async listProjects() { return clone(this.readProjects().data); }
  async getProject(id) { return clone(this.readProjects().data.find((p) => p.id === id)); }
  async putProject(p) {
    this.locked(() => {
      const pr = this.readProjects();
      const i = pr.data.findIndex((x) => x.id === p.id);
      if (i >= 0) pr.data[i] = clone(p); else pr.data.push(clone(p));
      writeAtomic(this.p.projects, JSON.stringify(pr) + '\n');
    });
    return p;
  }
  async deleteProject(id) {
    this.locked(() => {
      const pr = this.readProjects();
      pr.data = pr.data.filter((x) => x.id !== id);
      writeAtomic(this.p.projects, JSON.stringify(pr) + '\n');
    });
  }
  async clearAll() {
    this.locked(() => {
      fs.rmSync(this.p.convs, { recursive: true, force: true });
      for (const f of [this.p.index, this.p.memories, this.p.projects]) { try { fs.unlinkSync(f); } catch { /* none */ } }
    });
  }

  // ---- settings.json (instructions, default model, tools; and the synced provider list kept as it came) ----
  readSettingsFile() {
    const s = readJson(this.p.settings, () => ({ version: 1, settings: {} }));
    s.settings = { instructions: '', default_model: null, tools: true, ...(s.settings || {}) };
    return s;
  }
  settings() { return clone(this.readSettingsFile().settings); }
  updateSettingsFile(fn) {
    return this.locked(() => {
      const s = this.readSettingsFile();
      fn(s);
      writeAtomic(this.p.settings, JSON.stringify(s, null, 1) + '\n');
      return clone(s);
    });
  }

  // ---- terminal sessions (the OpenCode plugin's mirror; same rules as Core's core/api/cli.js) ----
  byExternal(ext) { return this.readIndex().conversations.find((c) => c.external_id === ext) || null; }

  // {title?, conversation_id?, meta?, model?}: link an existing conversation, or find / create the session's own.
  async linkConversation(ext, b = {}) {
    if (!EXT.test(String(ext || ''))) throw Object.assign(new Error('external_id may only use letters, digits and . : _ -'), { status: 400 });
    const found = this.byExternal(ext);
    const meta = b.meta && typeof b.meta === 'object' ? b.meta : null;
    if (b.conversation_id) {
      const conv = await this.getConversation(String(b.conversation_id));
      if (!conv) throw Object.assign(new Error('conversation not found'), { status: 404 });
      if (found && found.id !== conv.id) throw Object.assign(new Error('that terminal session is already linked to another conversation'), { status: 409 });
      conv.external_id = ext; conv.updated_at = now();
      if (meta) conv.meta = { ...(conv.meta || {}), ...meta };
      return this.putConversation(conv);
    }
    if (found) {
      let changed = false;
      if (b.title && (found.source === 'cli' || !found.title) && b.title !== found.title) { found.title = String(b.title).slice(0, 200); changed = true; }
      if (meta && JSON.stringify({ ...(found.meta || {}), ...meta }) !== JSON.stringify(found.meta || {})) { found.meta = { ...(found.meta || {}), ...meta }; changed = true; }
      return changed ? this.putConversation(found) : found;
    }
    const conv = { id: crypto.randomUUID(), title: b.title ? String(b.title).slice(0, 200) : null, model: String(b.model || 'coder').slice(0, 100),
      system_prompt: null, source: 'cli', mode: 'chat', tools: [], project_id: null, external_id: ext, created_at: now(), updated_at: now(), ...(meta ? { meta } : {}) };
    return this.locked(() => {
      const again = this.byExternal(ext); // made by a parallel call
      if (again) return again;
      const ix = this.readIndex();
      ix.conversations.push(conv);
      this.writeConv({ conversation: conv, messages: [] });
      this.writeIndex(ix);
      return clone(conv);
    });
  }

  async getConversationByExternal(ext, { messages = false } = {}) {
    const c = this.byExternal(ext);
    if (!c) return null;
    if (!messages) return clone(c);
    const rows = (await this.messages(c.id)).filter((m) => m.role === 'user' || m.role === 'assistant').slice(-200)
      .map((m) => ({ id: m.id, role: m.role, content: m.content, external_id: m.external_id || null, created_at: m.created_at }));
    return { ...clone(c), messages: rows };
  }

  // [{external_id?, role, content, reasoning?, tool_calls?, tool_call_id?, name?, ok?, model?, usage?}]; a message with
  // an external_id that is already there is updated, so sending the same batch twice changes nothing.
  async importMessages(convId, messages) {
    if (!Array.isArray(messages) || !messages.length) throw Object.assign(new Error('messages must be a non-empty array'), { status: 400 });
    if (messages.length > MAX_IMPORT) throw Object.assign(new Error(`at most ${MAX_IMPORT} messages per call`), { status: 400 });
    for (const m of messages) {
      if (!m || !ROLES.has(m.role)) throw Object.assign(new Error('each message needs role user, assistant or tool'), { status: 400 });
      if (m.role === 'tool' && !m.tool_call_id) throw Object.assign(new Error('tool messages need tool_call_id'), { status: 400 });
    }
    return this.locked(() => {
      const f = this.readConv(String(convId));
      if (!f) throw Object.assign(new Error('conversation not found'), { status: 404 });
      const ix = this.readIndex();
      const ids = [];
      for (const m of messages) {
        const row = {
          conversation_id: f.conversation.id, role: m.role, content: cleanContent(m.content),
          reasoning: m.reasoning ? String(m.reasoning).slice(0, MAX_TEXT) : null, model: m.model ? String(m.model).slice(0, 100) : null,
          usage: m.usage && typeof m.usage === 'object' ? m.usage : null, tool_calls: m.role === 'assistant' ? cleanToolCalls(m.tool_calls) : null,
          ...(m.tool_call_id ? { tool_call_id: String(m.tool_call_id).slice(0, 200) } : {}), ...(m.name ? { name: String(m.name).slice(0, 100) } : {}),
          ...(m.ok === undefined || m.ok === null ? {} : { ok: !!m.ok }), ...(m.external_id ? { external_id: String(m.external_id) } : {}),
          partial: false, created_at: now(),
        };
        const i = m.external_id ? f.messages.findIndex((x) => x.external_id === String(m.external_id)) : -1;
        if (i >= 0) {
          const old = f.messages[i];
          f.messages[i] = { ...old, ...row, id: old.id, created_at: old.created_at,
            reasoning: row.reasoning || old.reasoning || null, model: row.model || old.model || null, usage: row.usage || old.usage || null,
            tool_calls: row.tool_calls || old.tool_calls || null };
          ids.push(old.id);
        } else {
          row.id = ix.next_message_id++;
          f.messages.push(row);
          ids.push(row.id);
        }
      }
      const firstUser = messages.find((m) => m.role === 'user');
      if (!f.conversation.title && firstUser) f.conversation.title = titleOf(firstUser.content);
      f.conversation.updated_at = now();
      this.writeConv(f);
      const k = ix.conversations.findIndex((x) => x.id === f.conversation.id);
      if (k >= 0) ix.conversations[k] = f.conversation; else ix.conversations.push(f.conversation);
      this.writeIndex(ix);
      return { imported: ids.length, ids };
    });
  }
}

function cleanContent(c) {
  if (typeof c === 'string') return c.slice(0, MAX_TEXT);
  if (Array.isArray(c)) return c.filter((p) => p && typeof p.type === 'string').slice(0, 50).map((p) => (p.type === 'text' ? { type: 'text', text: String(p.text || '').slice(0, MAX_TEXT) } : p));
  return '';
}

function cleanToolCalls(tc) {
  if (!Array.isArray(tc) || !tc.length) return null;
  return tc.slice(0, 50).map((t) => {
    let args = t.arguments;
    if (typeof args === 'string') { try { args = JSON.parse(args); } catch { args = { raw: args.slice(0, 20000) }; } }
    return { id: String(t.id || '').slice(0, 200), name: String(t.name || '').slice(0, 100), arguments: args && typeof args === 'object' ? args : {} };
  });
}

// Same as local-core's titleFrom (kept here so the store loads without it; test/teknik-cli-local.test.js compares them).
function titleOf(content) {
  const text = typeof content === 'string' ? content : Array.isArray(content) ? content.filter((p) => p && p.type === 'text').map((p) => p.text).join(' ') : '';
  const t = text.replace(/\s+/g, ' ').trim();
  if (!t) return 'New chat';
  return t.length > 60 ? `${t.slice(0, 57).trimEnd()}...` : t;
}

// packages/local-core sits next to this package in the repo, and next to it as vendor/local-core in an installed
// copy of the `teknik` command.
let coreCached = null;
async function loadLocalCore() {
  if (coreCached) return coreCached;
  const file = [path.join(__dirname, '..', 'local-core', 'index.js'), path.join(__dirname, '..', 'vendor', 'local-core', 'index.js')].find((f) => fs.existsSync(f));
  if (!file) throw new Error('packages/local-core is missing next to packages/local-store.');
  coreCached = await import(pathToFileURL(file).href);
  return coreCached;
}

function openStore(dir, env = process.env) { return new FileStore(dir || defaultDir(env)); }

// The OpenCode plugin's store adapter. options: the plugin entry's options; `dir` (or `dataDir`) picks the folder,
// else $TEKNIK_HOME/local.
async function createStore(options = {}) {
  const fsStore = openStore(options.dir || options.dataDir || null);
  const core = await loadLocalCore();
  return {
    kind: 'teknik-local-store',
    dir: fsStore.dir,
    store: fsStore,
    linkConversation: (ext, body) => fsStore.linkConversation(ext, body || {}),
    getConversation: (ext, opts) => fsStore.getConversationByExternal(ext, opts || {}),
    importMessages: (id, messages) => fsStore.importMessages(id, messages),
    getSettings: async () => { const s = fsStore.settings(); return { instructions: s.instructions || '', default_model: s.default_model || null, tools: s.tools !== false, auto_approve: [] }; },
    listMemories: async () => core.searchMemories(await fsStore.memories(), ''),
    runTool: (name, args) => core.runMemoryTool(fsStore, name, args),
    async listConversations({ limit = 50, q = '' } = {}) {
      let all = await fsStore.listConversations();
      if (q) {
        const needle = String(q).toLowerCase();
        const hit = new Set((await fsStore.allMessages()).filter((m) => (m.role === 'user' || m.role === 'assistant') && core.textOf(m.content).toLowerCase().includes(needle)).map((m) => m.conversation_id));
        all = all.filter((c) => (c.title || '').toLowerCase().includes(needle) || hit.has(c.id));
      }
      return all.sort((a, b) => (b.updated_at || '').localeCompare(a.updated_at || '')).slice(0, Math.max(1, Math.min(500, Number(limit) || 50)))
        .map((c) => ({ id: c.id, title: c.title, source: c.source, updated_at: c.updated_at }));
    },
  };
}

module.exports = { VERSION, FileStore, openStore, createStore, defaultDir, loadLocalCore, writeAtomic, titleOf };
