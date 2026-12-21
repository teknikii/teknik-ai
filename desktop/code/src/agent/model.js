// The agent session as the panel shows it: OpenCode's events (or its stored messages, when a session is opened
// again) reduced to a list of items. No DOM, so it is tested in Node against a recorded OpenCode 2.6.4 run.
//
// Items, in order:
//   {kind:'user', id, text}
//   {kind:'text', id:'<assistant message id>:<ordinal>', text, done}
//   {kind:'reasoning', id, text, done}
//   {kind:'tool', id:<call id>, name, input, status:'pending'|'running'|'ok'|'error', output, metadata, shellID, error}
//   {kind:'permission', id, action, resources, save, callID, decision:null|'once'|'always'|'reject'}
//   {kind:'form', id, title, fields, state:'pending'|'answered'|'cancelled'}
//   {kind:'error', id, text}
// state.busy is true while the agent runs; state.agent is the OpenCode agent of the last step (build or plan).

export function emptyState(sessionID = null) {
  return { sessionID, items: [], busy: false, agent: null, title: null, version: 0 };
}

const textOf = (content) => (Array.isArray(content) ? content.filter((c) => c && c.type === 'text').map((c) => c.text).join('') : typeof content === 'string' ? content : '');

function find(state, kind, id) { return state.items.find((i) => i.kind === kind && i.id === id); }
function upsert(state, kind, id, init) {
  let it = find(state, kind, id);
  if (!it) { it = { kind, id, ...init }; state.items.push(it); }
  return it;
}

// Applies one OpenCode event. Returns true when the state changed. Events of other sessions are ignored.
export function applyEvent(state, ev) {
  if (!ev || typeof ev.type !== 'string') return false;
  const d = ev.data || {};
  const sid = d.sessionID || (d.form && d.form.sessionID) || (d.info && d.info.metadata && d.info.metadata.sessionID) || null;
  if (ev.type === 'shell.exited' || ev.type === 'shell.created') {
    // Shell events carry no session at the top level; they belong to the tool call that started them.
    const info = d.info || d;
    const tool = state.items.find((i) => i.kind === 'tool' && i.shellID && i.shellID === info.id) ||
      (info.metadata && info.metadata.callID ? find(state, 'tool', info.metadata.callID) : null);
    if (!tool) return false;
    if (ev.type === 'shell.created') { tool.shellID = info.id; tool.shellRunning = true; }
    else { tool.shellRunning = false; if (typeof d.exit === 'number') tool.exit = d.exit; }
    state.version++; return true;
  }
  if (!sid || (state.sessionID && sid !== state.sessionID)) return false;
  switch (ev.type) {
    case 'session.inbox.enqueued': {
      const item = d.item || {};
      if (item.type !== 'user') return false;
      upsert(state, 'user', d.inboxID, { text: (item.payload && item.payload.text) || '' });
      break;
    }
    case 'session.execution.started': state.busy = true; break;
    case 'session.execution.succeeded': state.busy = false; closeOpen(state); break;
    case 'session.execution.interrupted': state.busy = false; closeOpen(state, 'Stopped'); break;
    case 'session.execution.failed':
      state.busy = false; closeOpen(state);
      state.items.push({ kind: 'error', id: ev.id || `e${state.items.length}`, text: (d.error && d.error.message) || 'The agent stopped with an error.' });
      break;
    case 'session.step.failed':
      state.items.push({ kind: 'error', id: ev.id || `e${state.items.length}`, text: (d.error && d.error.message) || 'The model call failed.' });
      break;
    case 'session.error':
      state.items.push({ kind: 'error', id: ev.id || `e${state.items.length}`, text: (d.error && d.error.message) || d.message || 'Something went wrong in the agent.' });
      break;
    case 'session.step.started': if (d.agent) state.agent = d.agent; break;
    case 'session.renamed': state.title = d.title || state.title; break;
    case 'session.text.started': upsert(state, 'text', `${d.assistantMessageID}:${d.ordinal}`, { text: '', done: false }); break;
    case 'session.text.delta': { const it = upsert(state, 'text', `${d.assistantMessageID}:${d.ordinal}`, { text: '', done: false }); it.text += d.delta || ''; break; }
    case 'session.text.ended': { const it = upsert(state, 'text', `${d.assistantMessageID}:${d.ordinal}`, { text: '', done: false }); if (typeof d.text === 'string') it.text = d.text; it.done = true; break; }
    case 'session.reasoning.started': upsert(state, 'reasoning', `${d.assistantMessageID}:${d.ordinal}`, { text: '', done: false }); break;
    case 'session.reasoning.delta': { const it = upsert(state, 'reasoning', `${d.assistantMessageID}:${d.ordinal}`, { text: '', done: false }); it.text += d.delta || ''; break; }
    case 'session.reasoning.ended': { const it = upsert(state, 'reasoning', `${d.assistantMessageID}:${d.ordinal}`, { text: '', done: false }); if (typeof d.text === 'string') it.text = d.text; it.done = true; break; }
    case 'session.tool.input.started': upsert(state, 'tool', d.id, { name: d.name, input: null, status: 'pending', output: '', metadata: null }); break;
    case 'session.tool.called': { const it = upsert(state, 'tool', d.id, { name: d.name || null, status: 'pending', output: '', metadata: null }); it.input = d.input || it.input || {}; it.status = 'running'; break; }
    case 'session.tool.progress': {
      const it = find(state, 'tool', d.id); if (!it) return false;
      if (d.metadata && d.metadata.shellID) { it.shellID = d.metadata.shellID; }
      if (d.metadata) it.metadata = { ...(it.metadata || {}), ...d.metadata };
      break;
    }
    case 'session.tool.success': {
      const it = upsert(state, 'tool', d.id, { name: null, input: {}, metadata: null });
      it.status = 'ok'; it.output = textOf(d.content); it.metadata = { ...(it.metadata || {}), ...(d.metadata || {}) }; it.shellRunning = false;
      if (typeof (d.metadata || {}).exit === 'number') it.exit = d.metadata.exit;
      break;
    }
    case 'session.tool.failed': {
      const it = upsert(state, 'tool', d.id, { name: null, input: {}, metadata: null });
      it.status = 'error'; it.error = (d.error && d.error.message) || 'failed'; it.output = textOf(d.content) || it.output || ''; it.shellRunning = false;
      if (d.metadata) it.metadata = { ...(it.metadata || {}), ...d.metadata };
      break;
    }
    case 'permission.asked':
      upsert(state, 'permission', d.id, { action: d.action, resources: d.resources || [], save: d.save || [], callID: (d.source && d.source.id) || null, decision: null });
      break;
    case 'permission.replied': { const it = find(state, 'permission', d.requestID); if (!it) return false; it.decision = d.reply || 'once'; break; }
    case 'form.created': { const f = d.form || {}; upsert(state, 'form', f.id, { title: f.title || '', fields: f.fields || [], state: 'pending' }); break; }
    case 'form.replied': { const it = find(state, 'form', d.id); if (!it) return false; it.state = 'answered'; break; }
    case 'form.cancelled': { const it = find(state, 'form', d.id); if (!it) return false; it.state = 'cancelled'; break; }
    default: return false;
  }
  state.version++;
  return true;
}

// When a run ends, anything still open is settled (a tool with no result was stopped).
function closeOpen(state, why = null) {
  for (const it of state.items) {
    if ((it.kind === 'text' || it.kind === 'reasoning') && !it.done) it.done = true;
    if (it.kind === 'tool' && (it.status === 'pending' || it.status === 'running')) { it.status = 'error'; it.error = why || 'Did not finish'; it.shellRunning = false; }
    if (it.kind === 'permission' && !it.decision) it.decision = 'expired';
  }
}

// A stored session (GET /api/session/:id/message, newest first) as items, for opening a session again.
export function fromMessages(sessionID, list) {
  const state = emptyState(sessionID);
  const msgs = Array.isArray(list) ? list.slice().reverse() : [];
  for (const m of msgs) {
    if (m.type === 'user') state.items.push({ kind: 'user', id: m.id, text: m.text || (m.payload && m.payload.text) || '' });
    else if (m.type === 'assistant') {
      if (m.agent) state.agent = m.agent;
      let n = 0;
      for (const c of m.content || []) {
        if (c.type === 'text') state.items.push({ kind: 'text', id: `${m.id}:${n++}`, text: c.text || '', done: true });
        else if (c.type === 'reasoning') state.items.push({ kind: 'reasoning', id: `${m.id}:r${n++}`, text: c.text || '', done: true });
        else if (c.type === 'tool') {
          const s = c.state || {};
          const ok = s.status === 'completed';
          state.items.push({ kind: 'tool', id: c.id, name: c.name, input: s.input || {}, status: ok ? 'ok' : s.status === 'error' || s.status === 'failed' ? 'error' : 'error',
            output: textOf(s.content), metadata: s.metadata || null, error: ok ? null : ((s.error && s.error.message) || 'Did not finish'),
            exit: s.metadata && typeof s.metadata.exit === 'number' ? s.metadata.exit : undefined });
        }
      }
    }
  }
  state.version++;
  return state;
}

// ---------- what a tool card says ----------

const str = (v) => (typeof v === 'string' ? v : '');
// The file a tool works on, relative to the project when it can be.
export function toolFile(it) { const i = it.input || {}; return str(i.path) || str(i.filePath) || str(i.file) || ''; }

// {verb, target, kind} for the card title. kind: read, write, edit, shell, search, web, other.
export function describeTool(it) {
  const i = it.input || {};
  switch (it.name) {
    case 'read': return { kind: 'read', verb: it.status === 'ok' ? 'Read' : 'Reading', target: toolFile(it) };
    case 'write': return { kind: 'write', verb: it.status === 'ok' ? 'Wrote' : 'Writing', target: toolFile(it) };
    case 'edit': case 'patch': return { kind: 'edit', verb: it.status === 'ok' ? 'Edited' : 'Editing', target: toolFile(it) || filesOf(it).join(', ') };
    case 'shell': case 'bash': return { kind: 'shell', verb: it.status === 'ok' ? 'Ran' : 'Running', target: str(i.command) };
    case 'glob': return { kind: 'search', verb: 'Listed files', target: str(i.pattern) };
    case 'grep': return { kind: 'search', verb: 'Searched for', target: str(i.pattern) || str(i.query) };
    case 'websearch': return { kind: 'web', verb: 'Searched the web for', target: str(i.query) };
    case 'webfetch': return { kind: 'web', verb: 'Read', target: str(i.url) };
    case 'subagent': return { kind: 'other', verb: 'Asked a helper', target: str(i.description) || str(i.prompt).slice(0, 80) };
    default: return { kind: 'other', verb: 'Used', target: it.name || 'a tool' };
  }
}

function filesOf(it) { const f = it.metadata && Array.isArray(it.metadata.files) ? it.metadata.files : []; return f.map((x) => x.file).filter(Boolean); }

// The diff of a write or edit as [{file, status, lines:[{type:'add'|'del'|'ctx'|'hunk', text}], additions, deletions}].
// Edits come with OpenCode's unified patch in metadata.files; a write shows its whole content as added lines.
export function toolDiffs(it) {
  if (it.name === 'write') {
    const content = str((it.input || {}).content);
    const lines = content.replace(/\n$/, '').split('\n').map((text) => ({ type: 'add', text }));
    return [{ file: toolFile(it), status: 'added', lines, additions: lines.length, deletions: 0 }];
  }
  const files = it.metadata && Array.isArray(it.metadata.files) ? it.metadata.files : [];
  return files.map((f) => ({ file: f.file, status: f.status || 'modified', additions: f.additions || 0, deletions: f.deletions || 0, lines: parsePatch(f.patch || '') }));
}

export function parsePatch(patch) {
  const out = [];
  for (const line of String(patch).split('\n')) {
    if (/^(Index:|====|--- |\+\+\+ )/.test(line)) continue;
    if (line.startsWith('@@')) out.push({ type: 'hunk', text: line });
    else if (line.startsWith('+')) out.push({ type: 'add', text: line.slice(1) });
    else if (line.startsWith('-')) out.push({ type: 'del', text: line.slice(1) });
    else if (line.startsWith(' ')) out.push({ type: 'ctx', text: line.slice(1) });
    else if (line.startsWith('\\')) continue;
  }
  return out;
}

// Files a finished tool changed (relative or absolute as OpenCode gave them), so the editor can reload them.
export function changedFiles(it) {
  if (it.status !== 'ok') return [];
  if (it.name === 'write') return [toolFile(it)].filter(Boolean);
  if (it.name === 'edit' || it.name === 'patch') { const f = filesOf(it); return f.length ? f : [toolFile(it)].filter(Boolean); }
  return [];
}

// The conversation as the Code view's history (history.js toRows input): user, assistant (text + tool calls) and
// tool messages, in order. Used to mirror the session into Teknik's chat history.
export function historyMessages(state) {
  const out = []; let cur = null;
  const flush = () => { if (cur) { out.push(cur); for (const t of cur.pendingTools) out.push(t); delete cur.pendingTools; cur = null; } };
  for (const it of state.items) {
    if (it.kind === 'user') { flush(); out.push({ role: 'user', content: it.text }); continue; }
    if (it.kind === 'text') {
      if (cur && cur.pendingTools.length) flush();
      if (!cur) cur = { role: 'assistant', content: '', tool_calls: [], pendingTools: [] };
      cur.content += (cur.content ? '\n\n' : '') + it.text; continue;
    }
    if (it.kind === 'tool' && (it.status === 'ok' || it.status === 'error')) {
      if (!cur) cur = { role: 'assistant', content: '', tool_calls: [], pendingTools: [] };
      cur.tool_calls.push({ id: it.id, name: it.name, arguments: it.input || {} });
      cur.pendingTools.push({ role: 'tool', tool_call_id: it.id, name: it.name, content: it.status === 'ok' ? it.output : `Error: ${it.error || 'failed'}`, ok: it.status === 'ok' });
    }
  }
  flush();
  return out.map((m) => (m.role === 'assistant' && !m.tool_calls.length ? { role: 'assistant', content: m.content } : m));
}

// RD3: what a file was before OpenCode's change, from the file after it and the unified patch it reported (the
// patch run backwards). Null when the patch does not fit the file (changed again since), so the caller skips the
// review marks rather than showing a wrong one.
export function beforeFromPatch(after, patch) {
  const lines = String(after).split('\n');
  const hunks = [];
  let cur = null;
  for (const line of String(patch).split('\n')) {
    const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (m) { cur = { newStart: Number(m[3]), body: [] }; hunks.push(cur); continue; }
    if (!cur || /^(Index:|====|--- |\+\+\+ )/.test(line) || line.startsWith('\\')) continue;
    if (line.startsWith('+')) cur.body.push(['+', line.slice(1)]);
    else if (line.startsWith('-')) cur.body.push(['-', line.slice(1)]);
    else if (line.startsWith(' ') || line === '') cur.body.push([' ', line.slice(1)]);
  }
  if (!hunks.length) return null;
  // Apply from the bottom so earlier line numbers stay right.
  for (const h of hunks.reverse()) {
    while (h.body.length && h.body[h.body.length - 1][0] === ' ' && h.body[h.body.length - 1][1] === '' && h.body.length > 1) {
      // a trailing blank context line from the split; keep it only if the file has it
      const at = Math.max(0, h.newStart - 1) + h.body.filter((b) => b[0] !== '-').length - 1;
      if (lines[at] === '') break;
      h.body.pop();
    }
    const start = Math.max(0, h.newStart - 1);
    const newSide = h.body.filter((b) => b[0] !== '-').map((b) => b[1]);
    const oldSide = h.body.filter((b) => b[0] !== '+').map((b) => b[1]);
    for (let i = 0; i < newSide.length; i++) if (lines[start + i] !== newSide[i]) return null;
    lines.splice(start, newSide.length, ...oldSide);
  }
  return lines.join('\n');
}

// Ctrl+L quotes: "[file, lines a to b]" and the selection in a fence, then the message. splitQuote reads it back
// for the bubble (one quote shown as a link; further quotes stay in the text).
export function quoteText(q) {
  const where = q.from === q.to ? `line ${q.from}` : `lines ${q.from} to ${q.to}`;
  const fence = q.text.includes('```') ? '````' : '```';
  return `[${q.file}, ${where}]\n${fence}\n${q.text}\n${fence}`;
}
export function splitQuote(text) {
  const m = /^\[([^\]\n]+), (?:line (\d+)|lines (\d+) to (\d+))\]\n(`{3,4})\n([\s\S]*?)\n\5(?:\n\n)?([\s\S]*)$/.exec(String(text));
  if (!m) return null;
  const from = Number(m[2] || m[3]); const to = Number(m[2] || m[4]);
  return { file: m[1], from, to, quoted: m[6], rest: m[7] };
}
