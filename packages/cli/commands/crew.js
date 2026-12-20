'use strict';
// teknik crew: Teknik Crew in the terminal (the app's /crew pages). Members (hire from a template or by hand, edit,
// turn on or off, fire), talking to a member or the whole crew room with approvals answered inline, notes, always
// allowed tools, routines (schedules and watchers, the Morning brief), the task board with approvals, and triggers
// for scripts and webhooks. Faces are shown as initials. docs/contracts.md section 15.
const k = require('../subcommands');
const { usage, CliError } = require('../errors');

const FEATURE = 'Crew';
const api = (ctx) => k.backend(ctx, FEATURE);
const STATUS = { idle: 'idle', working: 'working', waiting: 'waiting for you' };
const DECISIONS = ['once', 'always', 'refuse'];
const WATCH_TYPES = ['mail', 'calendar', 'schedule', 'webhook'];

const initials = (name) => {
  const w = String(name || '?').trim().split(/\s+/);
  return (w.length > 1 ? w[0][0] + w[1][0] : String(name || '?').slice(0, 2)).toUpperCase();
};
const face = (m, paint) => paint.cyan(`[${initials(m && m.name)}]`);
const tz = () => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { return 'UTC'; } };

async function overview(c) { return c.get('/api/crew'); }
async function member(c, q) {
  const o = await overview(c);
  const m = k.pick(o.members || [], k.need([q], 0, 'a crew member (name or id)'), 'crew member');
  return c.get(`/api/crew/members/${m.id}`);
}

function memberRow(m, paint) {
  return [face(m, paint), m.name, m.role || 'Crew member', m.enabled ? (STATUS[m.status] || m.status) : paint.dim('off'), String(m.id)];
}

function memberText(m, ctx) {
  const { paint, render } = ctx;
  const out = [`${face(m, paint)} ${paint.bold(m.name)}  ${m.role || 'Crew member'}  ${m.enabled ? STATUS[m.status] || m.status : paint.dim('off')}`, ''];
  out.push(render.kv([
    ['ID', String(m.id)], ['Personality', m.personality], ['Face', m.face], ['Model', m.model || 'your default'],
    ['Tools', (m.tools || []).join(', ') || 'none'], ['Can use now', (m.available_tools || []).join(', ') || null],
    ['Always allowed', (m.always_allow || []).join(', ') || null], ['Thread', m.thread_id],
  ], paint));
  out.push('', paint.bold(`Notes (${(m.notes || []).length})`));
  out.push((m.notes || []).length ? m.notes.map((n, i) => `  ${i + 1}. ${n}`).join('\n') : paint.dim('  none'));
  if (m.routines) {
    out.push('', paint.bold(`Routines (${m.routines.length})`));
    out.push(m.routines.length ? routineTable(m.routines, ctx) : paint.dim('  none (teknik crew routines add ...)'));
  }
  return out.join('\n');
}

function routineWhen(r) {
  if (r.kind === 'schedule') return `${r.when_text || r.cron}${r.tz && r.tz !== 'UTC' ? ` (${r.tz})` : r.tz ? ' (UTC)' : ''}`;
  const w = Array.isArray(r.watch) ? r.watch : [];
  return `when ${w.length ? w.join(', ') : 'anything'} arrives`;
}
function routineTable(list, ctx, names) {
  return ctx.render.table(list.map((r) => [String(r.id), r.enabled ? 'on' : ctx.paint.dim('off'), names ? names(r.member_id) : null, r.name, routineWhen(r),
    r.kind === 'schedule' ? (r.enabled ? k.when(r.next_run_at) : 'paused') : '-', r.last_status ? `${r.last_status} ${k.when(r.last_run_at)}` : '-'].filter((x) => x !== null)),
  ['ID', 'On', ...(names ? ['Member'] : []), 'Name', 'When', 'Next', 'Last'], ctx.paint);
}

/* ---------- members ---------- */
async function listMembers(ctx) {
  const o = await overview(api(ctx));
  k.view(ctx, (r) => {
    if (!r.data.length) return 'No crew yet. Hire someone: teknik crew hire --template researcher (see teknik crew templates).';
    const out = [ctx.render.table(r.data.map((m) => memberRow(m, ctx.paint)), ['', 'Name', 'Job', 'Status', 'ID'], ctx.paint)];
    if (r.waiting_approvals) out.push('', ctx.paint.yellow(`${r.waiting_approvals} approval${r.waiting_approvals === 1 ? '' : 's'} waiting: teknik crew tasks`));
    return out.join('\n');
  });
  return { data: o.members, room_id: o.room_id, waiting_approvals: o.waiting_approvals };
}

async function templates(ctx) {
  const o = await overview(api(ctx));
  k.view(ctx, (r) => [ctx.paint.bold('Members'), ctx.render.table(r.members.map((t) => [t.id, `${t.name}, ${t.role}`, ctx.render.short(t.personality || '', 70)])),
    '', ctx.paint.bold('Routines'), ctx.render.table(r.routines.map((t) => [t.id, t.name, t.kind === 'schedule' ? t.when_text || '' : `when ${(t.watch || []).join(', ')} arrives`, ctx.render.short(t.description || '', 60)])),
    '', ctx.paint.bold('Faces'), r.faces.join(', ')].join('\n'));
  return { members: o.templates || [], routines: o.routine_templates || [], faces: o.faces || [] };
}

// Member fields from the flags. tools: --tools replaces, --add-tools / --remove-tools edit.
function memberBody(ctx, prev) {
  const f = ctx.flags; const b = {};
  for (const key of ['name', 'role', 'personality', 'face']) if (f[key] !== undefined) b[key] = f[key];
  if (f.model !== undefined) b.model = f.model === 'default' || f.model === '' ? null : f.model;
  if (f.tools !== undefined) b.tools = k.list(f.tools);
  if (f['add-tools'] !== undefined || f['remove-tools'] !== undefined) {
    const set = new Set(b.tools || (prev && prev.tools) || []);
    for (const t of k.list(f['add-tools'])) set.add(t);
    for (const t of k.list(f['remove-tools'])) set.delete(t);
    b.tools = [...set];
  }
  if (f.enabled !== undefined) b.enabled = f.enabled;
  return b;
}

async function hire(ctx, args) {
  const b = memberBody(ctx, null);
  const tpl = ctx.flags.template || (args[0] && !b.name ? args[0] : undefined);
  if (tpl) b.template = tpl;
  else if (!b.name && args[0]) b.name = args[0];
  if (!b.template && !b.name) throw usage('Hire from a template (teknik crew hire --template researcher) or by name (teknik crew hire --name Ava --role Researcher --tools web_search,fetch_url). See teknik crew templates.');
  if (!b.template && !b.tools) b.tools = ['web_search', 'fetch_url', 'recall', 'remember'];
  const m = await api(ctx).post('/api/crew/members', b);
  k.view(ctx, (x) => `Hired ${x.name}, ${x.role || 'crew member'} (${x.id}). Say hello: teknik crew talk ${x.name} "hello"`);
  return m;
}

async function show(ctx, args) {
  const m = await member(api(ctx), args[0]);
  k.view(ctx, (x) => memberText(x, ctx));
  return m;
}

async function edit(ctx, args) {
  const c = api(ctx);
  const m = await member(c, args[0]);
  const b = memberBody(ctx, m);
  if (!Object.keys(b).length) throw usage('Nothing to change: --name, --role, --personality, --face, --model, --tools, --add-tools, --remove-tools, --enabled/--no-enabled.');
  const r = await c.patch(`/api/crew/members/${m.id}`, b);
  k.view(ctx, (x) => `Saved ${x.name}.`);
  return r;
}

function toggle(on) {
  return async (ctx, args) => {
    const c = api(ctx);
    const m = await member(c, args[0]);
    const r = await c.patch(`/api/crew/members/${m.id}`, { enabled: on });
    k.view(ctx, (x) => `${x.name} is ${x.enabled ? 'on' : 'off'}.`);
    return r;
  };
}

async function fire(ctx, args) {
  const c = api(ctx);
  const m = await member(c, args[0]);
  await k.confirm(ctx, `Let ${m.name} go? Their thread and routines go too.`);
  await c.del(`/api/crew/members/${m.id}`);
  k.view(ctx, () => `${m.name} has left the crew.`);
  return { deleted: true, id: m.id };
}

// notes <member> [add <text> | remove <n> | clear]
async function notes(ctx, args) {
  const c = api(ctx);
  const m = await member(c, args[0]);
  const op = args[1];
  let list = [...(m.notes || [])];
  if (op === undefined || op === 'list') {
    k.view(ctx, (x) => (x.notes.length ? x.notes.map((n, i) => `${i + 1}. ${n}`).join('\n') : `${m.name} has no notes yet. They add their own as they learn.`));
    return { member_id: m.id, notes: list };
  }
  if (op === 'add') {
    const text = await k.textFrom(ctx, args.slice(2));
    if (!text) throw usage('teknik crew notes <member> add <text>');
    list.push(text);
  } else if (op === 'remove' || op === 'rm') {
    const n = k.int(k.need(args, 2, 'the note number'), 'The note number', { min: 1, max: list.length || 1 });
    if (!list.length) throw usage(`${m.name} has no notes.`);
    list.splice(n - 1, 1);
  } else if (op === 'clear') {
    await k.confirm(ctx, `Remove all of ${m.name}'s notes?`);
    list = [];
  } else throw usage('teknik crew notes <member> [add <text> | remove <n> | clear]');
  const r = await c.patch(`/api/crew/members/${m.id}`, { notes: list });
  k.view(ctx, (x) => `${m.name} has ${x.notes.length} note${x.notes.length === 1 ? '' : 's'}.`);
  return { member_id: m.id, notes: r.notes };
}

// always <member> [remove <tool>]: tools the member may use without asking (added by "Always allow").
async function always(ctx, args) {
  const c = api(ctx);
  const m = await member(c, args[0]);
  if (args[1] === 'remove' || args[1] === 'rm') {
    const t = k.need(args, 2, 'a tool name');
    if (!(m.always_allow || []).includes(t)) throw usage(`${m.name} does not always use ${t} without asking.`);
    const r = await c.patch(`/api/crew/members/${m.id}`, { always_allow: m.always_allow.filter((x) => x !== t) });
    k.view(ctx, () => `${m.name} asks before using ${t} again.`);
    return { member_id: m.id, always_allow: r.always_allow };
  }
  if (args[1] !== undefined) throw usage('teknik crew always <member> [remove <tool>]. Tools are added by answering "always" to an approval.');
  k.view(ctx, (x) => (x.always_allow.length ? x.always_allow.join('\n') : `${m.name} asks before every tool that needs approval.`));
  return { member_id: m.id, always_allow: m.always_allow || [] };
}

/* ---------- talking ---------- */
async function target(c, who) {
  if (!who || /^(room|crew|all)$/i.test(who)) {
    const room = await c.get('/api/crew/room');
    return { convId: room.id, room: true, member: null };
  }
  const m = await member(c, who);
  return { convId: m.thread_id, room: false, member: m };
}

function historyText(messages, names, ctx) {
  const out = [];
  for (const m of messages) {
    if (m.role === 'system' || m.role === 'tool') continue;
    const text = k.contentText(m.content).trim();
    const calls = (m.tool_calls || []).map((t) => ctx.render.toolCard({ name: t.name, arguments: t.arguments }, null, ctx.paint));
    if (m.role === 'user') out.push(`${ctx.paint.bold('You')}  ${ctx.paint.dim(k.when(m.created_at))}\n${text}`);
    else if (text || calls.length) out.push(`${face({ name: names(m.crew_id) }, ctx.paint)} ${ctx.paint.bold(names(m.crew_id))}\n${[text, ...calls].filter(Boolean).join('\n')}`);
  }
  return out.join('\n\n');
}

async function nameMap(c) {
  const o = await overview(c);
  const by = new Map((o.members || []).map((m) => [String(m.id), m.name]));
  return (id) => by.get(String(id)) || 'Crew';
}

async function thread(ctx, args) {
  const c = api(ctx);
  const t = await target(c, args[0]);
  const conv = await c.get(`/api/crew/conversations/${t.convId}`);
  const n = ctx.flags.limit !== undefined ? k.int(ctx.flags.limit, '--limit', { min: 1 }) : 20;
  const messages = (conv.messages || []).slice(-n);
  const names = await nameMap(c);
  k.view(ctx, (r) => (r.messages.length ? historyText(r.messages, names, ctx) : t.room ? 'The crew room is quiet. Say something: teknik crew talk room "..."' : `Nothing here yet. Say hello: teknik crew talk ${t.member.name} "hello"`));
  return { id: conv.id, room: t.room, member_id: t.member ? t.member.id : null, messages };
}

// Sends one message and follows the stream. Replies are printed per speaker as they finish; approvals are answered
// with --approve, at the terminal, or (no terminal, no --approve) left on the task board.
async function send(ctx, c, t, text, names) {
  const ctrl = new AbortController();
  if (ctx.signal) ctx.signal.addEventListener('abort', () => ctrl.abort(), { once: true });
  const replies = []; const approvals = [];
  let cur = null; let left = false;
  const flush = () => {
    if (!cur) return;
    replies.push(cur);
    if (!ctx.json) {
      const body = [cur.content.trim(), ...cur.tools.map((x) => ctx.render.toolCard({ name: x.name, arguments: x.arguments }, x.result ? { ok: x.result.ok, content: x.result.result } : null, ctx.paint))].filter(Boolean).join('\n');
      ctx.say(`${face({ name: cur.name }, ctx.paint)} ${ctx.paint.bold(cur.name)}\n${body || ctx.paint.dim('(no reply)')}\n`);
    }
    cur = null;
  };
  const start = (id) => { flush(); cur = { member_id: id || null, name: id ? names(id) : (t.member ? t.member.name : 'Crew'), content: '', tools: [] }; };
  const decision = ctx.flags.approve;
  try {
    for await (const ev of c.sse('POST', `/api/conversations/${t.convId}/messages`, { content: text }, { signal: ctrl.signal })) {
      const d = ev.data || {};
      switch (ev.event) {
        case 'start': if (!t.room) start(t.member.id); break;
        case 'speaker': start(d.member_id); break;
        case 'delta': if (!cur) start(t.member && t.member.id); cur.content += d.text || ''; break;
        case 'tool_call': if (!cur) start(t.member && t.member.id); cur.tools.push({ call_id: d.call_id, name: d.name, arguments: d.arguments }); break;
        case 'tool_result': { const x = cur && cur.tools.find((y) => y.call_id === d.call_id); if (x) x.result = { ok: d.ok, result: d.result }; break; }
        case 'approval_required': {
          const who = cur ? cur.name : 'A crew member';
          let dec = decision;
          if (!dec && ctx.prompt.interactive && !ctx.json) {
            ctx.note(`${who} wants to use ${d.name} ${ctx.render.short(d.arguments === undefined ? '' : d.arguments, 200)}`);
            dec = await ctx.prompt.choose('Allow it?', [{ label: 'Allow once', value: 'once' }, { label: 'Always allow', value: 'always' }, { label: 'Refuse', value: 'refuse' }], { need: '--approve once|always|refuse' });
          }
          if (dec) {
            const r = await c.post('/api/crew/approvals', { conversation_id: t.convId, call_id: d.call_id, decision: dec });
            approvals.push({ call_id: d.call_id, tool: d.name, decision: dec, task_id: r.task_id || null });
            if (!ctx.json) ctx.note(`${dec === 'refuse' ? 'Refused' : dec === 'always' ? 'Always allowed' : 'Allowed once'}: ${d.name}`);
          } else {
            const waiting = ((await c.get('/api/crew/tasks?status=waiting_approval')).data || []).find((x) => x.approval && x.approval.call_id === d.call_id);
            approvals.push({ call_id: d.call_id, tool: d.name, decision: null, task_id: waiting ? waiting.id : null });
            ctx.note(`${who} wants to use ${d.name}. It waits on the task board: teknik crew tasks decide ${waiting ? waiting.id : '<id>'} once|always|refuse`);
            left = true;
            ctrl.abort();
          }
          break;
        }
        case 'done': if (cur && !cur.content && d.content) cur.content = d.content; if (!t.room) flush(); break;
        case 'room_done': flush(); break;
        case 'error': flush(); throw new CliError(d.message || 'Something went wrong.', { type: 'stream_error' });
        default: break;
      }
    }
  } catch (e) {
    if (!(left && (e.name === 'AbortError' || ctrl.signal.aborted))) throw e;
  }
  flush();
  return { conversation_id: t.convId, room: t.room, replies, approvals, waiting: left };
}

async function talk(ctx, args) {
  const c = api(ctx);
  const t = await target(c, k.need(args, 0, 'who to talk to: a member, or room', 'teknik crew talk <member | room> <message>'));
  if (t.member && !t.member.enabled) throw new CliError(`${t.member.name} is off. Turn them on with teknik crew on ${t.member.name}.`, { type: 'member_off' });
  const names = await nameMap(c);
  const text = await k.textFrom(ctx, args.slice(1), { file: ctx.flags.file });
  if (text) {
    const r = await send(ctx, c, t, text, names);
    k.view(ctx, () => null);
    return r;
  }
  if (!ctx.prompt.interactive || ctx.json) throw usage('Give the message: teknik crew talk <member | room> <message> (or - for stdin).');
  ctx.note(t.room ? 'Talking to the crew. Start with names to pick who answers ("Ava, ..."). An empty line or Ctrl+D ends.' : `Talking to ${t.member.name}. An empty line or Ctrl+D ends.`);
  const all = [];
  for (;;) {
    let line;
    try { line = (await ctx.prompt.line('> ')).trim(); } catch { break; }
    if (!line || line === '/exit' || line === '/quit') break;
    all.push(await send(ctx, c, t, line, names));
  }
  k.view(ctx, () => null);
  return { conversation_id: t.convId, room: t.room, turns: all };
}

/* ---------- routines ---------- */
async function routines(ctx, args) {
  const [op, ...rest] = args;
  const c = api(ctx);
  const R = {
    list: async () => {
      let data = (await c.get('/api/crew/routines')).data || [];
      if (rest[0]) { const m = await member(c, rest[0]); data = data.filter((r) => String(r.member_id) === String(m.id)); }
      const names = await nameMap(c);
      k.view(ctx, (x) => (x.data.length ? routineTable(x.data, ctx, names) : 'No routines. Add one: teknik crew routines add <member> --name "..." --when "every day at 8am" --prompt "..."'));
      return { data };
    },
    add: async () => {
      const m = await member(c, k.need(rest, 0, 'a crew member', 'teknik crew routines add <member> --name n (--when text | --watch mail,calendar) --prompt text'));
      const f = ctx.flags;
      const b = { member_id: m.id, tz: f.tz || tz() };
      if (f.template) b.template = f.template;
      if (f.name) b.name = f.name;
      const prompt = await k.textFrom(ctx, f.prompt !== undefined ? [f.prompt] : rest.slice(1), { file: f.file });
      if (prompt) b.prompt = prompt;
      if (f.watch !== undefined) { b.kind = 'watch'; b.watch = k.list(f.watch); }
      if (f.when !== undefined) { b.kind = 'schedule'; b.when = f.when; }
      if (!b.kind && !b.template) b.kind = 'schedule';
      if (b.watch) for (const w of b.watch) if (!WATCH_TYPES.includes(w)) throw usage(`--watch types are ${WATCH_TYPES.join(', ')}.`);
      if (f.topics !== undefined) b.options = { topics: k.list(f.topics) };
      if (!b.name && !b.template) throw usage('Name the routine: --name "Daily news".');
      const r = await c.post('/api/crew/routines', b);
      k.view(ctx, (x) => `Added "${x.name}" for ${m.name}: ${routineWhen(x)}${x.kind === 'schedule' ? `, next ${k.when(x.next_run_at)}` : ''}.`);
      return r;
    },
    edit: async () => {
      const id = k.need(rest, 0, 'a routine id');
      const f = ctx.flags; const b = {};
      if (f.name) b.name = f.name;
      if (f.when !== undefined) b.when = f.when;
      if (f.watch !== undefined) b.watch = k.list(f.watch);
      if (f.tz) b.tz = f.tz;
      if (f.topics !== undefined) b.options = { topics: k.list(f.topics) };
      const prompt = await k.textFrom(ctx, f.prompt !== undefined ? [f.prompt] : rest.slice(1), { file: f.file });
      if (prompt) b.prompt = prompt;
      if (f.enabled !== undefined) b.enabled = f.enabled;
      if (!Object.keys(b).length) throw usage('Nothing to change: --name, --when, --watch, --tz, --prompt, --topics, --enabled/--no-enabled.');
      const r = await c.patch(`/api/crew/routines/${encodeURIComponent(id)}`, b);
      k.view(ctx, (x) => `Saved "${x.name}": ${routineWhen(x)}.`);
      return r;
    },
    on: async () => { const r = await c.patch(`/api/crew/routines/${encodeURIComponent(k.need(rest, 0, 'a routine id'))}`, { enabled: true }); k.view(ctx, (x) => `"${x.name}" is on.`); return r; },
    off: async () => { const r = await c.patch(`/api/crew/routines/${encodeURIComponent(k.need(rest, 0, 'a routine id'))}`, { enabled: false }); k.view(ctx, (x) => `"${x.name}" is off.`); return r; },
    run: async () => {
      const id = k.need(rest, 0, 'a routine id');
      const r = await c.post(`/api/crew/routines/${encodeURIComponent(id)}/run`, {});
      const names = await nameMap(c);
      k.view(ctx, () => `${names(r.member_id)} is on it. The result lands in their thread: teknik crew thread ${names(r.member_id)}`);
      return r;
    },
    delete: async () => {
      const id = k.need(rest, 0, 'a routine id');
      await k.confirm(ctx, `Delete routine ${id}?`);
      const r = await c.del(`/api/crew/routines/${encodeURIComponent(id)}`);
      k.view(ctx, () => `Deleted routine ${id}.`);
      return { ...r, id };
    },
  };
  const name = { undefined: 'list', ls: 'list', new: 'add', rm: 'delete', remove: 'delete', enable: 'on', disable: 'off' }[op] || op || 'list';
  if (!R[name]) throw usage(`teknik crew routines has no "${op}". Use one of: ${Object.keys(R).join(', ')}.`);
  return R[name]();
}

// The Morning brief: a schedule routine that sums up today's calendar, important mail, open tasks and news.
//   brief                    the brief routines there are
//   brief setup <member>     add one (--when, --topics, --tz)
//   brief run [member]       run it now; the brief lands in the member's thread
async function brief(ctx, args) {
  const c = api(ctx);
  const [op, who] = args;
  const all = ((await c.get('/api/crew/routines')).data || []).filter((r) => r.template === 'morning_brief');
  const names = await nameMap(c);
  if (!op || op === 'list') {
    k.view(ctx, (x) => (x.data.length ? routineTable(x.data, ctx, names) : 'No Morning brief yet. Set one up: teknik crew brief setup <member> [--when "every day at 7am"] [--topics "linux, gpus"]'));
    return { data: all };
  }
  if (op === 'setup' || op === 'add') {
    const m = await member(c, k.need(args, 1, 'the crew member who writes it', 'teknik crew brief setup <member>'));
    const b = { member_id: m.id, template: 'morning_brief', tz: ctx.flags.tz || tz() };
    if (ctx.flags.when) b.when = ctx.flags.when;
    if (ctx.flags.topics !== undefined) b.options = { topics: k.list(ctx.flags.topics) };
    if (ctx.flags.name) b.name = ctx.flags.name;
    const r = await c.post('/api/crew/routines', b);
    k.view(ctx, (x) => `${m.name} writes your Morning brief ${routineWhen(x)}, next ${k.when(x.next_run_at)}. Run it now: teknik crew brief run ${m.name}`);
    return r;
  }
  if (op === 'run') {
    let list = all;
    if (who) { const m = await member(c, who); list = all.filter((r) => String(r.member_id) === String(m.id)); }
    if (!list.length) throw new CliError(`No Morning brief${who ? ` for ${who}` : ''}. Set one up: teknik crew brief setup <member>.`, { type: 'not_found' });
    const r = list[0];
    const out = await c.post(`/api/crew/routines/${r.id}/run`, {});
    k.view(ctx, () => `${names(r.member_id)} is writing the brief. Read it in a moment: teknik crew thread ${names(r.member_id)}`);
    return { ...out, routine_id: r.id };
  }
  throw usage('teknik crew brief [list | setup <member> | run [member]]');
}

/* ---------- task board ---------- */
function taskTable(list, ctx) {
  return ctx.render.table(list.map((t) => [String(t.id), t.status === 'waiting_approval' ? ctx.paint.yellow('needs your OK') : t.status, t.member_name ? `${face({ name: t.member_name }, ctx.paint)} ${t.member_name}` : 'You', ctx.render.short(t.title, 70),
    t.approval ? ctx.render.short(`${t.approval.tool} ${JSON.stringify(t.approval.arguments || {})}`, 60) : ctx.render.short(t.detail || '', 40)]), ['ID', 'Status', 'Who', 'Task', 'Detail'], ctx.paint);
}

async function tasks(ctx, args) {
  const [op, ...rest] = args;
  const c = api(ctx);
  const T = {
    list: async () => {
      const st = ctx.flags.status || (rest[0] && !/^\d+$/.test(rest[0]) ? rest[0] : null);
      const q = st ? `?status=${encodeURIComponent(st === 'waiting' ? 'waiting_approval' : st)}` : '';
      const data = (await c.get(`/api/crew/tasks${q}`)).data || [];
      k.view(ctx, (x) => (x.data.length ? taskTable(x.data, ctx) : 'The task board is empty.'));
      return { data };
    },
    add: async () => {
      const title = (ctx.flags.title || rest.join(' ')).trim();
      if (!title) throw usage('teknik crew tasks add <title> [--detail text] [--member name]');
      const b = { title };
      if (ctx.flags.detail) b.detail = ctx.flags.detail;
      if (ctx.flags.member) b.member_id = (await member(c, ctx.flags.member)).id;
      const r = await c.post('/api/crew/tasks', b);
      k.view(ctx, (x) => `Added task ${x.id}: ${x.title}.`);
      return r;
    },
    edit: async () => {
      const id = k.need(rest, 0, 'a task id');
      const b = {};
      if (ctx.flags.title) b.title = ctx.flags.title;
      if (ctx.flags.detail !== undefined) b.detail = ctx.flags.detail;
      if (!Object.keys(b).length) throw usage('Nothing to change: --title, --detail.');
      const r = await c.patch(`/api/crew/tasks/${encodeURIComponent(id)}`, b);
      k.view(ctx, (x) => `Saved task ${x.id}.`);
      return r;
    },
    done: async () => { const r = await c.patch(`/api/crew/tasks/${encodeURIComponent(k.need(rest, 0, 'a task id'))}`, { status: 'done' }); k.view(ctx, (x) => `Done: ${x.title}.`); return r; },
    reopen: async () => { const r = await c.patch(`/api/crew/tasks/${encodeURIComponent(k.need(rest, 0, 'a task id'))}`, { status: 'open' }); k.view(ctx, (x) => `Open again: ${x.title}.`); return r; },
    decide: async () => {
      const id = k.need(rest, 0, 'a task id', 'teknik crew tasks decide <id> once|always|refuse');
      const d = String(rest[1] || ctx.flags.approve || '').toLowerCase().replace(/^allow$/, 'once').replace(/^deny$/, 'refuse');
      if (!DECISIONS.includes(d)) throw usage('Decide with once (allow this time), always (and from now on) or refuse.');
      const r = await c.post(`/api/crew/tasks/${encodeURIComponent(id)}/decide`, { decision: d });
      k.view(ctx, (x) => `${d === 'refuse' ? 'Refused' : 'Allowed'}.${x.result ? `\n${ctx.render.short(x.result, 400)}` : ''}${x.live === false && d !== 'refuse' ? '\nThe result was posted into the thread and the member carries on there.' : ''}`);
      return { ...r, id: Number(id) || id, decision: d };
    },
    delete: async () => {
      const id = k.need(rest, 0, 'a task id');
      const r = await c.del(`/api/crew/tasks/${encodeURIComponent(id)}`);
      k.view(ctx, () => `Deleted task ${id}.`);
      return { ...r, id };
    },
  };
  const name = { undefined: 'list', ls: 'list', new: 'add', rm: 'delete', remove: 'delete', allow: 'decide', approve: 'decide' }[op] || op || 'list';
  if (!T[name]) {
    if (['waiting', 'waiting_approval', 'open', 'done', 'refused'].includes(op)) { ctx.flags.status = op; return T.list(); }
    throw usage(`teknik crew tasks has no "${op}". Use one of: ${Object.keys(T).join(', ')}.`);
  }
  if (name === 'decide' && (op === 'allow' || op === 'approve') && !rest[1]) rest[1] = 'once';
  return T[name]();
}

// trigger <member> --summary text [--type webhook|mail|calendar|schedule] [--data json]: wakes the member's watch routines.
async function trigger(ctx, args) {
  const c = api(ctx);
  const m = await member(c, args[0]);
  const summary = ctx.flags.summary || args.slice(1).join(' ');
  if (!summary) throw usage('teknik crew trigger <member> --summary "what happened" [--type webhook] [--data json]');
  const type = ctx.flags.type || 'webhook';
  if (!WATCH_TYPES.includes(type)) throw usage(`--type is one of ${WATCH_TYPES.join(', ')}.`);
  const b = { type, summary };
  if (ctx.flags.data) b.data = k.jsonArg(ctx.flags.data, '--data');
  const r = await c.post(`/api/crew/members/${m.id}/trigger`, b);
  k.view(ctx, (x) => (x.ran ? `Woke ${x.ran} routine${x.ran === 1 ? '' : 's'} of ${m.name}.` : `Nothing ran${x.reason ? `: ${x.reason}` : ''}.`));
  return r;
}

const SUBS = {
  list: listMembers, templates, hire, show, edit, on: toggle(true), off: toggle(false), fire,
  talk, room: (ctx, args) => talk(ctx, ['room', ...args]), thread, notes, always, routines, brief, tasks, trigger,
};

module.exports = {
  name: 'crew',
  summary: 'Your AI crew: members, the crew room, routines, the Morning brief and the task board',
  usage: 'teknik crew [list | templates | hire | show <m> | edit <m> | on|off <m> | fire <m> | talk <m|room> [msg] | thread <m|room> | notes <m> | always <m> | routines ... | brief ... | tasks ... | trigger <m>]',
  help: `
Members (a member is their name or id):
  list                     everyone, with what they are doing and approvals waiting
  templates                member and routine templates, and faces
  hire                     --template researcher|inbox|coder|planner|writer, or --name, --role, --personality,
                           --face, --model, --tools web_search,fetch_url,mcp__github__*
  show <m>, edit <m>       edit takes the same options, plus --add-tools and --remove-tools
  on <m>, off <m>, fire <m>
Talking:
  talk <m | room> [message]   send and print the replies (no message: a conversation at the terminal).
                              In the room, start with names to pick who answers ("Ava, ..."). Approvals: answered at
                              the terminal, by --approve once|always|refuse, or left on the task board
  thread <m | room>           the last messages (--limit n)
  notes <m> [add <text> | remove <n> | clear]
  always <m> [remove <tool>]  tools they use without asking
Routines:
  routines [list [m]]         every routine
  routines add <m>            --name, --when "weekdays at 9:30" or --watch mail,calendar,webhook, --prompt, --tz,
                              --template, --topics
  routines edit <id>, routines on|off|run|delete <id>
  brief [list | setup <m> | run [m]]   the Morning brief: calendar, important mail, open tasks and news (--when, --topics)
Task board:
  tasks [list] [--status waiting|open|done|refused]
  tasks add <title> [--detail] [--member], tasks edit <id>, tasks done|reopen|delete <id>
  tasks decide <id> once|always|refuse
Scripts and webhooks:
  trigger <m> --summary text [--type webhook] [--data json]   wakes their watch routines`,
  flags: {
    template: { type: 'string', short: 't', value: 'id', desc: 'hire / routines add: start from a template' },
    name: { type: 'string', short: 'n', value: 'text', desc: 'member or routine name' },
    role: { type: 'string', value: 'text', desc: 'member job' },
    personality: { type: 'string', value: 'text', desc: 'how they work and talk' },
    face: { type: 'string', value: 'id', desc: 'one of the faces (teknik crew templates)' },
    model: { type: 'string', short: 'm', value: 'id', desc: 'model ("default" for your default)' },
    tools: { type: 'string', value: 'list', desc: 'tools, comma separated (a trailing * allows a family)' },
    'add-tools': { type: 'string', value: 'list', desc: 'edit: add tools' },
    'remove-tools': { type: 'string', value: 'list', desc: 'edit: remove tools' },
    enabled: { type: 'boolean', desc: 'on or off' },
    approve: { type: 'string', short: 'a', value: 'once|always|refuse', desc: 'talk: answer approvals this way' },
    file: { type: 'string', short: 'f', value: 'path', desc: 'read the message or prompt from a file (- for stdin)' },
    limit: { type: 'string', value: 'n', desc: 'thread: how many messages (20)' },
    when: { type: 'string', short: 'w', value: 'text', desc: 'routine: "every day at 8am", "weekdays at 9:30", or cron' },
    watch: { type: 'string', value: 'list', desc: 'routine: react to mail, calendar, schedule, webhook' },
    prompt: { type: 'string', short: 'p', value: 'text', desc: 'routine: what to do each time' },
    tz: { type: 'string', value: 'zone', desc: 'routine: time zone (this computer\'s by default)' },
    topics: { type: 'string', value: 'list', desc: 'Morning brief: news topics, comma separated' },
    status: { type: 'string', value: 'status', desc: 'tasks: waiting, open, done or refused' },
    title: { type: 'string', value: 'text', desc: 'tasks: title' },
    detail: { type: 'string', value: 'text', desc: 'tasks: detail' },
    member: { type: 'string', value: 'name', desc: 'tasks add: whose task it is' },
    summary: { type: 'string', value: 'text', desc: 'trigger: what happened' },
    type: { type: 'string', value: 'type', desc: 'trigger: webhook, mail, calendar or schedule' },
    data: { type: 'string', value: 'json', desc: 'trigger: extra data' },
    ...k.YES,
  },
  features: ['crew.members', 'crew.routines-tasks', 'crew.brief'],
  async run(ctx) {
    if (ctx.flags.approve !== undefined && !DECISIONS.includes(ctx.flags.approve)) throw usage('--approve is once, always or refuse.');
    return k.dispatch(ctx, 'crew', SUBS, { def: 'list', aliases: { ls: 'list', new: 'hire', add: 'hire', chat: 'talk', say: 'talk', history: 'thread', remove: 'fire', delete: 'fire', task: 'tasks', routine: 'routines', approvals: 'tasks' } });
  },
  human: k.human,
  complete: (ctx, words) => (words.length ? [] : Object.keys(SUBS)),
};
