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

// ---- subagents ----
// OpenCode's `subagent` tool starts child sessions (parentID set) that run in the background. Mirroring each child as
// its own conversation cluttered the app, so a child's work goes into its root session's conversation instead: every
// finished round becomes one well-formed tool-call pair (assistant tool_calls -> tool result named "subagent"), which
// the app shows as a collapsible tool card and which keeps the history valid for models (no orphan tool results).
const SUB_TRANSCRIPT_LIMIT = 30000;

function transcriptLine(m) {
  if (m.role === 'user') return `Task: ${clip(contentText(m.content), 4000)}`;
  if (m.role === 'tool') return `${m.ok === false ? 'Failed' : 'Result'}${m.name ? ` (${m.name})` : ''}: ${clip(contentText(m.content), 1500)}`;
  const out = [];
  if (m.content) out.push(`Subagent: ${contentText(m.content)}`);
  for (const c of m.tool_calls || []) out.push(`Ran ${c.name}${c.arguments && Object.keys(c.arguments).length ? ` ${clip(JSON.stringify(c.arguments), 400)}` : ''}`);
  return out.join('\n');
}

// One round of a child session as the pair written into the root conversation.
export function subagentEntry({ rootSid, childSid, agent, round, messages }) {
  const id = `sub_${childSid}_${round}`.replace(/[^A-Za-z0-9._:-]/g, '_').slice(0, 120);
  const task = messages.find((m) => m.role === 'user');
  const last = [...messages].reverse().find((m) => m.role === 'assistant' && m.content);
  const failed = messages.some((m) => m.role === 'tool' && m.ok === false) && !last;
  let text = messages.map(transcriptLine).filter(Boolean).join('\n\n');
  if (text.length > SUB_TRANSCRIPT_LIMIT) text = clip(text, SUB_TRANSCRIPT_LIMIT);
  const summary = last ? clip(contentText(last.content), 600) : 'No answer yet.';
  const args = { agent: agent || 'subagent', session: childSid };
  if (task) args.task = clip(contentText(task.content), 300);
  const base = ['oc', rootSid, 'sub', childSid, String(round)].join(':').slice(0, 190);
  return [
    { external_id: `${base}:call`, role: 'assistant', content: '', tool_calls: [{ id, name: 'subagent', arguments: args }] },
    { external_id: `${base}:result`, role: 'tool', tool_call_id: id, name: 'subagent', ok: !failed,
      content: `${summary}\n\n--- Full subagent transcript ---\n${text}` },
  ];
}

// Collects mirrored messages of child sessions; when a round ends (an assistant step without tool calls) it hands
// the round to `emit(rootSid, pairMessages)`.
export function createSubagentCollector({ emit }) {
  const kids = new Map(); // childSid -> {root, agent, round, buf}
  const mirror = createMirror({
    flush: (childSid, msgs) => {
      const k = kids.get(childSid);
      if (!k) return;
      k.buf.push(...msgs);
      const done = msgs.some((m) => m.role === 'assistant' && !(m.tool_calls && m.tool_calls.length));
      if (!done) return;
      const round = ++k.round;
      const messages = k.buf; k.buf = [];
      emit(k.root, subagentEntry({ rootSid: k.root, childSid, agent: k.agent, round, messages }));
    },
    rename: () => {},
  });
  return {
    onEvent(ev, { root, agent }) {
      const sid = ev && ev.data && ev.data.sessionID;
      if (!sid) return;
      if (!kids.has(sid)) kids.set(sid, { root, agent, round: 0, buf: [] });
      mirror.onEvent(ev);
    },
    _kids: kids,
  };
}

// Walks parentID up to the top-level session. `getInfo(sid)` resolves to {parentID?, agent?} or throws.
export async function rootOf(sid, getInfo, maxHops = 5) {
  let cur = sid; let agent; let child = false;
  for (let i = 0; i < maxHops; i++) {
    const info = await getInfo(cur);
    if (i === 0) agent = info && info.agent;
    const parent = info && info.parentID;
    if (!parent) break;
    child = true; cur = parent;
  }
  return { root: cur, child, agent };
}
