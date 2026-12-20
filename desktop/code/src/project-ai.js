// Project mode for the AI panel: the model explores the project through read-only tools (list, read, search)
// and proposes edits to one or more files with `propose_edit`. Nothing touches disk until the user reviews:
// each file can be reviewed change by change in the editor, or accepted / rejected as a whole.
// When connected to a Teknik Core, its web_search and fetch_url tools are offered too (only those the Core has).

export const MAX_ROUNDS = 12;
const READ_CAP = 60000;

export const TOOLS = [
  { name: 'list_dir', description: 'List a folder in the project. Path is relative to the project root ("." for the root).', parameters: { type: 'object', properties: { path: { type: 'string' } } } },
  { name: 'read_file', description: 'Read a text file from the project (path relative to the project root).', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } },
  { name: 'search', description: 'Search all project files for text. Returns file:line: text matches.', parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } },
  { name: 'propose_edit', description: 'Propose the COMPLETE new content of one file (new or existing). The user reviews every change before it is saved. Call once per file.', parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' }, summary: { type: 'string', description: 'One short sentence: what changed in this file' } }, required: ['path', 'content'] } },
];
export const CORE_TOOLS = [
  { name: 'web_search', description: 'Search the web (through your Teknik Core).', parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } },
  { name: 'fetch_url', description: 'Read a public web page (through your Teknik Core).', parameters: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] } },
];

// Resolve a project-relative path, refusing anything that leaves the project.
export function resolveIn(root, rel) {
  const r = String(rel || '.').replace(/\\/g, '/').trim();
  if (/^([A-Za-z]:)?\//.test(r) || r.startsWith('~')) throw new Error(`use a path inside the project, not ${rel}`);
  const out = [];
  for (const seg of r.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') { if (!out.length) throw new Error(`${rel} is outside the project`); out.pop(); continue; }
    out.push(seg);
  }
  return { abs: out.length ? `${root}/${out.join('/')}` : root, rel: out.join('/') || '.' };
}

// Rough +added / -removed line counts (multiset of lines), good enough for a summary.
export function lineStats(before, after) {
  const count = (t) => { const m = new Map(); for (const l of String(t || '').split('\n')) m.set(l, (m.get(l) || 0) + 1); return m; };
  const a = count(before); const b = count(after); let add = 0; let del = 0;
  for (const [l, n] of b) add += Math.max(0, n - (a.get(l) || 0));
  for (const [l, n] of a) del += Math.max(0, n - (b.get(l) || 0));
  if (!before) del = 0;
  return { add, del };
}

export function systemPrompt({ root, openRel, topLevel }) {
  return [
    "You are Teknik Code's project assistant inside the user's editor. Work like a careful senior engineer.",
    `The project root is ${root}. Top level: ${topLevel.join(', ') || '(empty)'}.`,
    openRel ? `The file open in the editor is ${openRel}.` : 'No file is open.',
    'Use the tools to look around before changing anything: list_dir, search, read_file. Read every file before you edit it.',
    'To change files, call propose_edit once per file with the COMPLETE new content. Never paste whole files in your reply text.',
    'Keep everything you were not asked to change exactly as it is. When you are done, reply with a short summary of what you proposed and why.',
  ].join('\n');
}

// Runs the tool loop. io: {adapter, root, readOpen(abs) -> text|null, coreTool(name,args) -> string|null}
// ui: {onText(text), onTool(name, args, result), onProposal(p)}. Returns {text, proposals}.
// coreTools: the CORE_TOOLS entries to offer ([] without a Core). useCore: true is the older way to offer all of them.
export async function runProject({ streamChat, provider, model, messages, system, io, ui, signal, useCore, coreTools }) {
  const tools = [...TOOLS, ...(Array.isArray(coreTools) ? coreTools : useCore ? CORE_TOOLS : [])];
  const proposals = new Map();
  let finalText = '';
  for (let round = 0; round < MAX_ROUNDS; round++) {
    let text = ''; const calls = [];
    for await (const ev of streamChat(provider, { model, system, messages, tools, signal })) {
      if (ev.type === 'text') { text += ev.text; ui.onText(text); }
      else if (ev.type === 'tool_call') calls.push(ev);
      else if (ev.type === 'error') throw new Error(ev.message);
    }
    finalText = text;
    messages.push({ role: 'assistant', content: text, tool_calls: calls.length ? calls.map((c) => ({ id: c.id, name: c.name, arguments: c.arguments })) : undefined });
    if (!calls.length) break;
    for (const c of calls) {
      let result; let ok = true;
      try { result = await runTool(c, { io, proposals, ui }); } catch (e) { ok = false; result = `Error: ${e.message || e}`; }
      ui.onTool(c.name, c.arguments || {}, result, ok);
      messages.push({ role: 'tool', tool_call_id: c.id, content: String(result).slice(0, READ_CAP + 2000), ok });
    }
    if (signal && signal.aborted) break;
  }
  return { text: finalText, proposals: [...proposals.values()] };
}

async function runTool(c, { io, proposals, ui }) {
  const a = c.arguments || {};
  if (c.bad) throw new Error('the tool arguments were not valid JSON');
  const { adapter, root } = io;
  switch (c.name) {
    case 'list_dir': {
      const { abs, rel } = resolveIn(root, a.path || '.');
      const items = await adapter.listDir(abs);
      return items.length ? items.map((i) => (i.dir ? `${i.name}/` : i.name)).join('\n') : `(${rel} is empty)`;
    }
    case 'read_file': {
      const { abs, rel } = resolveIn(root, a.path);
      const open = io.readOpen ? io.readOpen(abs) : null;
      const text = open !== null && open !== undefined ? open : await adapter.readFile(abs);
      return text.length > READ_CAP ? `${text.slice(0, READ_CAP)}\n[${rel} truncated at ${READ_CAP} characters]` : text;
    }
    case 'search': {
      const q = String(a.query || '').trim(); if (!q) throw new Error('empty query');
      const hits = await adapter.search(root, q, { max: 200 });
      return hits.length ? hits.map((h) => `${resolveRel(root, h.path)}:${h.line}: ${h.text.trim()}`).join('\n') : 'No matches.';
    }
    case 'propose_edit': {
      const { abs, rel } = resolveIn(root, a.path);
      if (rel === '.') throw new Error('give a file path');
      if (typeof a.content !== 'string') throw new Error('content must be the full file text');
      let original = null;
      try { const open = io.readOpen ? io.readOpen(abs) : null; original = open !== null && open !== undefined ? open : await adapter.readFile(abs); } catch { original = null; }
      if (original !== null && original === a.content) return `No change: ${rel} already has that content.`;
      const p = { path: abs, rel, original, content: a.content, summary: String(a.summary || ''), state: 'pending', stats: lineStats(original, a.content) };
      proposals.set(abs, p); ui.onProposal(p);
      return `Recorded the proposed ${original === null ? 'new file' : 'edit'} for ${rel}. The user will review it.`;
    }
    case 'web_search':
    case 'fetch_url': {
      const r = await io.coreTool(c.name, a);
      if (r === null) throw new Error('not connected to a Teknik Core');
      return r;
    }
    default: throw new Error(`unknown tool ${c.name}`);
  }
}

const resolveRel = (root, p) => (p.startsWith(root) ? p.slice(root.length + 1) : p);
