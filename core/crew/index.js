'use strict';
// Teknik Crew: persistent named AI members. Each member has a job, a personality, a face, an allowed
// tool list, their own notes, their own thread, routines (schedules and watchers) and a share of the
// task board. The crew room is one conversation where several members talk with the owner.
// Members run on the same agent loop as every chat (core/agent.js), with crew hooks for extra tools,
// tool filtering and approvals that land on the task board.
const db = require('../db');
const agent = require('../agent');
const tools = require('../tools');
const dyntools = require('../dyntools');
const upstream = require('../upstream');
const settings = require('../settings');
const when = require('./when');
const { isFace } = require('./faces');
const { MEMBER_TEMPLATES, ROUTINE_TEMPLATES } = require('./templates');
const { startSSE, sendEvent } = require('../sse');
const { json, error, clientGone } = require('../http');

const NOTE_MAX = 20;
const NOTE_LEN = 300;
const MAX_HOPS = 2;
const MAX_MEMBERS = 30;
const EVENT_TYPES = ['mail', 'calendar', 'schedule', 'webhook'];
const ALL_WORDS = new Set(['crew', 'everyone', 'team', 'all', 'everybody', 'yall', "y'all"]);

const bad = (msg, status = 400, type = 'invalid_request') => Object.assign(new Error(msg), { status, type });

function notify(userId, payload) {
  try { const push = require('../push'); if (push && typeof push.notify === 'function') return Promise.resolve(push.notify(userId, payload)).catch(() => {}); }
  catch { /* push module not installed yet */ }
  return Promise.resolve();
}

/* ---------------- members ---------------- */

// Letters and numbers in any script. Node built without ICU (nodejs-mobile, Teknik Core on Android) cannot compile
// \p{...} property escapes, so there the check falls back to ASCII letters and digits plus any non-ASCII character
// that is not a space or punctuation from the general, CJK or full-width punctuation blocks.
const NAME_RE = (() => { try { return new RegExp("^[\\p{L}\\p{N}][\\p{L}\\p{N} '._-]*$", 'u'); } catch { return null; } })();
const NAME_PUNCT = /[\s\u00a0-\u00bf\u00d7\u00f7\u2000-\u206f\u2190-\u2bff\u3000-\u303f\uff00-\uff0f\uff1a-\uff20]/;
const nameChar = (c) => /[0-9A-Za-z]/.test(c) || (c.codePointAt(0) > 0x7f && !NAME_PUNCT.test(c));
function nameOk(name, { unicode = !!NAME_RE } = {}) {
  if (unicode && NAME_RE) return NAME_RE.test(name);
  const chars = [...name];
  return chars.length > 0 && nameChar(chars[0]) && chars.every((c) => nameChar(c) || " '._-".includes(c));
}

function cleanName(n) {
  const name = String(n || '').trim().replace(/\s+/g, ' ');
  if (!name) throw bad('name required');
  if (name.length > 32) throw bad('name is too long (32 characters max)');
  if (!nameOk(name)) throw bad('use letters, numbers, spaces, dots, dashes or apostrophes in the name');
  if (ALL_WORDS.has(name.toLowerCase())) throw bad(`"${name}" is reserved for talking to the whole crew`);
  return name;
}

function cleanTools(list) {
  if (!Array.isArray(list)) throw bad('tools must be a list of tool names');
  return [...new Set(list.map((t) => String(t).trim()).filter((t) => /^[a-zA-Z0-9_*-]{1,80}$/.test(t)))].slice(0, 100);
}

function cleanNotes(list) {
  if (!Array.isArray(list)) throw bad('notes must be a list');
  const out = list.map((n) => String(n || '').trim()).filter(Boolean);
  if (out.length > NOTE_MAX) throw bad(`a member keeps at most ${NOTE_MAX} notes`);
  if (out.some((n) => n.length > NOTE_LEN)) throw bad(`each note is at most ${NOTE_LEN} characters`);
  return out;
}

function memberFields(b, partial) {
  const f = {};
  if (!partial || 'name' in b) f.name = cleanName(b.name);
  if ('role' in b || !partial) f.role = String(b.role || '').trim().slice(0, 80);
  if ('personality' in b || !partial) f.personality = String(b.personality || '').trim().slice(0, 2000);
  if ('face' in b || !partial) { const face = b.face || 'hook'; if (!isFace(face)) throw bad('unknown face'); f.face = face; }
  if ('model' in b) f.model = b.model ? String(b.model).slice(0, 120) : null;
  if ('tools' in b) f.tools = JSON.stringify(cleanTools(b.tools));
  if ('notes' in b) f.notes = JSON.stringify(cleanNotes(b.notes));
  if ('always_allow' in b) f.always_allow = JSON.stringify(cleanTools(b.always_allow));
  if ('enabled' in b) f.enabled = !!b.enabled;
  if ('template' in b) f.template = b.template ? String(b.template).slice(0, 40) : null;
  return f;
}

async function listMembers(userId) {
  return (await db.query('SELECT * FROM crew_members WHERE user_id = $1 ORDER BY id', [userId])).rows;
}

async function getMember(userId, id) {
  if (!/^\d+$/.test(String(id))) return null;
  return (await db.query('SELECT * FROM crew_members WHERE id = $1 AND user_id = $2', [id, userId])).rows[0] || null;
}

async function createMember(userId, b) {
  let base = {};
  if (b.template) {
    base = MEMBER_TEMPLATES.find((t) => t.id === b.template);
    if (!base) throw bad('unknown template');
  }
  const merged = { ...base, ...b, template: b.template || null };
  if (!('tools' in b) && base.tools) merged.tools = base.tools;
  const count = (await db.query('SELECT count(*)::int AS n FROM crew_members WHERE user_id = $1', [userId])).rows[0].n;
  if (count >= MAX_MEMBERS) throw bad(`a crew has at most ${MAX_MEMBERS} members`);
  const f = memberFields(merged, false);
  try {
    const r = await db.query(
      `INSERT INTO crew_members (user_id, name, role, personality, face, model, tools, notes, template)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
      [userId, f.name, f.role, f.personality, f.face, f.model ?? null, f.tools || '[]', f.notes || '[]', f.template ?? null]);
    return r.rows[0];
  } catch (e) {
    if (e.code === '23505') throw bad(`you already have a crew member called ${f.name}`, 409, 'conflict');
    throw e;
  }
}

async function updateMember(userId, id, b) {
  const m = await getMember(userId, id);
  if (!m) throw bad('crew member not found', 404, 'not_found');
  const f = memberFields(b, true);
  const keys = Object.keys(f);
  if (!keys.length) return m;
  const sets = keys.map((k, i) => `${k} = $${i + 3}`);
  try {
    const r = await db.query(`UPDATE crew_members SET ${sets.join(', ')}, updated_at = now() WHERE id = $1 AND user_id = $2 RETURNING *`, [id, userId, ...keys.map((k) => f[k])]);
    if (f.name && f.name !== m.name) await db.query('UPDATE conversations SET title = $2 WHERE crew_id = $1', [id, f.name]);
    return r.rows[0];
  } catch (e) {
    if (e.code === '23505') throw bad(`you already have a crew member called ${f.name}`, 409, 'conflict');
    throw e;
  }
}

async function deleteMember(userId, id) {
  const r = await db.query('DELETE FROM crew_members WHERE id = $1 AND user_id = $2', [id, userId]);
  if (!r.rowCount) throw bad('crew member not found', 404, 'not_found');
}

async function setStatus(memberId, status) {
  await db.query('UPDATE crew_members SET status = $2 WHERE id = $1', [memberId, status]).catch(() => {});
}

async function settle(memberId) {
  const w = await db.query(`SELECT 1 FROM crew_tasks WHERE member_id = $1 AND status = 'waiting_approval' LIMIT 1`, [memberId]);
  await setStatus(memberId, w.rowCount ? 'waiting' : 'idle');
}

/* ---------------- threads ---------------- */

async function memberThread(userId, member) {
  const r = await db.query('SELECT * FROM conversations WHERE crew_id = $1 AND user_id = $2 ORDER BY created_at LIMIT 1', [member.id, userId]);
  if (r.rowCount) return r.rows[0];
  const c = await db.query(`INSERT INTO conversations (user_id, title, model, source, crew_id) VALUES ($1, $2, $3, 'crew', $4) RETURNING *`,
    [userId, member.name, member.model || 'main', member.id]);
  return c.rows[0];
}

async function roomThread(userId) {
  const r = await db.query('SELECT * FROM conversations WHERE user_id = $1 AND crew_room ORDER BY created_at LIMIT 1', [userId]);
  if (r.rowCount) return r.rows[0];
  const c = await db.query(`INSERT INTO conversations (user_id, title, source, crew_room) VALUES ($1, 'Crew room', 'crew', true) RETURNING *`, [userId]);
  return c.rows[0];
}

/* ---------------- tools and prompt ---------------- */

function allowedFn(member) {
  const pats = Array.isArray(member.tools) ? member.tools : [];
  return (name) => pats.some((p) => (p.endsWith('*') ? name.startsWith(p.slice(0, -1)) : p === name));
}

function builtinsFor(member) {
  const ok = allowedFn(member);
  return Object.keys(tools.DEFS).filter(ok);
}

// Every tool name this member could use right now (built-in ones that are up, plus MCP/plugin/connector tools).
async function availableToolNames(userId, member) {
  const ok = allowedFn(member);
  const avail = tools.availability({ userId }); // only this user's computers (contracts section 31)
  const names = builtinsFor(member).filter((n) => avail[n] !== false);
  const dyn = await dyntools.forUser(userId).catch(() => []);
  for (const t of dyn) if (ok(t.name)) names.push(t.name);
  return names;
}

async function personaPrompt(userId, member, { room = false, crewmates = [] } = {}) {
  const lines = [
    `In this conversation you are ${member.name}${member.role ? `, the owner's ${member.role}` : ''}, a member of the owner's Teknik Crew.`,
  ];
  if (member.personality) lines.push(`How you work: ${member.personality}`);
  const notes = Array.isArray(member.notes) ? member.notes : [];
  if (notes.length) lines.push(`Your own notes (keep them up to date with crew_note_add and crew_note_remove):\n${notes.map((n, i) => `${i + 1}. ${n}`).join('\n')}`);
  else lines.push('You can keep short notes for yourself with crew_note_add.');
  const others = crewmates.filter((c) => c.id !== member.id && c.enabled);
  if (others.length) lines.push(`Your crewmates: ${others.map((c) => `${c.name}${c.role ? ` (${c.role})` : ''}`).join(', ')}. If a request is clearly another member's job, hand it over with hand_to_crewmate.`);
  if (room) lines.push('This is the crew room: the owner and several crew members talk here. Lines that start with [Name said] were written by a crewmate. Answer only for yourself, briefly, and do not repeat what a crewmate already said.');
  lines.push('Use crew_task_add to put follow-ups on the task board. Anything that acts outside this chat (sending mail, running commands, changing files) waits for the owner\'s approval. Keep answers short and plain.');
  return lines.join('\n\n');
}

/* ---------------- running a member ---------------- */

const liveTasks = new Map(); // `${convId}:${callId}` -> task id

async function addTask(userId, memberId, t) {
  const r = await db.query(
    `INSERT INTO crew_tasks (user_id, member_id, title, detail, status, created_by, approval, conversation_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
    [userId, memberId || null, String(t.title).slice(0, 200), String(t.detail || '').slice(0, 4000), t.status || 'open', t.created_by || 'owner', t.approval ? JSON.stringify(t.approval) : null, t.conversation_id || null]);
  return r.rows[0];
}

function crewTools({ user, member, hops, chain, crewmates }) {
  const out = [
    {
      name: 'crew_note_add', source: { kind: 'crew' }, needsApproval: false,
      description: `Save a short note in your own memory (max ${NOTE_LEN} characters, ${NOTE_MAX} notes). Use it for facts you will need later.`,
      parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
      run: async (args) => {
        const text = String(args.text || '').trim().slice(0, NOTE_LEN);
        if (!text) return { ok: false, result: 'nothing to note' };
        const cur = (await getMember(user.userId, member.id)) || member;
        const notes = Array.isArray(cur.notes) ? cur.notes : [];
        if (notes.length >= NOTE_MAX) return { ok: false, result: `Your notes are full (${NOTE_MAX}). Remove one with crew_note_remove first.` };
        await db.query('UPDATE crew_members SET notes = $2 WHERE id = $1', [member.id, JSON.stringify([...notes, text])]);
        return { ok: true, result: `Noted: ${text}` };
      },
    },
    {
      name: 'crew_note_remove', source: { kind: 'crew' }, needsApproval: false,
      description: 'Remove one of your notes by its number.',
      parameters: { type: 'object', properties: { number: { type: 'integer' } }, required: ['number'] },
      run: async (args) => {
        const cur = (await getMember(user.userId, member.id)) || member;
        const notes = Array.isArray(cur.notes) ? [...cur.notes] : [];
        const i = Number(args.number) - 1;
        if (!(i >= 0 && i < notes.length)) return { ok: false, result: 'no note with that number' };
        const [gone] = notes.splice(i, 1);
        await db.query('UPDATE crew_members SET notes = $2 WHERE id = $1', [member.id, JSON.stringify(notes)]);
        return { ok: true, result: `Removed: ${gone}` };
      },
    },
    {
      name: 'crew_task_add', source: { kind: 'crew' }, needsApproval: false,
      description: 'Put a task on the crew task board (for yourself or the owner to follow up).',
      parameters: { type: 'object', properties: { title: { type: 'string' }, detail: { type: 'string' } }, required: ['title'] },
      run: async (args) => {
        const title = String(args.title || '').trim();
        if (!title) return { ok: false, result: 'a task needs a title' };
        const t = await addTask(user.userId, member.id, { title, detail: args.detail, created_by: 'member' });
        return { ok: true, result: `Task #${t.id} added: ${t.title}` };
      },
    },
  ];
  const others = crewmates.filter((c) => c.enabled && c.id !== member.id && !chain.includes(String(c.id)));
  if (hops < MAX_HOPS && others.length) {
    out.push({
      name: 'hand_to_crewmate', source: { kind: 'crew' }, needsApproval: false,
      description: `Hand a request to a crewmate whose job fits better, and get their answer back. Crewmates: ${others.map((c) => `${c.name}${c.role ? ` (${c.role})` : ''}`).join(', ')}.`,
      parameters: { type: 'object', properties: { name: { type: 'string' }, message: { type: 'string' } }, required: ['name', 'message'] },
      run: async (args, ctx) => {
        const target = others.find((c) => c.name.toLowerCase() === String(args.name || '').trim().toLowerCase());
        if (!target) return { ok: false, result: `No crewmate called ${args.name} can take this. Pick one of: ${others.map((c) => c.name).join(', ')}.` };
        const msg = String(args.message || '').trim();
        if (!msg) return { ok: false, result: 'say what you need from them' };
        const thread = await memberThread(user.userId, target);
        await db.query(`INSERT INTO messages (conversation_id, role, content) VALUES ($1, 'user', $2)`, [thread.id, JSON.stringify(`[${member.name} handed this to you] ${msg}`)]);
        try {
          const r = await runMember({ user, member: target, conv: thread, hops: hops + 1, chain: [...chain, String(member.id)], signal: ctx && ctx.signal });
          return { ok: !r.error, result: r.error ? `${target.name} could not answer: ${r.error}` : `${target.name} answered: ${r.content || '(no text)'}` };
        } catch (e) {
          return { ok: false, result: `${target.name} could not answer: ${e.message}` };
        }
      },
    });
  }
  return out;
}

/**
 * Run one turn for a member in a conversation whose user message is already saved.
 * Returns agent.runTurn's result. Approvals go to the task board; Always allow skips them.
 */
async function runMember({ user, member, conv, emit = () => {}, signal, allowApprovals = true, hops = 0, chain = [], room = false, onStart, model }) {
  const crewmates = await listMembers(user.userId);
  const persona = await personaPrompt(user.userId, member, { room, crewmates });
  const builtins = builtinsFor(member);
  const ok = allowedFn(member);
  const s = await settings.get(user.userId);
  const convObj = {
    ...conv,
    system_prompt: [conv.system_prompt, persona].filter(Boolean).join('\n\n'),
    tools: builtins,
    mode: builtins.some((t) => t.startsWith('pc_')) ? 'cowork' : 'chat',
    crewSelf: String(member.id),
    crewNames: new Map(crewmates.map((c) => [String(c.id), c.name])),
  };
  const always = new Set(Array.isArray(member.always_allow) ? member.always_allow : []);
  const approvalPolicy = async (call, needs) => {
    if (!needs) return 'allow';
    if (always.has(call.name)) return 'allow';
    const t = await addTask(user.userId, member.id, {
      title: `${member.name} wants to use ${call.name}`,
      detail: JSON.stringify(call.arguments || {}).slice(0, 4000),
      status: 'waiting_approval', created_by: 'member',
      approval: { tool: call.name, arguments: call.arguments || {}, call_id: call.id, conversation_id: conv.id, live: true },
      conversation_id: conv.id,
    });
    liveTasks.set(`${conv.id}:${call.id}`, t.id);
    await setStatus(member.id, 'waiting');
    notify(user.userId, { title: `${member.name} needs your OK`, body: `Use ${call.name}?`, url: '/crew/tasks' });
    return 'ask';
  };
  const onApprovalResult = async (call, approved) => {
    const k = `${conv.id}:${call.id}`;
    const taskId = liveTasks.get(k); liveTasks.delete(k);
    if (!taskId) return;
    const t = (await db.query('SELECT * FROM crew_tasks WHERE id = $1', [taskId])).rows[0];
    if (!t) return;
    if (approved) await db.query(`UPDATE crew_tasks SET status = 'done', result = COALESCE(result, 'Allowed'), updated_at = now() WHERE id = $1`, [taskId]);
    else if (t.status === 'waiting_approval') {
      // Nobody answered in time (or it was denied outside the crew): it stays on the board, no longer live.
      await db.query(`UPDATE crew_tasks SET approval = approval || '{"live": false}'::jsonb, updated_at = now() WHERE id = $1`, [taskId]);
    }
    await setStatus(member.id, 'working');
  };
  await setStatus(member.id, 'working');
  try {
    return await agent.runTurn({
      user, conv: convObj, model: model || member.model || s.default_model || conv.model || 'main', emit, signal, allowApprovals, onStart,
      extraTools: crewTools({ user, member, hops, chain: [...chain, String(member.id)], crewmates }),
      toolFilter: ok, approvalPolicy, onApprovalResult, speakerId: member.id,
    });
  } finally {
    await settle(member.id);
  }
}

/* ---------------- addressing and routing (crew room) ---------------- */

// "Ava, ..." / "Ava and Max: ..." / "crew, ..." -> {members, rest}. Names only count at the start.
function parseAddress(text, members) {
  const t = String(text || '').trim();
  const m = t.match(/^(?:hey |hi |ok |okay )?([^,:]{1,80})[,:]\s*([\s\S]*)$/i);
  if (!m) return null;
  const tokens = m[1].split(/\s*(?:,|&|\band\b|\+)\s*/i).map((x) => x.trim().replace(/^@/, '')).filter(Boolean);
  if (!tokens.length) return null;
  const enabled = members.filter((x) => x.enabled);
  const picked = [];
  for (const tok of tokens) {
    const low = tok.toLowerCase();
    if (ALL_WORDS.has(low)) { picked.push(...enabled); continue; }
    const hit = enabled.find((x) => x.name.toLowerCase() === low);
    if (!hit) return null; // not a pure list of names: treat as unaddressed
    picked.push(hit);
  }
  const uniq = [...new Map(picked.map((x) => [x.id, x])).values()];
  return uniq.length ? { members: uniq.slice(0, 6), rest: m[2] } : null;
}

// One cheap model call picks who answers an unaddressed message. Falls back to the first member.
async function route(user, members, text) {
  const enabled = members.filter((x) => x.enabled);
  if (enabled.length <= 1) return enabled.slice(0, 1);
  const s = await settings.get(user.userId);
  const list = enabled.map((x) => `- ${x.name}: ${x.role || 'crew member'}`).join('\n');
  try {
    const up = await upstream.send('/v1/chat/completions', {
      model: s.default_model || 'main', stream: false, max_tokens: 20, temperature: 0,
      messages: [
        { role: 'system', content: `Pick who on the crew should answer the owner's message. Crew:\n${list}\nReply with only the name of the one best member (or two names separated by a comma if it truly needs both). No other words.` },
        { role: 'user', content: String(text).slice(0, 2000) },
      ],
    }, AbortSignal.timeout(20000), { userId: user.userId });
    let raw = ''; for await (const c of up.body) raw += Buffer.from(c).toString('utf8');
    if (up.status < 400) {
      const reply = String((JSON.parse(raw).choices?.[0]?.message?.content) || '').toLowerCase();
      const picked = enabled.filter((x) => new RegExp(`\\b${x.name.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(reply));
      if (picked.length) return picked.slice(0, 2);
    }
  } catch { /* fall back below */ }
  return enabled.slice(0, 1);
}

/* ---------------- sending (hooked from /api/conversations/:id/messages) ---------------- */

function titleOf(content) {
  const t = typeof content === 'string' ? content : (Array.isArray(content) ? content.filter((p) => p.type === 'text').map((p) => p.text).join(' ') : '');
  return t.replace(/\s+/g, ' ').trim();
}

async function sendHandler(req, res, conv, b) {
  const user = req.user;
  const stream = b.stream !== false;
  const signal = clientGone(req, res);
  const emit = stream ? (ev, data) => sendEvent(res, ev, data) : () => {};
  if (conv.crew_id) {
    const member = await getMember(user.userId, conv.crew_id);
    if (!member) return error(res, 404, 'crew member not found', 'not_found');
    const userMsg = await db.query(`INSERT INTO messages (conversation_id, role, content) VALUES ($1, 'user', $2) RETURNING id`, [conv.id, JSON.stringify(b.content)]);
    let result;
    try {
      result = await runMember({
        user, member, conv, emit, signal, allowApprovals: stream, model: b.model || undefined,
        onStart: (up) => { if (stream) { startSSE(res); sendEvent(res, 'start', { conversation_id: conv.id, user_message_id: userMsg.rows[0].id, model: up.target, via: up.via, member: { id: member.id, name: member.name, face: member.face } }); } },
      });
    } catch (e) {
      if (e.status === 499 || signal.aborted) return;
      return error(res, e.status || 502, e.message, e.type || 'upstream_error');
    }
    if (stream) return res.end();
    if (result.error) return error(res, 502, result.error, 'upstream_error');
    return json(res, 200, { ...result, member_id: member.id });
  }

  // Crew room
  const members = await listMembers(user.userId);
  if (!members.some((x) => x.enabled)) return error(res, 400, 'Hire a crew member first.', 'invalid_request');
  const addr = parseAddress(titleOf(b.content), members);
  const userMsg = await db.query(`INSERT INTO messages (conversation_id, role, content) VALUES ($1, 'user', $2) RETURNING id`, [conv.id, JSON.stringify(b.content)]);
  await db.query('UPDATE conversations SET updated_at = now() WHERE id = $1', [conv.id]);
  const targets = addr ? addr.members : await route(user, members, titleOf(b.content));
  if (stream) {
    startSSE(res);
    sendEvent(res, 'start', { conversation_id: conv.id, user_message_id: userMsg.rows[0].id, members: targets.map((x) => x.id), addressed: !!addr });
  }
  const replies = [];
  for (const member of targets) {
    if (signal.aborted) break;
    emit('speaker', { member_id: member.id, name: member.name, face: member.face, role: member.role });
    try {
      const fresh = (await db.query('SELECT * FROM conversations WHERE id = $1', [conv.id])).rows[0];
      const r = await runMember({ user, member, conv: fresh, emit, signal, allowApprovals: stream, room: true });
      replies.push({ member_id: member.id, name: member.name, content: r.content, error: r.error || null, message_id: r.message_id });
    } catch (e) {
      if (signal.aborted) break;
      emit('error', { message: e.message, member_id: member.id });
      replies.push({ member_id: member.id, name: member.name, error: e.message });
    }
  }
  if (stream) { emit('room_done', { replies: replies.map((r) => ({ member_id: r.member_id, message_id: r.message_id || null })) }); return res.end(); }
  return json(res, 200, { replies });
}

/* ---------------- tasks and approvals ---------------- */

async function decideTask(user, task, decision) {
  if (!['refuse', 'once', 'always'].includes(decision)) throw bad('decision must be refuse, once or always');
  if (task.status !== 'waiting_approval' || !task.approval) throw bad('this task is not waiting for approval', 409, 'conflict');
  const a = task.approval;
  const member = task.member_id ? await getMember(user.userId, task.member_id) : null;
  if (decision === 'always' && member) {
    const always = new Set(Array.isArray(member.always_allow) ? member.always_allow : []);
    always.add(a.tool);
    await db.query('UPDATE crew_members SET always_allow = $2, updated_at = now() WHERE id = $1', [member.id, JSON.stringify([...always])]);
  }
  if (decision === 'refuse') {
    await db.query(`UPDATE crew_tasks SET status = 'refused', result = 'Refused by the owner', updated_at = now() WHERE id = $1`, [task.id]);
    agent.resolveApproval(a.conversation_id, a.call_id, false);
    if (member) await settle(member.id);
    return { status: 'refused', live: !!a.live };
  }
  // Allow: if the member is still waiting on this call, let the turn continue.
  await db.query(`UPDATE crew_tasks SET status = 'done', result = $2, updated_at = now() WHERE id = $1`, [task.id, decision === 'always' ? 'Allowed (always)' : 'Allowed once']);
  if (agent.resolveApproval(a.conversation_id, a.call_id, true)) return { status: 'done', live: true };
  // Nobody is waiting any more: run the action now and let the member pick the thread back up.
  const result = await runApprovedAction(user, member, a);
  await db.query('UPDATE crew_tasks SET result = $2, updated_at = now() WHERE id = $1', [task.id, `Allowed and run: ${result.result}`.slice(0, 4000)]);
  if (member && a.conversation_id) {
    await db.query(`INSERT INTO messages (conversation_id, role, content) VALUES ($1, 'user', $2)`,
      [a.conversation_id, JSON.stringify(`[The owner approved ${a.tool}. It ran${result.ok ? '' : ' but failed'}. Result:]\n${String(result.result).slice(0, 4000)}\n\nContinue from here.`)]);
    const conv = (await db.query('SELECT * FROM conversations WHERE id = $1', [a.conversation_id])).rows[0];
    if (conv) runMember({ user, member, conv, room: !!conv.crew_room }).catch((e) => console.error('[crew] resume', e.message));
  }
  return { status: 'done', live: false, result: result.result };
}

async function runApprovedAction(user, member, a) {
  try {
    if (tools.DEFS[a.tool]) return await tools.run(a.tool, a.arguments || {}, { userId: user.userId, convId: a.conversation_id || null });
    const dyn = await dyntools.forUser(user.userId);
    const t = dyn.find((x) => x.name === a.tool);
    if (!t) return { ok: false, result: `${a.tool} is not available any more` };
    return await t.run(a.arguments || {}, { userId: user.userId });
  } catch (e) { return { ok: false, result: e.message }; }
}

/* ---------------- routines ---------------- */

function routineFields(b, partial) {
  const f = {};
  if (!partial || 'name' in b) { f.name = String(b.name || '').trim().slice(0, 80); if (!f.name) throw bad('routine name required'); }
  if (!partial || 'kind' in b) { f.kind = b.kind; if (!['schedule', 'watch'].includes(f.kind)) throw bad('kind must be schedule or watch'); }
  if ('prompt' in b || !partial) f.prompt = String(b.prompt || '').trim().slice(0, 4000);
  if ('tz' in b) { f.tz = String(b.tz || 'UTC'); if (!when.validTz(f.tz)) throw bad('unknown time zone'); }
  if ('when' in b || 'when_text' in b) {
    let c; try { c = when.toCron(b.when ?? b.when_text); } catch (e) { throw bad(e.message); }
    f.cron = c.cron; f.when_text = c.text;
  }
  if ('watch' in b) {
    const ws = Array.isArray(b.watch) ? b.watch.map(String) : [];
    if (ws.some((x) => !EVENT_TYPES.includes(x))) throw bad(`watch types are ${EVENT_TYPES.join(', ')}`);
    f.watch = JSON.stringify([...new Set(ws)]);
  }
  if ('enabled' in b) f.enabled = !!b.enabled;
  if ('options' in b) {
    const o = b.options && typeof b.options === 'object' ? b.options : {};
    const topics = Array.isArray(o.topics) ? o.topics.map((x) => String(x).trim().slice(0, 80)).filter(Boolean).slice(0, 8) : [];
    f.options = JSON.stringify({ topics });
  }
  return f;
}

async function createRoutine(userId, b) {
  const member = await getMember(userId, b.member_id);
  if (!member) throw bad('crew member not found', 404, 'not_found');
  let base = {};
  if (b.template) { base = ROUTINE_TEMPLATES.find((t) => t.id === b.template); if (!base) throw bad('unknown routine template'); }
  const merged = { ...base, ...b };
  if (merged.kind === 'schedule' && !('when' in merged) && !('when_text' in merged)) throw bad('say when this routine runs');
  const f = routineFields(merged, false);
  if (f.kind === 'schedule' && !f.prompt && b.template !== 'morning_brief') throw bad('say what the routine should do');
  if (f.kind === 'watch' && !('watch' in f)) f.watch = '[]';
  const tz = f.tz || 'UTC';
  const next = f.kind === 'schedule' ? when.nextRun(f.cron, tz) : null;
  const r = await db.query(
    `INSERT INTO crew_routines (user_id, member_id, name, kind, when_text, cron, tz, watch, prompt, template, options, enabled, next_run_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`,
    [userId, member.id, f.name, f.kind, f.when_text || null, f.cron || null, tz, f.watch || '[]', f.prompt || '', b.template || null, f.options || JSON.stringify(base.options || {}), f.enabled ?? true, next]);
  return r.rows[0];
}

async function updateRoutine(userId, id, b) {
  const r0 = (await db.query('SELECT * FROM crew_routines WHERE id = $1 AND user_id = $2', [Number(id) || 0, userId])).rows[0];
  if (!r0) throw bad('routine not found', 404, 'not_found');
  const f = routineFields(b, true);
  const m = { ...r0, ...f };
  const next = m.kind === 'schedule' && m.cron && m.enabled ? when.nextRun(m.cron, m.tz) : null;
  const r = await db.query(
    `UPDATE crew_routines SET name=$2, when_text=$3, cron=$4, tz=$5, watch=$6, prompt=$7, options=$8, enabled=$9, next_run_at=$10 WHERE id=$1 RETURNING *`,
    [r0.id, m.name, m.when_text, m.cron, m.tz, typeof m.watch === 'string' ? m.watch : JSON.stringify(m.watch || []), m.prompt, typeof m.options === 'string' ? m.options : JSON.stringify(m.options || {}), m.enabled, next]);
  return r.rows[0];
}

function localDay(tz) {
  return new Intl.DateTimeFormat('en-US', { timeZone: when.validTz(tz) ? tz : 'UTC', weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' }).format(new Date());
}

// The Morning brief builds its prompt from what this member can reach right now.
async function briefPrompt(user, member, routine) {
  const names = await availableToolNames(user.userId, member);
  const has = (p) => names.some((n) => n.startsWith(p));
  const tasks = (await db.query(`SELECT id, title, status FROM crew_tasks WHERE user_id = $1 AND status IN ('open','waiting_approval') ORDER BY updated_at DESC LIMIT 10`, [user.userId])).rows;
  const topics = (routine.options && Array.isArray(routine.options.topics)) ? routine.options.topics : [];
  const parts = [`Write my morning brief for ${localDay(routine.tz)}. Keep it short: a few lines per section, most important first. Use these sections, in this order, and leave out any section that has nothing in it:`];
  if (has('cal_')) parts.push('- Today: use your calendar tools to list today\'s events with times.');
  if (has('mail_')) parts.push('- Mail: use your mail tools to find unread mail that matters from the last day. One line each, who and what they need.');
  parts.push(tasks.length
    ? `- Open tasks (from the crew task board):\n${tasks.map((t) => `  - #${t.id} ${t.title}${t.status === 'waiting_approval' ? ' (waiting for your OK)' : ''}`).join('\n')}`
    : '- Open tasks: there are none, say so in one line.');
  if (topics.length && names.includes('web_search')) parts.push(`- News: search the web for today's news on ${topics.join(', ')} and give the two or three items that matter, with links.`);
  parts.push('End with one line: the single most useful thing to do first today.');
  return parts.join('\n');
}

async function runRoutine(routine, { event = null, manual = false } = {}) {
  const claim = await db.query('UPDATE crew_routines SET running = true WHERE id = $1 AND running = false RETURNING id', [routine.id]);
  if (!claim.rowCount) return { ok: false, status: 'already running' };
  let status = 'ok'; let content = null;
  try {
    const u = (await db.query('SELECT id, name FROM users WHERE id = $1', [routine.user_id])).rows[0];
    const user = { userId: u.id, userName: u.name };
    const member = await getMember(user.userId, routine.member_id);
    if (!member || !member.enabled) throw new Error('the crew member is off or gone');
    const thread = await memberThread(user.userId, member);
    let text;
    if (routine.template === 'morning_brief') text = await briefPrompt(user, member, routine);
    else text = routine.prompt;
    if (event) {
      const data = event.data === undefined ? '' : `\n\nDetails:\n${(typeof event.data === 'string' ? event.data : JSON.stringify(event.data, null, 1)).slice(0, 4000)}`;
      text = `[Event: ${event.type}] ${String(event.summary || '').slice(0, 500)}${data}\n\n${text}`;
    }
    const label = `[Routine: ${routine.name}${manual ? ', run now' : ''}]`;
    await db.query(`INSERT INTO messages (conversation_id, role, content) VALUES ($1, 'user', $2)`, [thread.id, JSON.stringify(`${label}\n${text}`)]);
    const r = await runMember({ user, member, conv: thread, allowApprovals: true });
    if (r.error) status = `error: ${r.error}`.slice(0, 300);
    content = r.content || '';
    if (!r.error && content) notify(user.userId, { title: `${member.name}: ${routine.name}`, body: content.replace(/\s+/g, ' ').slice(0, 180), url: `/crew/${member.id}` });
  } catch (e) {
    status = `error: ${e.message}`.slice(0, 300);
  } finally {
    let next = null;
    if (routine.kind === 'schedule' && routine.cron) { try { next = when.nextRun(routine.cron, routine.tz); } catch { /* bad cron */ } }
    await db.query('UPDATE crew_routines SET running = false, last_run_at = now(), last_status = $2, next_run_at = COALESCE($3, next_run_at) WHERE id = $1', [routine.id, status, next]);
  }
  return { ok: status === 'ok', status, content };
}

async function tick() {
  const due = await db.query(`SELECT * FROM crew_routines WHERE enabled AND kind = 'schedule' AND NOT running AND next_run_at IS NOT NULL AND next_run_at <= now()`);
  for (const r of due.rows) runRoutine(r).catch((e) => console.error('[crew] routine', e.message));
}

/**
 * Wake a member's watch routines with an event. Used by connectors (new mail, upcoming events) and webhooks.
 * event = {type: 'mail'|'calendar'|'schedule'|'webhook', summary: string, data?: any}
 * Resolves {ran: bool, routines: [{id, ok, status}], reason?}.
 */
async function trigger(userId, memberId, event) {
  if (!event || !EVENT_TYPES.includes(event.type)) throw bad(`event.type must be one of ${EVENT_TYPES.join(', ')}`);
  const member = await getMember(userId, memberId);
  if (!member) throw bad('crew member not found', 404, 'not_found');
  if (!member.enabled) return { ran: false, routines: [], reason: 'member is off' };
  const rs = (await db.query(`SELECT * FROM crew_routines WHERE member_id = $1 AND user_id = $2 AND kind = 'watch' AND enabled ORDER BY id`, [member.id, userId])).rows
    .filter((r) => !(r.watch || []).length || r.watch.includes(event.type));
  if (!rs.length) return { ran: false, routines: [], reason: `no watch routine for ${event.type}` };
  const out = [];
  for (const r of rs) { const x = await runRoutine(r, { event }); out.push({ id: r.id, ok: x.ok, status: x.status }); }
  return { ran: true, routines: out };
}

let timer = null;
function start() {
  if (timer || process.env.NODE_ENV === 'test') return;
  db.query('UPDATE crew_routines SET running = false WHERE running').catch(() => {});
  timer = setInterval(() => tick().catch((e) => console.error('[crew] tick', e.message)), 30000);
  timer.unref();
}
function stop() { clearInterval(timer); timer = null; }

module.exports = { _nameOk: nameOk,
  // members
  listMembers, getMember, createMember, updateMember, deleteMember, memberThread, roomThread,
  // running
  runMember, sendHandler, parseAddress, route, personaPrompt, availableToolNames, allowedFn,
  // tasks
  addTask, decideTask,
  // routines
  createRoutine, updateRoutine, runRoutine, tick, trigger, briefPrompt, start, stop,
  MEMBER_TEMPLATES, ROUTINE_TEMPLATES, EVENT_TYPES, NOTE_MAX, NOTE_LEN, MAX_HOPS,
};
