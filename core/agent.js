'use strict';
// One assistant turn: call the model, run any tools it asks for (with approval where needed),
// feed results back, repeat until it answers. Used by the HTTP API and by schedules.
const db = require('./db');
const upstream = require('./upstream');
const tools = require('./tools');
const files = require('./files');
const settings = require('./settings');
const nodes = require('./nodes');
const dyntools = require('./dyntools');
const projects = require('./projects');
const { parseSSE } = require('./sse');

const MAX_ROUNDS = 8;
const APPROVAL_TIMEOUT_MS = 10 * 60 * 1000;
const pending = new Map(); // `${convId}:${callId}` -> resolve(bool)

function resolveApproval(convId, callId, approve) {
  const k = `${convId}:${callId}`;
  const r = pending.get(k);
  if (!r) return false;
  pending.delete(k); r(!!approve);
  return true;
}

function waitApproval(convId, callId, signal) {
  const k = `${convId}:${callId}`;
  return new Promise((resolve) => {
    const done = (v) => { clearTimeout(t); pending.delete(k); resolve(v); };
    const t = setTimeout(() => done(false), APPROVAL_TIMEOUT_MS);
    pending.set(k, done);
    if (signal) signal.addEventListener('abort', () => done(false), { once: true });
  });
}

function partsText(c) {
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.filter((p) => p.type === 'text').map((p) => p.text).join('\n');
  return '';
}

async function buildSystem(user, conv) {
  const s = await settings.get(user.userId);
  const mem = await db.query('SELECT text FROM memories WHERE user_id = $1 ORDER BY id DESC LIMIT 60', [user.userId]);
  const lines = [
    "You are Teknik, the owner's private AI assistant. You run on the owner's own hardware.",
    `Today is ${new Date().toISOString().slice(0, 10)}. Answer directly and use markdown when it helps.`,
  ];
  if (conv.mode === 'cowork') {
    const n = nodes.pickToolNode('pc_shell');
    lines.push(n
      ? `Hands-on mode: you can work on the owner's computer (through their Teknik Engine) inside the workspace folder ${n.capabilities.workspace || '~/TeknikWork'} with the pc_* tools. Say briefly what you will do, then do it step by step, and check your work.`
      : 'Hands-on mode is on, but no Teknik Engine with computer tools is online, so those tools are unavailable right now. Say so if the task needs them.');
  }
  if (s.instructions) lines.push(`The owner's instructions:\n${s.instructions}`);
  if (mem.rows.length) lines.push(`Things you remember about the owner:\n${mem.rows.map((m) => `- ${m.text}`).reverse().join('\n')}`);
  if (conv.project_id) { const pc = await projects.context(conv.project_id); if (pc) lines.push(pc); }
  if (conv.system_prompt) lines.push(conv.system_prompt);
  return lines.join('\n\n');
}

// Rebuild the OpenAI message list from storage. Images only for the last 4 user messages.
async function buildMessages(user, conv) {
  const r = await db.query(
    `SELECT role, content, tool_calls, tool_call_id, name, partial, crew_id FROM messages WHERE conversation_id = $1 ORDER BY id`, [conv.id]);
  const rows = r.rows.filter((m) => !(m.role === 'assistant' && m.partial && !partsText(m.content) && !m.tool_calls));
  const userIdx = rows.map((m, i) => (m.role === 'user' ? i : -1)).filter((i) => i >= 0);
  const keepImages = new Set(userIdx.slice(-4));
  const out = [{ role: 'system', content: await buildSystem(user, conv) }];
  for (let i = 0; i < rows.length; i++) {
    const m = rows[i];
    if (m.role === 'user') {
      let c = m.content;
      if (Array.isArray(c)) c = keepImages.has(i) ? await files.inlineImages(user.userId, c) : c.map((p) => (p.type === 'image_url' ? { type: 'text', text: '[earlier image]' } : p));
      out.push({ role: 'user', content: c });
    } else if (m.role === 'assistant') {
      let text = partsText(m.content);
      // Crew room: what other crew members said is labelled with their name.
      if (conv.crewNames && m.crew_id && String(m.crew_id) !== String(conv.crewSelf || '')) text = `[${conv.crewNames.get(String(m.crew_id)) || 'Crewmate'} said] ${text}`;
      const msg = { role: 'assistant', content: text };
      if (m.tool_calls && m.tool_calls.length) msg.tool_calls = m.tool_calls.map((t) => ({ id: t.id, type: 'function', function: { name: t.name, arguments: JSON.stringify(t.arguments || {}) } }));
      out.push(msg);
    } else if (m.role === 'tool') {
      out.push({ role: 'tool', tool_call_id: m.tool_call_id, content: partsText(m.content) });
    }
  }
  // Drop tool calls that never got a result (e.g. the turn was cancelled), or the model server rejects the history.
  const answered = new Set(out.filter((m) => m.role === 'tool').map((m) => m.tool_call_id));
  for (const m of out) if (m.tool_calls) { m.tool_calls = m.tool_calls.filter((t) => answered.has(t.id)); if (!m.tool_calls.length) delete m.tool_calls; }
  return out;
}

async function readError(up) {
  let text = ''; for await (const c of up.body) text += Buffer.from(c).toString('utf8');
  try { return JSON.parse(text).error.message || text; } catch { return text; }
}

async function saveMessage(convId, m) {
  const r = await db.query(
    `INSERT INTO messages (conversation_id, role, content, reasoning, model, usage, partial, tool_calls, tool_call_id, name, ok, crew_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
    [convId, m.role, JSON.stringify(m.content ?? ''), m.reasoning || null, m.model || null, m.usage || null, !!m.partial,
      m.tool_calls ? JSON.stringify(m.tool_calls) : null, m.tool_call_id || null, m.name || null, m.ok === undefined ? null : !!m.ok, m.crew_id || null]);
  return r.rows[0].id;
}

/**
 * Run one turn after the user message has been saved.
 * emit(event, data) receives the SSE events from the contract. allowApprovals=false denies approval tools.
 * Returns {message_id, content, reasoning, usage, partial, model, via, tool_events} or throws {status} before any output.
 * Crew hooks (all optional): extraTools [{name, description, parameters, needsApproval, run(args, ctx)}],
 * toolFilter(name) -> bool for MCP/plugin tools, approvalPolicy(call, needs) -> 'allow'|'ask'|'deny',
 * onApprovalResult(call, approved), speakerId (crew member id saved on this turn's messages).
 */
async function runTurn({ user, conv, model, options = {}, emit = () => {}, signal, allowApprovals = true, onStart,
  extraTools = [], toolFilter = null, approvalPolicy = null, onApprovalResult = null, speakerId = null }) {
  const s = await settings.get(user.userId);
  const enabled = Array.isArray(conv.tools) ? conv.tools : tools.defaultTools(conv.mode);
  // MCP servers and plugins add tools on top of the built-in ones (Phase 4).
  let dyn = await dyntools.forUser(user.userId).catch((e) => { console.error('[agent] extra tools', e.message); return []; });
  if (toolFilter) dyn = dyn.filter((t) => toolFilter(t.name));
  dyn = [...dyn, ...extraTools];
  const dynByName = new Map(dyn.map((t) => [t.name, t]));
  const toolSchema = [...tools.schemaFor(enabled), ...dyn.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }))];
  const messages = await buildMessages(user, conv);
  const toolEvents = [];
  let started = false; let last = null; let totalUsage = null;

  for (let round = 0; round < MAX_ROUNDS; round++) {
    const body = { ...options, model, messages, stream: true, stream_options: { include_usage: true } };
    if (toolSchema.length) body.tools = toolSchema;
    let up;
    try { up = await upstream.send('/v1/chat/completions', body, signal, { userId: user.userId }); } catch (e) {
      if (!started) throw e;
      emit('error', { message: e.message }); return { ...(last || {}), partial: true, error: e.message, tool_events: toolEvents };
    }
    if (up.status >= 400) {
      const msg = `model backend error: ${await readError(up)}`.slice(0, 2000);
      if (!started) throw Object.assign(new Error(msg), { status: up.status, type: 'upstream_error' });
      emit('error', { message: msg }); return { ...(last || {}), partial: true, error: msg, tool_events: toolEvents };
    }
    if (!started) { started = true; if (onStart) onStart(up); }

    let text = ''; let reasoning = ''; let usage = null; let failed = null;
    const calls = []; // by index
    try {
      for await (const ev of parseSSE(up.body)) {
        if (ev.error) { failed = ev.error.message || 'model error'; break; }
        if (ev.usage) usage = ev.usage;
        const d = ev.choices && ev.choices[0] && ev.choices[0].delta;
        if (!d) continue;
        const r = d.reasoning_content || d.reasoning;
        if (r) { reasoning += r; emit('reasoning', { text: r }); }
        if (d.content) { text += d.content; emit('delta', { text: d.content }); }
        for (const tc of d.tool_calls || []) {
          const i = tc.index ?? calls.length;
          const c = calls[i] || (calls[i] = { id: null, name: '', args: '' });
          if (tc.id) c.id = tc.id;
          if (tc.function && tc.function.name) c.name += tc.function.name;
          if (tc.function && tc.function.arguments) c.args += tc.function.arguments;
        }
      }
    } catch (e) { failed = e.message; }

    if (usage) totalUsage = usage;
    const aborted = !!(signal && signal.aborted);
    const toolCalls = calls.filter(Boolean).map((c, i) => {
      let args = {}; let bad = null;
      try { args = c.args ? JSON.parse(c.args) : {}; } catch { bad = c.args; }
      return { id: c.id || `call_${Date.now()}_${i}`, name: c.name, arguments: args, bad };
    });
    const stored = toolCalls.length && !failed && !aborted ? toolCalls.map(({ id, name, arguments: a }) => ({ id, name, arguments: a })) : null;
    const id = await saveMessage(conv.id, { role: 'assistant', content: text, reasoning, model: up.target, usage, partial: !!failed || aborted, tool_calls: stored, crew_id: speakerId });
    await db.query('UPDATE conversations SET updated_at = now() WHERE id = $1', [conv.id]);
    last = { message_id: id, content: text, reasoning: reasoning || null, usage: totalUsage, partial: !!failed || aborted, model: up.target, via: up.via };

    if (failed) { emit('error', { message: failed, ...last }); return { ...last, error: failed, tool_events: toolEvents }; }
    if (aborted || !stored) break;

    messages.push({ role: 'assistant', content: text, tool_calls: stored.map((t) => ({ id: t.id, type: 'function', function: { name: t.name, arguments: JSON.stringify(t.arguments) } })) });
    for (const call of toolCalls) {
      const extra = dynByName.get(call.name);
      let needs = extra ? extra.needsApproval : (tools.NEEDS_APPROVAL.has(call.name) && !s.auto_approve.includes(call.name));
      let policy = needs ? 'ask' : 'allow';
      if (approvalPolicy && call.bad === null) { policy = await approvalPolicy(call, needs); needs = policy === 'ask'; }
      emit('tool_call', { call_id: call.id, name: call.name, arguments: call.arguments, needs_approval: needs, ...(extra ? { source: extra.source } : {}) });
      let result;
      if (call.bad !== null) result = { ok: false, result: `Your arguments were not valid JSON: ${String(call.bad).slice(0, 200)}` };
      else if (!extra && (!enabled.includes(call.name) || !tools.DEFS[call.name])) result = { ok: false, result: `Tool ${call.name} is not available here.` };
      else if (policy === 'deny') result = { ok: false, result: 'This action is not allowed here. It was not run.' };
      else if (needs && !allowApprovals) result = { ok: false, result: 'This action needs the owner to approve it, which is not possible here. It was not run.' };
      else {
        let approved = true;
        if (needs) {
          emit('approval_required', { call_id: call.id, name: call.name, arguments: call.arguments });
          approved = await waitApproval(conv.id, call.id, signal);
          if (onApprovalResult) await onApprovalResult(call, approved);
        }
        const run = extra ? () => extra.run(call.arguments, { userId: user.userId, signal, conv }) : () => tools.run(call.name, call.arguments, { userId: user.userId, signal, convId: conv.id });
        result = approved ? await run() : { ok: false, result: 'The owner denied this action. Do not retry it; ask what they want instead.' };
      }
      const ev = { call_id: call.id, name: call.name, ok: result.ok, result: result.result.length > 4000 ? result.result.slice(0, 4000) + '...' : result.result };
      if (result.file) ev.file = result.file;
      emit('tool_result', ev);
      toolEvents.push({ ...ev, arguments: call.arguments });
      const content = result.file ? [{ type: 'text', text: result.result }, { type: 'image_url', image_url: { url: result.file.url } }] : result.result;
      await saveMessage(conv.id, { role: 'tool', content, tool_call_id: call.id, name: call.name, ok: result.ok, crew_id: speakerId });
      messages.push({ role: 'tool', tool_call_id: call.id, content: result.result });
      if (signal && signal.aborted) break;
    }
    if (signal && signal.aborted) break;
  }
  emit('done', last);
  return { ...last, tool_events: toolEvents };
}

module.exports = { runTurn, resolveApproval, waitApproval, buildMessages, partsText };
