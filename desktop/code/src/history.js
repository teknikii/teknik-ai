// Code view conversations join Teknik's chat history (contracts section 27), so they show in the chat list with a
// "Code" badge and can be continued there.
//
// Own AI: written into the chat app's own IndexedDB store (app/js/local/store.js; same origin in the desktop app) as
//   conversation {source:'editor', meta:{folder}, model:'<providerId>::<model>'} plus its messages.
// Teknik Core: mirrored like terminal sessions:
//   PUT /api/conversations/external/editor:<uuid> {source:'editor', meta:{folder}, title, model}
//   POST /api/conversations/:id/import with message ids ed:<uuid>:<n> (tool results ed:<uuid>:<n>:<call id>)
// Saving history never stops the AI panel: a failure is reported once through onError and the conversation goes on.
import { store as localStore } from '../../../app/js/local/store.js';
import { normCore } from './core-link.js';

const MAX_IMPORT = 200; // Core's limit per import call

export function newConversationId() {
  if (globalThis.crypto && crypto.randomUUID) return crypto.randomUUID();
  const b = Array.from({ length: 16 }, () => Math.floor(Math.random() * 256));
  b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

const textOf = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.filter((p) => p && p.type === 'text').map((p) => p.text).join(' ') : '');

// Same rule as Core's titleFrom (core/api/conversations.js).
export function titleFrom(content) {
  const t = textOf(content).replace(/\s+/g, ' ').trim();
  if (!t) return 'New chat';
  return t.length > 60 ? t.slice(0, 57).trimEnd() + '...' : t;
}

// The ssh target of a remote folder as Core accepts it for meta.remote (1-255 characters, no control characters), or
// null (contract section 27).
export function remoteMeta(target) {
  const t = typeof target === 'string' ? target : '';
  // eslint-disable-next-line no-control-regex
  if (!t || t.length > 255 || /[\u0000-\u001f\u007f]/.test(t)) return null;
  return t;
}

// The folder as Core accepts it (absolute, 1-1024 characters, no control characters), or null.
export function folderMeta(folder) {
  const f = typeof folder === 'string' ? folder : '';
  // eslint-disable-next-line no-control-regex
  if (!f || f.length > 1024 || /[\u0000-\u001f\u007f]/.test(f) || !/^(\/|[A-Za-z]:[\\/]|\\\\)/.test(f)) return null;
  return f;
}

// The AI panel's message list (OpenAI-like, as packages/providers uses it) as rows with stable ids. Message n is the
// 1-based position in the list; tool results carry the number of the assistant message that asked for them.
export function toRows(convId, messages) {
  const rows = []; let lastAssistant = 0; const names = new Map();
  messages.forEach((m, i) => {
    const n = i + 1;
    if (m.role === 'assistant') {
      lastAssistant = n;
      const calls = Array.isArray(m.tool_calls) && m.tool_calls.length ? m.tool_calls.map((c) => ({ id: String(c.id), name: String(c.name), arguments: c.arguments && typeof c.arguments === 'object' ? c.arguments : {} })) : null;
      if (calls) for (const c of calls) names.set(c.id, c.name);
      rows.push({ n, external_id: `ed:${convId}:${n}`, role: 'assistant', content: textOf(m.content), tool_calls: calls, model: m.model || null });
    } else if (m.role === 'tool') {
      const id = String(m.tool_call_id || '');
      rows.push({ n, external_id: `ed:${convId}:${lastAssistant}:${id}`.slice(0, 200), role: 'tool', tool_call_id: id, name: m.name || names.get(id) || null,
        content: textOf(m.content), ok: m.ok === undefined ? null : !!m.ok });
    } else if (m.role === 'user') {
      rows.push({ n, external_id: `ed:${convId}:${n}`, role: 'user', content: m.content });
    }
  });
  return rows;
}

export class CodeHistory {
  // target: () => {mode:'own', modelRef} | {mode:'core', core, key, model} | null (no history)
  // folder: () => project folder path or null. remote: () => ssh target when the folder is on a remote, or null.
  // store/fetchImpl/now are for tests.
  constructor({ target, folder, remote = () => null, store = localStore, fetchImpl = (...a) => fetch(...a), now = () => new Date().toISOString(), onError = () => {} }) {
    this.target = target; this.folder = folder; this.remote = remote; this.store = store; this.fetch = fetchImpl; this.now = now; this.onError = onError;
    this.reset();
  }

  // A new conversation (the AI panel's "New conversation").
  reset() { this.id = newConversationId(); this.saved = 0; this.sink = null; this.coreId = null; this.local = null; this.failed = false; }

  // Save every message not saved yet. messages is the AI panel's list; it only ever grows until reset().
  async sync(messages) {
    if (this.failed) return null;
    const t = this.target();
    if (!t) return null;
    // Where the messages go. When it changes (own AI to Core, another Core or key), the whole conversation is saved
    // there; Core imports are idempotent by message id.
    const sink = t.mode === 'core' ? `core ${normCore(t.core)} ${t.key}` : 'own';
    if (sink !== this.sink) { this.sink = sink; this.saved = 0; this.coreId = null; }
    const rows = toRows(this.id, messages).slice(this.saved);
    if (!rows.length) return null;
    try {
      const where = t.mode === 'core' ? await this.syncCore(t, messages, rows) : await this.syncOwn(t, messages, rows);
      this.saved = messages.length;
      return where;
    } catch (e) {
      this.failed = true; // stop trying for this conversation; the panel keeps working
      this.onError(e);
      return null;
    }
  }

  async syncOwn(t, messages, rows) {
    const now = this.now();
    const meta = this.meta();
    if (!this.local) {
      this.local = (await this.store.getConversation(this.id)) || {
        id: this.id, title: null, model: t.modelRef || null, system_prompt: null, source: 'editor', mode: 'chat', tools: [], project_id: null,
        meta: {}, created_at: now, updated_at: now };
    }
    const c = this.local;
    if (!c.title) { const u = messages.find((m) => m.role === 'user'); if (u) c.title = titleFrom(u.content); }
    if (t.modelRef) c.model = t.modelRef;
    if (meta) c.meta = { ...(c.meta || {}), ...meta };
    c.updated_at = now;
    for (const r of rows) {
      const { n, external_id: ext, ...rest } = r;
      const m = { ...rest, conversation_id: this.id, external_id: ext, partial: false, created_at: now };
      if (m.role === 'assistant' && !m.model && t.modelRef) m.model = t.modelRef.split('::').slice(1).join('::') || null;
      await this.store.addMessage(m);
    }
    await this.store.putConversation(c);
    return { mode: 'own', id: this.id };
  }

  // meta.folder, plus meta.remote when the folder is on a remote (contract section 27). The remote's name only:
  // nothing about the ssh connection is stored.
  meta() {
    const folder = folderMeta(this.folder());
    if (!folder) return null;
    const remote = remoteMeta(this.remote());
    return remote ? { folder, remote } : { folder };
  }

  async coreCall(t, method, path, body) {
    const r = await this.fetch(`${normCore(t.core)}${path}`, { method, headers: { authorization: `Bearer ${t.key}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error((j.error && j.error.message) || `the Core answered ${r.status}`), { status: r.status });
    return j;
  }

  async syncCore(t, messages, rows) {
    if (!this.coreId) {
      const u = messages.find((m) => m.role === 'user');
      const meta = this.meta();
      const conv = await this.coreCall(t, 'PUT', `/api/conversations/external/${encodeURIComponent(`editor:${this.id}`)}`, {
        source: 'editor', title: u ? titleFrom(u.content) : undefined, model: t.model || undefined, ...(meta ? { meta } : {}) });
      this.coreId = conv.id;
    }
    for (let i = 0; i < rows.length; i += MAX_IMPORT) {
      const batch = rows.slice(i, i + MAX_IMPORT).map(({ n, ...r }) => r);
      await this.coreCall(t, 'POST', `/api/conversations/${this.coreId}/import`, { messages: batch });
    }
    return { mode: 'core', id: this.coreId };
  }
}
