'use strict';
// Approvals inbox (docs/contracts.md section 26): one list of everything waiting for the owner's yes or no.
//   GET  /api/approvals?kind=conversation|crew_task   Hands-on tool calls held by a live stream + Crew tasks waiting
//   POST /api/approvals/:id/decide {decision}          refuse | once | always (device: once | refuse, browser session only)
// Ids: conv:<conversation_id>:<call_id>, task:<task_id>, device:<device link id> (a program waiting to connect) and live:<live_id>:<request_id> (kind live, WP-R5a). Conversation items live in Core's memory (core/agent.js)
// only while the stream that asked is waiting; crew items are rows in crew_tasks.
const db = require('../db');
const auth = require('../auth');
const audit = require('../audit');
const agent = require('../agent');
const settings = require('../settings');
const { json, error, readJson } = require('../http');

const DECISIONS = ['refuse', 'once', 'always'];
const UUID = /^[0-9a-f-]{36}$/i;
const MAX_ARGS = 4000;

function cutArgs(a) {
  const s = JSON.stringify(a === undefined ? {} : a);
  if (s.length <= MAX_ARGS) return a === undefined ? {} : a;
  return { truncated: true, preview: s.slice(0, MAX_ARGS) };
}

function parseId(id) {
  let m = /^conv:([0-9a-f-]{36}):(.{1,200})$/i.exec(String(id || ''));
  if (m) return { kind: 'conversation', conversation_id: m[1].toLowerCase(), call_id: m[2] };
  m = /^task:(\d{1,15})$/.exec(String(id || ''));
  if (m) return { kind: 'crew_task', task_id: Number(m[1]) };
  m = /^live:([A-Za-z0-9_-]{22}):(.{1,200})$/.exec(String(id || ''));
  if (m) return { kind: 'live', live_id: m[1], request_id: m[2] };
  m = /^device:([0-9a-f-]{36})$/i.exec(String(id || ''));
  if (m) return { kind: 'device', link_id: m[1].toLowerCase() };
  return null;
}

// Waiting Hands-on calls in the user's own (non-crew) conversations. Crew conversations show up as crew tasks instead.
async function conversationItems(user) {
  const waiting = agent.waitingApprovals();
  if (!waiting.length) return [];
  const ids = [...new Set(waiting.map((w) => w.conversation_id))].filter((x) => UUID.test(x));
  if (!ids.length) return [];
  const r = await db.query(
    `SELECT id, title FROM conversations WHERE id = ANY($1::uuid[]) AND user_id = $2 AND crew_id IS NULL AND NOT crew_room`, [ids, user.userId]);
  const titles = new Map(r.rows.map((c) => [String(c.id), c.title]));
  return waiting.filter((w) => titles.has(w.conversation_id)).map((w) => ({
    id: `conv:${w.conversation_id}:${w.call_id}`,
    kind: 'conversation',
    tool: w.name,
    arguments: cutArgs(w.arguments),
    title: titles.get(w.conversation_id) || 'New chat',
    conversation_id: w.conversation_id, call_id: w.call_id, task_id: null,
    computer: w.computer || null, // the computer the held call would run on (contracts section 31)
    // Why a browser_* or computer_* call asks (a new site, a submit, a password field). The owner's browser
    // (core/browser-endpoint.js) puts it in the arguments as why, starting with a capital.
    reason: w.reason || (w.arguments && typeof w.arguments === 'object' && typeof w.arguments.why === 'string' ? w.arguments.why.charAt(0).toLowerCase() + w.arguments.why.slice(1) : null),
    member: null,
    live: true,
    created_at: w.created_at, expires_at: w.expires_at,
    decisions: decisionsFor(w),
  }));
}

// Buttons for a held call: pc_shell and pc_write_file can be always allowed (on that computer); a browser step can be
// always allowed on its site (browser_sites); a password or card step, or a browser download, only once.
function decisionsFor(w) {
  if (Array.isArray(w.decisions) && w.decisions.length) return DECISIONS.filter((d) => w.decisions.includes(d));
  if (settings.APPROVABLE.includes(w.name) || w.site) return [...DECISIONS];
  return ['refuse', 'once'];
}

async function crewItems(user) {
  const r = await db.query(
    `SELECT t.id, t.title, t.approval, t.created_at, t.member_id, m.name AS member_name, m.face AS member_face
       FROM crew_tasks t LEFT JOIN crew_members m ON m.id = t.member_id
      WHERE t.user_id = $1 AND t.status = 'waiting_approval' AND t.approval IS NOT NULL ORDER BY t.created_at, t.id`, [user.userId]);
  return r.rows.map((t) => {
    const a = t.approval || {};
    return {
      id: `task:${t.id}`,
      kind: 'crew_task',
      tool: a.tool || null,
      arguments: cutArgs(a.arguments || {}),
      title: t.title,
      conversation_id: a.conversation_id || null, call_id: a.call_id || null, task_id: Number(t.id),
      computer: null,
      member: t.member_id ? { id: Number(t.member_id), name: t.member_name, face: t.member_face } : null,
      live: !!a.live && !!a.conversation_id && agent.isWaiting(a.conversation_id, a.call_id),
      created_at: new Date(t.created_at).toISOString(), expires_at: null,
      decisions: [...DECISIONS],
    };
  });
}

async function list(req, res, params, url) {
  const kind = url.searchParams.get('kind');
  if (kind && !['conversation', 'crew_task', 'live', 'device'].includes(kind)) return error(res, 400, 'kind is conversation, crew_task, live or device', 'invalid_request');
  const items = [];
  // A program on one of the owner's devices that wants to connect (the browser extension, the teknik command): only a
  // signed-in browser session sees and answers these (core/api/device.js).
  if (!kind || kind === 'device') items.push(...await require('./device').waitingItems(req));
  if (kind === 'device') return json(res, 200, { data: items, count: items.length });
  if (!kind || kind === 'live') items.push(...liveItems(req.user));
  if (kind === 'live') return json(res, 200, { data: items.sort((a, b) => a.created_at.localeCompare(b.created_at)), count: items.length });
  if (kind !== 'crew_task') items.push(...await conversationItems(req.user));
  // A key without the crew scope sees only conversation items (no error).
  if (kind !== 'conversation' && auth.hasScope(req.user, 'crew')) items.push(...await crewItems(req.user));
  items.sort((a, b) => a.created_at.localeCompare(b.created_at));
  json(res, 200, { data: items, count: items.length });
}

async function decide(req, res, { id }) {
  const ref = parseId(id);
  if (!ref) return error(res, 400, 'approval ids look like conv:<conversation id>:<call id>, task:<task id> or live:<live id>:<request id>', 'invalid_request');
  const b = await readJson(req);
  const decision = String((b && b.decision) || '');
  if (!DECISIONS.includes(decision)) return error(res, 400, 'decision must be refuse, once or always', 'invalid_request');
  if (ref.kind === 'live') return decideLive(req, res, ref, decision);
  if (ref.kind === 'device') {
    // Allow connects that program with the access it asked for; Deny turns it down. Never "always".
    if (decision === 'always') return error(res, 400, 'a device is allowed once; it then keeps its own key', 'always_not_available');
    const out = await require('./device').decideLink(req, ref.link_id, decision === 'once', {});
    if (out.error) return error(res, out.status, out.error.message, out.error.type);
    return json(res, 200, { id: `device:${ref.link_id}`, decision, status: out.body.status === 'approved' ? 'allowed' : 'refused', name: out.body.name || null, scopes: out.body.scopes || null });
  }

  if (ref.kind === 'conversation') {
    const c = await db.query('SELECT id FROM conversations WHERE id = $1 AND user_id = $2 AND crew_id IS NULL AND NOT crew_room', [ref.conversation_id, req.user.userId]);
    const w = c.rowCount ? agent.waitingApprovals(ref.conversation_id).find((x) => x.call_id === ref.call_id) : null;
    if (!w) return error(res, 404, 'nothing is waiting with that id (decided elsewhere, timed out, or the chat closed)', 'not_found');
    if (decision === 'always' && w.site && decisionsFor(w).includes('always')) {
      // A browser step: allow this site from now on (the owner can remove it in Settings).
      const cur = await settings.get(req.user.userId);
      if (!(cur.browser_sites || []).includes(w.site)) {
        await settings.patch(req.user.userId, { browser_sites: [...(cur.browser_sites || []), w.site] });
        audit.event(req, 'settings.update', null, { fields: ['browser_sites'], via: 'inbox', site: w.site });
      }
    } else if (decision === 'always') {
      if (!settings.APPROVABLE.includes(w.name)) return error(res, 400, `${w.name} cannot be approved automatically; allow it once instead`, 'always_not_available');
      const cur = await settings.get(req.user.userId);
      // On a computer: always on that computer only (`pc_shell@vps`); a bare name still means every computer.
      const entry = w.computer ? `${w.name}@${w.computer}` : w.name;
      if (!cur.auto_approve.includes(entry)) {
        await settings.patch(req.user.userId, { auto_approve: [...cur.auto_approve, entry] });
        audit.event(req, 'settings.update', null, { fields: ['auto_approve'], via: 'inbox' });
      }
    }
    if (!agent.resolveApproval(ref.conversation_id, ref.call_id, decision !== 'refuse')) return error(res, 404, 'nothing is waiting with that id any more', 'not_found');
    audit.event(req, 'approval.decided', `conversation:${ref.conversation_id}`, { decision, id: `conv:${ref.conversation_id}:${ref.call_id}`, via: 'inbox' });
    return json(res, 200, { id: `conv:${ref.conversation_id}:${ref.call_id}`, decision, status: decision === 'refuse' ? 'refused' : 'allowed' });
  }

  if (!auth.hasScope(req.user, 'crew')) return error(res, 403, 'this API key lacks the "crew" scope', 'insufficient_scope');
  const t = (await db.query('SELECT * FROM crew_tasks WHERE id = $1 AND user_id = $2', [ref.task_id, req.user.userId])).rows[0];
  if (!t || t.status !== 'waiting_approval' || !t.approval) return error(res, 404, 'nothing is waiting with that id (decided elsewhere or removed)', 'not_found');
  const out = await require('../crew').decideTask(req.user, t, decision);
  audit.event(req, 'approval.decided', `task:${t.id}`, { decision, id: `task:${t.id}`, via: 'inbox', tool: t.approval.tool });
  json(res, 200, { id: `task:${t.id}`, decision, ...out });
}

// ---------- kind live (docs/contracts.md sections 26 and 35, WP-R5a) ----------
// OpenCode permission requests from a shared terminal session (core/live.js). Deciding sends a permission_reply
// command to the terminal; the item is gone from the list at once and removed when the terminal reports it resolved.
const LIVE_REPLY = { once: 'once', always: 'always', refuse: 'reject' };
function liveItems(user) {
  return require('../live').approvalItems(user.userId).map(({ session: s, request: p }) => {
    let metadata = p.metadata_preview;
    try { metadata = p.metadata_preview ? JSON.parse(p.metadata_preview) : {}; } catch { /* a cut preview stays text */ }
    return {
      id: `live:${s.id}:${p.request_id}`,
      kind: 'live',
      tool: p.action,
      arguments: cutArgs({ resources: p.resources, metadata }),
      title: s.title,
      conversation_id: s.conversation_id, call_id: null, task_id: null,
      member: null,
      live_id: s.id, request_id: p.request_id, host: s.host, computer: s.computer,
      live: true,
      created_at: p.created_at, expires_at: null,
      decisions: [...DECISIONS],
    };
  });
}
function decideLive(req, res, ref, decision) {
  if (!require('../live').decide(req.user.userId, ref.live_id, ref.request_id, LIVE_REPLY[decision])) {
    return error(res, 404, 'nothing is waiting with that id (answered in the terminal, or sharing stopped)', 'not_found');
  }
  const id = `live:${ref.live_id}:${ref.request_id}`;
  audit.event(req, 'approval.decided', `live:${ref.live_id}`, { decision, id, via: 'inbox' });
  audit.event(req, 'live.decide', `live:${ref.live_id}`, { id: ref.live_id, request_id: ref.request_id, reply: LIVE_REPLY[decision] });
  return json(res, 200, { id, decision, status: 'sent' });
}

function register(router) {
  router.add('GET', '/api/approvals', list, { scope: 'conversations' });
  router.add('POST', '/api/approvals/:id/decide', decide, { scope: 'conversations' });
}

module.exports = { register, parseId };
