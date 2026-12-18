// Teknik plugin internals, kept free of OpenCode imports so they can be unit-tested with plain Node.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const TOOLS = {
  web_search: { description: "Search the web with the owner's Teknik search (private SearXNG). Returns titles, URLs and snippets.", input: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] }, feature: 'web_search' },
  fetch_url: { description: 'Read a public web page through Teknik and return its text.', input: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] } },
  remember: { description: "Save a lasting fact about the owner or their preferences in Teknik memory, shared with the Teknik app. Only when they share something worth keeping or ask you to remember.", input: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } },
  recall: { description: 'Search the owner\'s Teknik memories.', input: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } },
  generate_image: { description: 'Create an image from a text description with Teknik. The image is saved in the Teknik app.', input: { type: 'object', properties: { prompt: { type: 'string' }, size: { type: 'string', description: 'e.g. 1024x1024' } }, required: ['prompt'] }, feature: 'images' },
};

const TOOL_RESULT_LIMIT = 8000;

// Options from the OpenCode config, then env, then ~/.config/teknik/code.env (what code.sh writes).
export function resolveConfig(options = {}, env = process.env, home = homedir()) {
  let file = {};
  try {
    for (const line of readFileSync(join(home, '.config', 'teknik', 'code.env'), 'utf8').split('\n')) {
      const m = line.match(/^\s*([A-Z0-9_]+)=(.*)$/);
      if (m) file[m[1]] = m[2].trim();
    }
  } catch { /* no file */ }
  const keyEnv = options.keyEnv || 'TEKNIK_API_KEY';
  const core = String(options.core || env.TEKNIK_CORE || file.TEKNIK_CORE || '').replace(/\/+$/, '');
  return {
    core,
    key: options.key || env[keyEnv] || file[keyEnv] || '',
    mirror: options.mirror !== false,
    tools: options.tools !== false,
    context: options.context !== false,
    continueId: env.TEKNIK_CONTINUE || '',
  };
}

export function createClient({ core, key, fetchImpl = globalThis.fetch }) {
  async function call(method, path, body, { timeoutMs = 20000 } = {}) {
    const r = await fetchImpl(core + path, {
      method,
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await r.text();
    let data = null; try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
    if (!r.ok) {
      const err = new Error((data && data.error && data.error.message) || `HTTP ${r.status}`);
      err.status = r.status;
      throw err;
    }
    return data;
  }
  return { call };
}

export function clip(s, n = TOOL_RESULT_LIMIT) {
  s = String(s ?? '');
  return s.length > n ? s.slice(0, n) + `\n[truncated, ${s.length - n} more characters]` : s;
}

function contentText(c) {
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map((p) => (p && p.type === 'text' ? p.text : p && p.type ? `[${p.type}]` : '')).join('\n');
  if (c && typeof c === 'object') return JSON.stringify(c);
  return '';
}

// Turns OpenCode session events into Core messages. Buffers each assistant step until it ends, because tool results
// arrive before the step's end event. Writes go through `flush(sessionID, messages)`.
export function createMirror({ flush, rename }) {
  const steps = new Map(); // assistantMessageID -> buffer
  const step = (sid, id) => {
    if (!steps.has(id)) steps.set(id, { sid, text: [], reasoning: [], calls: new Map(), results: [], order: [] });
    return steps.get(id);
  };
  const ext = (sid, ...parts) => ['oc', sid, ...parts].join(':').slice(0, 200);

  function onEvent(ev) {
    if (!ev || typeof ev.type !== 'string' || !ev.type.startsWith('session.')) return;
    const d = ev.data || {};
    const sid = d.sessionID;
    if (!sid) return;
    switch (ev.type) {
      case 'session.inbox.enqueued': {
        const item = d.item || {};
        if (item.type !== 'user') return;
        const p = item.payload || {};
        const files = Array.isArray(p.files) ? p.files : [];
        const text = String(p.text || '') + (files.length ? `\n[attached: ${files.map((f) => f.name || f.path || f.url || 'file').join(', ')}]` : '');
        if (!text.trim()) return;
        flush(sid, [{ external_id: ext(sid, d.inboxID || ev.id), role: 'user', content: text }]);
        return;
      }
      case 'session.text.ended': step(sid, d.assistantMessageID).text.push(String(d.text || '')); return;
      case 'session.reasoning.ended': step(sid, d.assistantMessageID).reasoning.push(String(d.text || '')); return;
      case 'session.tool.input.started': {
        const b = step(sid, d.assistantMessageID);
        if (!b.calls.has(d.id)) { b.calls.set(d.id, { id: d.id, name: d.name, arguments: {} }); b.order.push(d.id); }
        return;
      }
      case 'session.tool.called': {
        const b = step(sid, d.assistantMessageID);
        const c = b.calls.get(d.id) || { id: d.id, name: d.name || 'tool', arguments: {} };
        if (!b.calls.has(d.id)) { b.calls.set(d.id, c); b.order.push(d.id); }
        if (d.input && typeof d.input === 'object') c.arguments = d.input;
        return;
      }
      case 'session.tool.success':
      case 'session.tool.failed': {
        const b = step(sid, d.assistantMessageID);
        const ok = ev.type === 'session.tool.success';
        const body = ok ? contentText(d.content) : contentText(d.error || d.content || d.message || 'failed');
        b.results.push({ id: d.id, ok, text: clip(body) });
        return;
      }
      case 'session.step.ended': {
        const id = d.assistantMessageID;
        const b = steps.get(id);
        steps.delete(id);
        if (!b) return;
        const calls = b.order.map((k) => b.calls.get(k));
        const text = b.text.join('\n\n');
        if (!text && !calls.length) return;
        const t = d.tokens || {};
        const msgs = [{
          external_id: ext(sid, id), role: 'assistant', content: text,
          reasoning: b.reasoning.join('\n\n') || undefined,
          tool_calls: calls.length ? calls : undefined,
          usage: { prompt_tokens: t.input || 0, completion_tokens: t.output || 0 },
        }];
        for (const r of b.results) {
          const c = b.calls.get(r.id);
          msgs.push({ external_id: ext(sid, id, r.id), role: 'tool', tool_call_id: r.id, name: c ? c.name : undefined, content: r.text, ok: r.ok });
        }
        flush(sid, msgs);
        return;
      }
      case 'session.renamed':
        if (d.title) rename(sid, String(d.title));
        return;
      default:
    }
  }
  return { onEvent, _steps: steps };
}

// The text block added to every request: Teknik instructions, memories, and conversation history that came from
// outside this terminal session (the Teknik app, or an earlier terminal session being continued).
export function contextBlock({ instructions, memories, history, sessionID }) {
  const parts = [];
  if (instructions && instructions.trim()) parts.push(`The owner's Teknik instructions:\n${instructions.trim()}`);
  if (memories && memories.length) parts.push(`Things Teknik remembers about the owner:\n${memories.slice(0, 60).map((m) => `- ${m.text}`).join('\n')}`);
  const mine = `oc:${sessionID}:`;
  const outside = (history || []).filter((m) => !(m.external_id && m.external_id.startsWith(mine)) && (m.role === 'user' || m.role === 'assistant'));
  if (outside.length) {
    const lines = outside.slice(-40).map((m) => `${m.role === 'user' ? 'Owner' : 'Assistant'}: ${clip(contentText(m.content), 2000)}`);
    let t = lines.join('\n\n');
    if (t.length > 20000) t = '...' + t.slice(-20000);
    parts.push(`Earlier in this conversation (from the Teknik app or a previous session), continue from here:\n${t}`);
  }
  if (!parts.length) return '';
  return `# Teknik\nThis session is connected to the owner's Teknik platform.\n\n${parts.join('\n\n')}`;
}
