// Teknik plugin internals, kept free of OpenCode imports so they can be unit-tested with plain Node.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve as resolvePath } from 'node:path';
import { pathToFileURL } from 'node:url';

// Teknik tools offered to the model as `teknik_<name>`.
//   feature: only when the Core's /api/status features has it on
//   local:   also offered in own-AI (local) mode, served by the injected store
//   run:     a custom call (otherwise POST /api/tools/<name>/run)
//   ask:     outward tool: OpenCode asks the user first (permission.assert, action = the tool name), resources from input
export const TOOLS = {
  web_search: { description: "Search the web with the owner's Teknik search (private SearXNG). Returns titles, URLs and snippets.", input: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] }, feature: 'web_search' },
  fetch_url: { description: 'Read a public web page through Teknik and return its text.', input: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] } },
  remember: { description: "Save a lasting fact about the owner or their preferences in Teknik memory, shared with the Teknik app. Only when they share something worth keeping or ask you to remember.", input: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] }, local: true },
  recall: { description: 'Search the owner\'s Teknik memories.', input: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] }, local: true },
  generate_image: { description: 'Create an image from a text description with Teknik. The image is saved in the Teknik app.', input: { type: 'object', properties: { prompt: { type: 'string' }, size: { type: 'string', description: 'e.g. 1024x1024' } }, required: ['prompt'] }, feature: 'images' },
  crew_ask: {
    description: "Ask the owner's Teknik Crew (their named AI helpers) and return the answers. Name a member to ask only them; leave it out to let the crew room pick who answers.",
    input: { type: 'object', properties: { message: { type: 'string' }, member: { type: 'string', description: 'crew member name, optional' } }, required: ['message'] },
    ask: (i) => [String((i && i.member) || 'crew')],
    run: (api, i) => crewAsk(api, i && i.message, i && i.member),
  },
  project_files: {
    description: "Read the owner's Teknik projects: with no project, list them; with a project (name or id), list its files and instructions; with a file too, return that file's text.",
    input: { type: 'object', properties: { project: { type: 'string' }, file: { type: 'string' } } },
    ask: (i) => [[i && i.project, i && i.file].filter(Boolean).join('/') || '*'],
    run: (api, i, cfg) => projectFiles(api, i || {}, cfg),
  },
  schedule: {
    description: "Manage the owner's Teknik schedules (prompts Teknik runs on a timer). action: list, create (name, cron as 5 fields in UTC, prompt), run, pause, resume or delete (schedule name or id).",
    input: { type: 'object', properties: {
      action: { type: 'string', enum: ['list', 'create', 'run', 'pause', 'resume', 'delete'] },
      schedule: { type: 'string', description: 'name or id of an existing schedule' },
      name: { type: 'string' }, cron: { type: 'string', description: '5-field cron in UTC, e.g. 0 8 * * 1-5' }, prompt: { type: 'string' },
    }, required: ['action'] },
    ask: (i) => [`${(i && i.action) || 'list'}:${(i && (i.schedule || i.name)) || '*'}`],
    run: (api, i) => scheduleTool(api, i || {}),
  },
};

const TOOL_RESULT_LIMIT = 8000;

// Options from the OpenCode config, then env, then ~/.config/teknik/code.env (what the installer writes).
//   mode: 'core' (default) or 'local' (own AI, no Core: the `store` adapter serves history, memory and settings)
//   websearch: 'auto' (default, offer Teknik search to OpenCode when the Core has it), true, false, or 'default'
//     (also make it OpenCode's selected search provider; otherwise the user picks it in OpenCode)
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
  const ws = options.websearch;
  return {
    core,
    key: options.key || env[keyEnv] || file[keyEnv] || '',
    mirror: options.mirror !== false,
    tools: options.tools !== false,
    context: options.context !== false,
    continueId: env.TEKNIK_CONTINUE || '',
    mode: options.mode === 'local' ? 'local' : 'core',
    store: options.store || null,
    commands: options.commands !== false,
    websearch: ws === false || ws === true || ws === 'default' ? ws : 'auto',
    share: shareMode(options.share !== undefined ? options.share : envShare(env)),
    // The owner's custom instructions when the key cannot read /api/settings (a session started from the app gets
    // them from `teknik code --headless`, docs/contracts.md section 36).
    instructions: typeof options.instructions === 'string' ? options.instructions.slice(0, 8000) : '',
  };
}

// Live sharing (docs/contracts.md section 35): `share: {mode}` (or "full" / "view" / true) starts sharing this
// terminal session with the Core when OpenCode starts. `teknik code --share` puts it in TEKNIK_PLUGIN_OPTIONS for one
// run only, so it is read from there too. null: not shared until /share.
export function shareMode(v) {
  if (v && typeof v === 'object') v = v.mode === undefined ? 'full' : v.mode;
  if (v === true || v === 'full') return 'full';
  if (v === 'view') return 'view';
  return null;
}
function envShare(env) {
  if (!env.TEKNIK_PLUGIN_OPTIONS) return undefined;
  try { const o = JSON.parse(env.TEKNIK_PLUGIN_OPTIONS); return o && typeof o === 'object' ? o.share : undefined; } catch { return undefined; }
}

export function createClient({ core, key, fetchImpl = globalThis.fetch }) {
  async function call(method, path, body, { timeoutMs = 20000, signal, raw = false } = {}) {
    const timeout = AbortSignal.timeout(timeoutMs);
    const r = await fetchImpl(core + path, {
      method,
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: signal && AbortSignal.any ? AbortSignal.any([timeout, signal]) : timeout,
    });
    const text = await r.text();
    let data = null;
    if (raw && r.ok) data = text;
    else { try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; } }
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

// ---- the newer Teknik tools (Core only) ----

async function crewAsk(api, message, member) {
  const text = String(message || '').trim();
  if (!text) return { ok: false, text: 'message is empty' };
  const room = await api.call('GET', '/api/crew/room');
  const who = String(member || '').trim();
  const content = who ? `${who}, ${text}` : text;
  const r = await api.call('POST', `/api/conversations/${encodeURIComponent(room.id)}/messages`, { content, stream: false }, { timeoutMs: 300000 });
  const replies = (r && r.replies) || [];
  if (!replies.length) return { ok: false, text: 'No crew member answered.' };
  return {
    ok: replies.some((x) => !x.error),
    text: replies.map((x) => `${x.name || 'Crew'}: ${x.error ? `could not answer (${x.error})` : clip(contentText(x.content), 6000)}`).join('\n\n'),
  };
}

const sameName = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();

async function projectFiles(api, { project, file }, cfg = {}) {
  const list = ((await api.call('GET', '/api/projects')) || {}).data || [];
  if (!project) {
    if (!list.length) return { ok: true, text: 'No Teknik projects yet.' };
    return { ok: true, text: list.map((p) => `- ${p.name} (id ${p.id}, ${p.file_count || 0} files, ${p.chat_count || 0} chats)`).join('\n') };
  }
  const p = list.find((x) => String(x.id) === String(project)) || list.find((x) => sameName(x.name, project));
  if (!p) return { ok: false, text: `No project named "${project}". Projects: ${list.map((x) => x.name).join(', ') || 'none'}` };
  const full = await api.call('GET', `/api/projects/${encodeURIComponent(p.id)}`);
  const files = (full && full.files) || [];
  if (!file) {
    const lines = [`Project ${full.name}`];
    if (full.instructions && full.instructions.trim()) lines.push(`Instructions:\n${clip(full.instructions.trim(), 4000)}`);
    lines.push(files.length ? `Files:\n${files.map((f) => `- ${f.name} (${f.mime || f.kind}, ${f.size} bytes)`).join('\n')}` : 'No files.');
    return { ok: true, text: lines.join('\n\n') };
  }
  const f = files.find((x) => String(x.id) === String(file)) || files.find((x) => sameName(x.name, file));
  if (!f) return { ok: false, text: `No file "${file}" in ${full.name}. Files: ${files.map((x) => x.name).join(', ') || 'none'}` };
  if (!/^(text\/|application\/(json|xml|javascript|x-yaml|yaml|toml|x-sh))/.test(String(f.mime || ''))) {
    return { ok: false, text: `${f.name} is not a text file (${f.mime || f.kind}). Open it in Teknik: ${cfg.core || ''}${f.url}` };
  }
  const body = await api.call('GET', f.url, undefined, { raw: true, timeoutMs: 60000 });
  return { ok: true, text: clip(String(body ?? ''), 30000) };
}

async function scheduleTool(api, i) {
  const action = String(i.action || 'list');
  const list = async () => ((await api.call('GET', '/api/schedules')) || {}).data || [];
  const line = (s) => `- ${s.name} (id ${s.id}): ${s.cron} UTC, ${s.enabled ? 'on' : 'paused'}${s.last_status ? `, last run ${s.last_status}` : ''}`;
  if (action === 'list') {
    const all = await list();
    return { ok: true, text: all.length ? all.map(line).join('\n') : 'No schedules yet.' };
  }
  if (action === 'create') {
    if (!i.name || !i.cron || !i.prompt) return { ok: false, text: 'create needs name, cron and prompt' };
    const s = await api.call('POST', '/api/schedules', { name: i.name, cron: i.cron, prompt: i.prompt });
    return { ok: true, text: `Created schedule ${line(s).slice(2)}` };
  }
  const want = i.schedule || i.name;
  if (!want) return { ok: false, text: `${action} needs the schedule name or id` };
  const all = await list();
  const s = all.find((x) => String(x.id) === String(want)) || all.find((x) => sameName(x.name, want));
  if (!s) return { ok: false, text: `No schedule "${want}". Schedules: ${all.map((x) => x.name).join(', ') || 'none'}` };
  if (action === 'run') { await api.call('POST', `/api/schedules/${s.id}/run`); return { ok: true, text: `Started ${s.name}. The result shows up in its Teknik chat.` }; }
  if (action === 'pause' || action === 'resume') {
    const u = await api.call('PATCH', `/api/schedules/${s.id}`, { enabled: action === 'resume' });
    return { ok: true, text: `${action === 'resume' ? 'Resumed' : 'Paused'} ${line(u).slice(2)}` };
  }
  if (action === 'delete') { await api.call('DELETE', `/api/schedules/${s.id}`); return { ok: true, text: `Deleted ${s.name}.` }; }
  return { ok: false, text: `unknown action ${action}` };
}

// Core's web_search result text ("1. title\nurl\nsnippet" blocks) as OpenCode web search results.
export function parseSearchResults(text) {
  const out = [];
  let cur = null;
  for (const raw of String(text || '').split('\n')) {
    const line = raw.trim();
    const head = line.match(/^\d+\.\s+(.*)$/);
    if (head && (!cur || cur.url)) { cur = { title: head[1], url: '', content: [] }; out.push(cur); continue; }
    if (!cur) continue;
    if (!cur.url && /^https?:\/\/\S+$/.test(line)) { cur.url = line; continue; }
    if (line) cur.content.push(line);
  }
  return out.filter((r) => r.url).map((r) => ({ url: r.url, title: r.title || undefined, content: r.content.join('\n') || undefined, time: {} }));
}

// ---- slash commands ----
// Each returns {title, body}. env = {api, cfg, local, queue, features}. Thrown errors are shown to the user by OpenCode.
const NEEDS_CORE = (what) => Object.assign(new Error(`${what} needs a Teknik Core. This session uses your own AI without one.`), { needsCore: true });

const DECISIONS = { allow: 'once', yes: 'once', once: 'once', approve: 'once', always: 'always', refuse: 'refuse', deny: 'refuse', no: 'refuse', reject: 'refuse' };

export const COMMANDS = {
  teknik: { description: 'Teknik status and commands', run: async (args, env) => {
    const { cfg, local, queue, features = {} } = env;
    const lines = [local ? 'Connected to: your own AI (no Teknik Core), history and memory kept on this computer' : `Connected to Teknik Core: ${cfg.core}`];
    if (!local) lines.push(`Web search: ${features.web_search ? 'on' : 'off'}, images: ${features.images ? 'on' : 'off'}`);
    lines.push(`Sync to Teknik: ${cfg.mirror ? 'on' : 'off'}${queue && queue.pending() ? `, ${queue.pending()} waiting to send` : ''}`);
    lines.push('', 'Commands:', ...Object.entries(COMMANDS).map(([n, c]) => `/${n}  ${c.description}`));
    return { title: 'Teknik', body: lines.join('\n') };
  } },
  memory: { description: 'show Teknik memories [search words]', run: async (args, { api }) => {
    if (args) {
      const r = await api.call('POST', '/api/tools/recall/run', { args: { query: args } });
      return { title: `Teknik memories matching "${args}"`, body: r.result || 'No matching memories.' };
    }
    const m = ((await api.call('GET', '/api/memories')) || {}).data || [];
    return { title: `Teknik memories (${m.length})`, body: m.length ? m.slice(0, 60).map((x) => `- ${x.text}`).join('\n') : 'Nothing saved yet. Use /remember <text>.' };
  } },
  remember: { description: 'save something in Teknik memory <text>', run: async (args, { api }) => {
    if (!args) throw new Error('Usage: /remember <what to remember>');
    const r = await api.call('POST', '/api/tools/remember/run', { args: { text: args } });
    if (!r.ok) throw new Error(`Teknik could not save it: ${r.result}`);
    return { title: 'Teknik memory', body: r.result };
  } },
  chats: { description: 'recent Teknik chats [search words]', run: async (args, { api, cfg, local }) => {
    const q = args ? `&q=${encodeURIComponent(args)}` : '';
    const c = ((await api.call('GET', `/api/conversations?limit=15${q}`)) || {}).data || [];
    if (!c.length) return { title: 'Teknik chats', body: args ? `No chats match "${args}".` : 'No chats yet.' };
    const body = c.map((x) => `- ${x.title || 'Untitled'}${x.source === 'cli' ? ' (terminal)' : x.source === 'editor' ? ' (Code)' : ''}\n  ${local ? x.id : `${cfg.core}/c/${x.id}`}`).join('\n');
    return { title: args ? `Teknik chats matching "${args}"` : 'Recent Teknik chats', body: `${body}\n\nContinue one here: teknik code --continue <id>` };
  } },
  crew: { description: 'ask your Teknik Crew <message>, or list the crew', core: true, run: async (args, { api }) => {
    if (args) {
      const r = await crewAsk(api, args);
      return { title: 'Teknik Crew', body: r.text };
    }
    const c = (await api.call('GET', '/api/crew')) || {};
    const members = c.members || [];
    const lines = members.length ? members.map((m) => `- ${m.name}${m.role ? `, ${m.role}` : ''} (${m.enabled === false ? 'off' : m.status || 'idle'})`) : ['No crew members yet. Add them in the Teknik app.'];
    if (c.waiting_approvals) lines.push('', `${c.waiting_approvals} waiting for your answer: /approvals`);
    return { title: 'Teknik Crew', body: lines.join('\n') };
  } },
  image: { description: 'make an image with Teknik <description>', core: true, run: async (args, { api, cfg }) => {
    if (!args) throw new Error('Usage: /image <what to draw>');
    const r = await api.call('POST', '/api/tools/generate_image/run', { args: { prompt: args } }, { timeoutMs: 180000 });
    if (!r.ok) throw new Error(`Teknik could not make the image: ${r.result}`);
    return { title: 'Teknik image', body: `${r.result || 'Done.'}${r.file ? `\n${cfg.core}${r.file.url}` : ''}` };
  } },
  approvals: { description: 'Teknik approvals waiting [<number> allow|always|refuse]', core: true, run: async (args, { api }) => {
    let list;
    try { list = ((await api.call('GET', '/api/approvals')) || {}).data || []; } catch (e) {
      if (e.status === 404) throw new Error('This Teknik Core has no approvals inbox yet. Update the Core.');
      throw e;
    }
    const [pick, word] = args.split(/\s+/).filter(Boolean);
    if (pick) {
      const decision = DECISIONS[String(word || '').toLowerCase()];
      if (!decision) throw new Error('Usage: /approvals <number> allow|always|refuse');
      const item = /^\d+$/.test(pick) ? list[Number(pick) - 1] : list.find((x) => x.id === pick);
      if (!item) throw new Error(`No approval ${pick}. ${list.length} waiting.`);
      const r = await api.call('POST', `/api/approvals/${encodeURIComponent(item.id)}/decide`, { decision });
      return { title: 'Teknik approvals', body: `${item.tool}: ${r.status || decision}` };
    }
    if (!list.length) return { title: 'Teknik approvals', body: 'Nothing is waiting for you.' };
    const body = list.map((a, n) => `${n + 1}. ${a.tool}${a.member ? ` for ${a.member.name}` : ''}${a.title ? ` in "${a.title}"` : ''}${a.live === false ? ' (paused)' : ''}\n   ${clip(JSON.stringify(a.arguments || {}), 300)}`).join('\n');
    return { title: `Teknik approvals (${list.length})`, body: `${body}\n\nAnswer with /approvals <number> allow|always|refuse` };
  } },
  share: { description: 'share this session with your Teknik Core so the app can watch it [view]', core: true, run: async (args, { live, cfg, sessionID }) => {
    if (!live) throw new Error('Sharing needs OpenCode 2.6 or later (session.prompt and permission.reply).');
    const word = args.toLowerCase();
    if (word && word !== 'view' && word !== 'full') throw new Error('Usage: /share, or /share view for watch-only');
    const r = await live.start(word === 'view' ? 'view' : 'full', { sessionID });
    return { title: 'Teknik live', body: shareNotice(cfg.core, r.mode) };
  } },
  unshare: { description: 'stop sharing this session with your Teknik Core', core: true, run: async (args, { live }) => {
    if (!live || !live.active()) return { title: 'Teknik live', body: 'This session is not shared.' };
    await live.stop('unshared');
    return { title: 'Teknik live', body: 'Sharing stopped. The app no longer sees this session; it keeps running here.' };
  } },
};

export function shareNotice(core, mode) {
  return mode === 'view'
    ? `Shared with ${core} (your account). The app can watch. /unshare stops.`
    : `Shared with ${core} (your account). The app can send messages and approve. /unshare stops.`;
}

export async function runCommand(name, text, env) {
  const c = COMMANDS[name];
  if (!c) throw new Error(`unknown command ${name}`);
  if (c.core && env.local) throw NEEDS_CORE(`/${name}`);
  return c.run(String(text || '').trim(), env);
}

// ---- persistent sync queue ----
// Mirror writes are plain data jobs ({t:'import', sid, link, messages} or {t:'rename', sid, link, title}) kept in
// OpenCode's plugin storage (ctx.storage) until the Core accepts them, so a session that ends while the Core is
// unreachable is sent the next time OpenCode starts with the plugin. Jobs are sent in order, one at a time.
// Core imports are idempotent per external_id, so a job sent twice is harmless.

export function memoryStorage() {
  const m = new Map();
  return {
    get: async (k) => m.get(k),
    set: async (k, v) => { m.set(k, JSON.parse(JSON.stringify(v))); },
    remove: async (k) => { m.delete(k); },
    scan: async ({ prefix, after, limit = 100 }) => {
      const keys = [...m.keys()].filter((k) => k.startsWith(prefix) && (after === undefined || k > after)).sort();
      const page = keys.slice(0, limit);
      return { entries: page.map((key) => ({ key, value: m.get(key) })), ...(keys.length > limit ? { next: page[page.length - 1] } : {}) };
    },
    _map: m,
  };
}

const QUEUE_PREFIX = 'queue/';
const QUEUE_MAX_AGE = 14 * 24 * 3600 * 1000;

export function createQueue({ storage, send, target, warn = () => {}, delays = [1000, 3000, 9000], idleMs = 30000, now = Date.now }) {
  const jobs = []; // [{key, job, saved}]
  let seq = 0; let running = false; let closed = false; let timer = null;
  const sleepers = new Set();
  const tag = `${process.pid.toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const sleep = (ms) => new Promise((r) => {
    const t = setTimeout(() => { sleepers.delete(done); r(); }, ms);
    if (t.unref) t.unref();
    const done = () => { clearTimeout(t); r(); };
    sleepers.add(done);
  });
  const byKey = (a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);

  function add(job) {
    const key = `${QUEUE_PREFIX}${String(now()).padStart(15, '0')}-${tag}-${String(seq++).padStart(6, '0')}`;
    const value = { ...job, target, at: now() };
    const entry = { key, job: value };
    entry.saved = Promise.resolve().then(() => storage.set(key, value)).catch((e) => warn(`could not keep a sync for later: ${e.message}`));
    jobs.push(entry);
    kick();
    return entry.saved;
  }

  // Jobs left by an earlier run (same Core or store only). Very old ones are dropped.
  async function restore() {
    let after; let restored = 0;
    do {
      const page = await storage.scan({ prefix: QUEUE_PREFIX, after, limit: 200 });
      for (const e of page.entries || []) {
        if (jobs.some((j) => j.key === e.key)) continue;
        const v = e.value;
        if (!v || typeof v !== 'object' || !v.t || now() - (Number(v.at) || 0) > QUEUE_MAX_AGE) { await storage.remove(e.key); continue; }
        if (v.target !== target) continue; // another Core's jobs wait until that Core is used again
        jobs.push({ key: e.key, job: v, saved: Promise.resolve() });
        restored++;
      }
      after = page.next;
    } while (after);
    jobs.sort(byKey);
    kick();
    return restored;
  }

  function kick() { if (!running && !closed) run(); }

  async function run() {
    running = true;
    try {
      while (jobs.length && !closed) {
        const e = jobs[0];
        const r = await attempt(e.job);
        if (r === 'later') {
          if (!closed && !timer) { timer = setTimeout(() => { timer = null; kick(); }, idleMs); if (timer.unref) timer.unref(); }
          return;
        }
        jobs.shift();
        await e.saved;
        try { await storage.remove(e.key); } catch { /* sent anyway */ }
      }
    } finally { running = false; }
  }

  async function attempt(job) {
    for (let i = 0; ; i++) {
      try { await send(job); return 'sent'; } catch (err) {
        const s = err && err.status;
        if (s >= 400 && s < 500 && s !== 408 && s !== 429) { warn(`Teknik rejected a sync: ${err.message}`); return 'dropped'; }
        if (closed || i >= delays.length) return 'later';
        await sleep(delays[i]);
        if (closed) return 'later';
      }
    }
  }

  // Waits up to drainMs for the queue to empty, then stops; whatever is left stays in storage for next time.
  async function close({ drainMs = 3000 } = {}) {
    const until = now() + drainMs;
    while (jobs.length && running && now() < until) await new Promise((r) => setTimeout(r, 50)); // keeps the process up while draining
    closed = true;
    if (timer) { clearTimeout(timer); timer = null; }
    for (const s of sleepers) s();
    await Promise.all(jobs.map((j) => j.saved));
  }

  return { add, restore, close, pending: () => jobs.length, idle: () => !running, _jobs: jobs };
}

// ---- own-AI (local) mode: a store adapter in place of a Core ----
// Injected with the plugin option `store` (a module path whose `createStore(options)` or default export is the adapter,
// or the adapter object itself when the plugin is created in code). The adapter (implemented over the local store,
// WP-T4) provides:
//   linkConversation(externalId, {title?, conversation_id?, meta?}) -> conversation {id, ...}   (find, link or create)
//   getConversation(externalId, {messages: true}) -> conversation + messages[] (role, content, external_id)
//   importMessages(conversationId, messages) -> {imported}      (same message shape and idempotency as Core's /import)
//   getSettings() -> {instructions}
//   listMemories() -> [{id, text}]
//   runTool(name, args) -> {ok, result}                           (name: 'remember' or 'recall')
//   listConversations({limit, q})? -> [{id, title, source, updated_at}]   (optional, for /chats)
export const STORE_METHODS = ['linkConversation', 'getConversation', 'importMessages', 'getSettings', 'listMemories', 'runTool'];

export async function loadStore(spec, options = {}) {
  let store = spec;
  if (typeof spec === 'string') {
    const mod = await import(pathToFileURL(resolvePath(spec.replace(/^~(?=\/)/, homedir()))).href);
    const make = mod.createStore || (mod.default && mod.default.createStore);
    store = make ? await make(options) : mod.default;
  }
  const missing = STORE_METHODS.filter((m) => !store || typeof store[m] !== 'function');
  if (missing.length) throw new Error(`the local store is missing ${missing.join(', ')}`);
  return store;
}

// The same call(method, path, body) shape as the Core client, served by a store, so the rest of the plugin is shared.
export function clientFromStore(store) {
  const extOf = (p) => decodeURIComponent(p.split('?')[0].slice('/api/conversations/external/'.length));
  async function call(method, path, body) {
    const [p, qs] = path.split('?');
    const query = new URLSearchParams(qs || '');
    if (p.startsWith('/api/conversations/external/')) {
      if (method === 'PUT') return store.linkConversation(extOf(path), body || {});
      if (method === 'GET') {
        const c = await store.getConversation(extOf(path), { messages: query.get('messages') === '1' });
        if (!c) throw Object.assign(new Error('conversation not found'), { status: 404 });
        return c;
      }
    }
    let m = p.match(/^\/api\/conversations\/([^/]+)\/import$/);
    if (m && method === 'POST') return store.importMessages(decodeURIComponent(m[1]), (body && body.messages) || []);
    if (p === '/api/settings' && method === 'GET') return store.getSettings();
    if (p === '/api/memories' && method === 'GET') return { data: (await store.listMemories()) || [] };
    if (p === '/api/conversations' && method === 'GET' && store.listConversations) {
      return { data: (await store.listConversations({ limit: Number(query.get('limit')) || 50, q: query.get('q') || '' })) || [] };
    }
    if (p === '/api/status' && method === 'GET') return { mode: 'local', features: {} };
    m = p.match(/^\/api\/tools\/(remember|recall)\/run$/);
    if (m && method === 'POST') return store.runTool(m[1], (body && body.args) || {});
    throw NEEDS_CORE('This');
  }
  return { call };
}

// ---- live sharing (docs/contracts.md section 35) ----
// Shares one OpenCode session (the root session the user is in) with the user's own Core: OpenCode events become
// live events (POST /api/live/:id/events), and commands from the app (GET /api/live/:id/host, an SSE stream) become
// session.prompt, permission.reply and session.interrupt calls. Nothing here starts on its own: start() runs only
// for `teknik code --share` or /share. stop() (/unshare, exit) ends it; so does "Stop sharing" in the app or revoking
// the key (the Core closes the stream).
//
// hooks: prompt(sessionID, text), reply(sessionID, requestID, reply), interrupt(sessionID), createSession() -> id,
//        rootOf(sessionID) -> {root, child, agent}, notice(sessionID, text) (optional)
export const LIVE_EVENTS = ['session.inbox.enqueued', 'session.text.delta', 'session.text.ended', 'session.reasoning.delta',
  'session.tool.input.started', 'session.tool.called', 'session.tool.success', 'session.tool.failed', 'session.execution.started',
  'session.execution.succeeded', 'session.execution.failed', 'session.execution.interrupted', 'permission.asked',
  'permission.replied'];
const PREVIEW = 4000;
const preview = (v) => {
  const t = typeof v === 'string' ? v : v == null ? '' : (() => { try { return JSON.stringify(v); } catch { return String(v); } })();
  return t.length > PREVIEW ? t.slice(0, PREVIEW) : t;
};

// Reads an SSE body ({event, id, data}) from a fetch Response.
export async function* readSSE(body) {
  const dec = new TextDecoder();
  let buf = '';
  const reader = body.getReader ? body.getReader() : null;
  const chunks = reader ? { async *[Symbol.asyncIterator]() { for (;;) { const { value, done } = await reader.read(); if (done) return; yield value; } } } : body;
  for await (const chunk of chunks) {
    buf += typeof chunk === 'string' ? chunk : dec.decode(chunk, { stream: true });
    let i;
    while ((i = buf.search(/\r?\n\r?\n/)) >= 0) {
      const block = buf.slice(0, i);
      buf = buf.slice(i).replace(/^\r?\n\r?\n/, '');
      const ev = { event: 'message', id: null, data: [] };
      for (const line of block.split(/\r?\n/)) {
        if (line.startsWith('event:')) ev.event = line.slice(6).trim();
        else if (line.startsWith('id:')) ev.id = line.slice(3).trim();
        else if (line.startsWith('data:')) ev.data.push(line.slice(5).replace(/^ /, ''));
      }
      if (!ev.data.length) continue;
      try { yield { event: ev.event, id: ev.id, data: JSON.parse(ev.data.join('\n')) }; } catch { /* not JSON */ }
    }
  }
}

export function createLiveShare({ api, core, key, fetchImpl = globalThis.fetch, hooks, info = {}, warn = () => {},
  flushMs = 200, heartbeatMs = 45000, retryMs = [1000, 3000, 10000, 30000] }) {
  let id = null; let mode = null; let bound = null; let stopping = false;
  let hostAbort = null; let lastCmd = 0; let flushTimer = null; let beat = null; let posting = Promise.resolve();
  let outbox = []; let state = 'idle'; let restarting = null;
  const fromApp = new Map(); // text -> count of app messages still to see as user messages
  const appReplies = new Set(); // request ids the app answered
  const permSession = new Map(); // request id -> session id
  const toolNames = new Map(); // call id -> tool name

  const active = () => !!id;

  async function register() {
    const body = { kind: 'code', mode, title: info.title || `OpenCode in ${info.folder ? info.folder.split(/[\\/]/).filter(Boolean).pop() || info.folder : 'a terminal'}`,
      agent: { name: 'opencode', version: info.version || null } };
    if (info.folder) body.folder = info.folder;
    if (info.host) body.host = info.host;
    if (info.remote) body.remote = info.remote;
    if (info.conversationId) body.conversation_id = info.conversationId;
    const r = await api.call('POST', '/api/live', body);
    id = r.id; lastCmd = 0;
    queue({ type: 'hello', agent: 'opencode', version: info.version || '', folder: info.folder || '', host: info.host || '', model: info.model || '' });
    queue({ type: 'status', state });
    openHost();
    return r;
  }

  async function start(m = 'full', { sessionID } = {}) {
    if (active()) {
      if (m === mode) return { id, mode, already: true };
      await stop('mode_change');
    }
    mode = m === 'view' ? 'view' : 'full'; stopping = false;
    if (sessionID) {
      try { const k = await hooks.rootOf(sessionID); bound = k.root; } catch { bound = sessionID; }
    }
    const r = await register();
    if (!beat) { beat = setInterval(() => { if (active()) queue({ type: 'status', state }); }, heartbeatMs); if (beat.unref) beat.unref(); }
    return { id: r.id, mode: r.mode || mode };
  }

  // ---- events -> Core ----
  function queue(ev) {
    if (!active()) return;
    outbox.push(ev);
    if (outbox.length >= 50) flush();
    else if (!flushTimer) { flushTimer = setTimeout(flush, flushMs); if (flushTimer.unref) flushTimer.unref(); }
  }
  function flush() {
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
    if (!outbox.length || !id) return posting;
    const batch = outbox.splice(0, 200); const sid = id;
    posting = posting.then(async () => {
      try { await api.call('POST', `/api/live/${encodeURIComponent(sid)}/events`, { events: batch }); } catch (e) {
        if (e.status === 404 && id === sid && !stopping) await reshare();
        else if (e.status !== 404) warn(`live: could not send events (${e.message})`);
      }
    });
    if (outbox.length) return flush();
    return posting;
  }
  // The Core forgot the session (it restarted): share again with a new id.
  function reshare() {
    if (restarting) return restarting;
    const m = mode;
    closeHost(); id = null;
    restarting = (async () => {
      try { mode = m; await register(); warn('live: sharing again (the Core restarted)'); } catch (e) { warn(`live: could not share again (${e.message})`); }
      finally { restarting = null; }
    })();
    return restarting;
  }

  async function belongs(sid) {
    if (!sid) return null;
    let k;
    try { k = await hooks.rootOf(sid); } catch { k = { root: sid, child: false }; }
    if (!bound && !k.child) bound = k.root;
    return k.root === bound ? k : null;
  }

  async function onEvent(ev) {
    if (!active() || !ev || typeof ev.type !== 'string') return;
    const d = ev.data || {};
    const k = await belongs(d.sessionID);
    if (!k) return;
    const sub = k.child ? (k.agent || 'subagent') : undefined;
    const part = (x) => `${x.assistantMessageID || ''}:${x.ordinal ?? 0}`;
    switch (ev.type) {
      case 'session.inbox.enqueued': {
        if (k.child) return;
        const item = d.item || {};
        if (item.type !== 'user') return;
        const text = String((item.payload && item.payload.text) || '');
        if (!text.trim()) return;
        const n = fromApp.get(text) || 0;
        if (n) { if (n > 1) fromApp.set(text, n - 1); else fromApp.delete(text); }
        queue({ type: 'user_message', text, from: n ? 'app' : 'terminal' });
        return;
      }
      case 'session.text.delta': if (!k.child) queue({ type: 'text', part_id: part(d), delta: String(d.delta || '') }); return;
      case 'session.text.ended': if (!k.child) queue({ type: 'text_end', part_id: part(d) }); return;
      case 'session.reasoning.delta': if (!k.child) queue({ type: 'reasoning', part_id: part(d), delta: String(d.delta || '') }); return;
      // OpenCode 2.6.4 names the tool on input.started; tool.called carries the input but not always the name.
      case 'session.tool.input.started': if (d.name) toolNames.set(d.id, d.name); return;
      case 'session.tool.called': {
        const name = d.name || toolNames.get(d.id) || 'tool';
        toolNames.set(d.id, name);
        queue({ type: 'tool', call_id: String(d.id), name, input_preview: preview(d.input || {}), status: 'running', ...(sub ? { subagent: sub } : {}) });
        return;
      }
      case 'session.tool.success':
      case 'session.tool.failed': {
        const ok = ev.type === 'session.tool.success';
        const out = ok ? contentText(d.content) : contentText(d.error || d.content || d.message || 'failed');
        queue({ type: 'tool', call_id: String(d.id), name: toolNames.get(d.id) || d.name || 'tool', input_preview: '', status: ok ? 'ok' : 'error', output_preview: preview(out), ...(sub ? { subagent: sub } : {}) });
        toolNames.delete(d.id);
        return;
      }
      case 'session.execution.started': if (!k.child) { state = 'busy'; queue({ type: 'status', state }); } return;
      case 'session.execution.succeeded':
      case 'session.execution.failed':
      case 'session.execution.interrupted': if (!k.child) { state = 'idle'; queue({ type: 'status', state }); } return;
      case 'permission.asked':
        permSession.set(d.id, d.sessionID);
        queue({ type: 'permission', request_id: String(d.id), action: String(d.action || ''), resources: Array.isArray(d.resources) ? d.resources.map(String) : [], metadata_preview: preview(d.metadata || {}) });
        return;
      case 'permission.replied':
        permSession.delete(d.requestID);
        queue({ type: 'permission_resolved', request_id: String(d.requestID), reply: d.reply, by: appReplies.delete(d.requestID) ? 'app' : 'terminal' });
        return;
      default:
    }
  }

  // ---- commands from the Core ----
  async function sessionForInput() {
    if (bound) return bound;
    bound = await hooks.createSession();
    return bound;
  }
  async function onCommand(c) {
    if (!c || typeof c.seq !== 'number' || c.seq <= lastCmd) return; // each command once
    lastCmd = c.seq;
    try {
      if (c.type === 'message') {
        if (mode === 'view') return;
        const sid = await sessionForInput();
        fromApp.set(c.text, (fromApp.get(c.text) || 0) + 1);
        await hooks.prompt(sid, c.text);
      } else if (c.type === 'permission_reply') {
        if (mode === 'view') return;
        const sid = permSession.get(c.request_id) || bound;
        appReplies.add(c.request_id);
        await hooks.reply(sid, c.request_id, c.reply);
      } else if (c.type === 'interrupt') {
        if (mode === 'view' || !bound) return;
        await hooks.interrupt(bound);
      } else if (c.type === 'stop') {
        const sid = bound;
        end();
        if (hooks.notice && sid) await hooks.notice(sid, 'Sharing was stopped from the Teknik app. This session keeps running here.');
      }
    } catch (e) { warn(`live: ${c.type} failed (${e.message})`); }
  }

  function openHost() {
    const sid = id;
    const ac = new AbortController(); hostAbort = ac;
    (async () => {
      let attempt = 0;
      while (id === sid && !ac.signal.aborted) {
        let gone = false;
        try {
          const r = await fetchImpl(`${core}/api/live/${encodeURIComponent(sid)}/host${lastCmd ? `?after=${lastCmd}` : ''}`, {
            headers: { authorization: `Bearer ${key}`, accept: 'text/event-stream' }, signal: ac.signal });
          if (r.status === 404) gone = true;
          else if (r.status === 401 || r.status === 403) { warn('live: the Core refused this key; sharing stopped'); end(); return; }
          else if (r.ok && r.body) {
            attempt = 0;
            for await (const m of readSSE(r.body)) if (m.event === 'command') await onCommand(m.data);
          }
        } catch (e) { if (ac.signal.aborted) return; }
        if (id !== sid || ac.signal.aborted) return;
        if (gone) { if (!stopping) await reshare(); return; }
        await new Promise((res) => { const t = setTimeout(res, retryMs[Math.min(attempt++, retryMs.length - 1)]); if (t.unref) t.unref(); });
      }
    })();
  }
  function closeHost() { if (hostAbort) { hostAbort.abort(); hostAbort = null; } }

  // Local end: no more events or commands (the Core already ended it, or is being told).
  function end() {
    closeHost(); id = null; outbox = [];
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
    if (beat) { clearInterval(beat); beat = null; }
  }

  async function stop(reason = 'unshared') {
    if (!active()) return;
    stopping = true;
    const sid = id;
    outbox.push({ type: 'end', reason });
    await flush();
    await posting;
    if (id === sid) end();
  }

  return { start, stop, onEvent, onCommand, active, mode: () => mode, id: () => id, bound: () => bound, flush: () => flush() };
}
