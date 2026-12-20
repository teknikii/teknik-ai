'use strict';
// teknik schedules: the app's Settings > Schedules. List, add, edit, turn on or off, run now (optionally waiting for
// the result), open the chat a schedule posts into, delete. docs/contracts.md section 7.
const k = require('../subcommands');
const { usage, CliError } = require('../errors');

const FEATURE = 'Schedules';
const api = (ctx) => k.backend(ctx, FEATURE);

async function all(c) { return (await c.get('/api/schedules')).data || []; }
async function find(c, q) { return k.pick(await all(c), q, 'schedule'); }

function line(s, paint) {
  const st = s.last_status ? (/ok|success|done/i.test(s.last_status) ? paint.green(s.last_status) : /err|fail/i.test(s.last_status) ? paint.red(s.last_status) : s.last_status) : '-';
  return [String(s.id), s.enabled ? 'on' : paint.dim('off'), s.name, `${s.cron} UTC`, s.enabled ? k.when(s.next_run_at) : 'paused', k.when(s.last_run_at), st];
}

function detail(s, ctx) {
  return ctx.render.kv([
    ['Schedule', `${s.name} (${s.id})`], ['On', s.enabled ? 'yes' : 'no'], ['When', `${s.cron} (UTC)`], ['Model', s.model || 'default'],
    ['Next run', s.enabled ? k.when(s.next_run_at) : 'paused'], ['Last run', k.when(s.last_run_at)], ['Last result', s.last_status],
    ['Chat', s.conversation_id ? `${s.conversation_id}  (teknik schedules open ${s.id})` : 'none yet'], ['Prompt', s.prompt],
  ], ctx.paint);
}

async function listAll(ctx) {
  const data = await all(api(ctx));
  k.view(ctx, (r) => (r.data.length
    ? ctx.render.table(r.data.map((s) => line(s, ctx.paint)), ['ID', 'On', 'Name', 'When', 'Next', 'Last', 'Result'], ctx.paint)
    : 'No schedules. Add one with `teknik schedules add --name "Morning summary" --cron "0 8 * * 1-5" --prompt "..."`.'));
  return { data };
}

async function show(ctx, args) {
  const s = await find(api(ctx), k.need(args, 0, 'a schedule id or name'));
  k.view(ctx, (r) => detail(r, ctx));
  return s;
}

async function body(ctx, args, partial) {
  const b = {};
  if (ctx.flags.name !== undefined) b.name = ctx.flags.name;
  if (ctx.flags.cron !== undefined) b.cron = ctx.flags.cron;
  const words = partial ? args.slice(1) : args;
  const prompt = await k.textFrom(ctx, ctx.flags.prompt !== undefined ? [ctx.flags.prompt] : words, { file: ctx.flags.file });
  if (prompt) b.prompt = prompt;
  if (ctx.flags.model !== undefined) b.model = ctx.flags.model === 'default' ? null : ctx.flags.model;
  if (ctx.flags.enabled !== undefined) b.enabled = ctx.flags.enabled;
  if (!partial) {
    if (!b.name && ctx.prompt.interactive && !ctx.json) b.name = await ctx.prompt.ask('Name:', { required: true });
    if (!b.cron && ctx.prompt.interactive && !ctx.json) b.cron = await ctx.prompt.ask('When (5-field cron, UTC):', { def: '0 8 * * 1-5' });
    if (!b.prompt && ctx.prompt.interactive && !ctx.json) b.prompt = await ctx.prompt.ask('What should Teknik do each time?', { required: true });
    const missing = [!b.name && '--name', !b.cron && '--cron', !b.prompt && '--prompt'].filter(Boolean);
    if (missing.length) throw usage(`A schedule needs ${missing.join(', ')}. Example: teknik schedules add --name "Morning summary" --cron "0 8 * * 1-5" --prompt "Five headlines about Linux"`);
  }
  return b;
}

async function add(ctx, args) {
  const s = await api(ctx).post('/api/schedules', await body(ctx, args, false));
  k.view(ctx, (r) => `Added schedule ${r.id}: ${r.name}, ${r.cron} UTC${r.enabled ? `, next ${k.when(r.next_run_at)}` : ', off'}.`);
  return s;
}

async function edit(ctx, args) {
  const c = api(ctx);
  const s = await find(c, k.need(args, 0, 'a schedule id or name', 'teknik schedules edit <id> [--name] [--cron] [--prompt] [--model]'));
  const b = await body(ctx, args, true);
  if (!Object.keys(b).length) throw usage('Nothing to change. Pass --name, --cron, --prompt, --model or --enabled/--no-enabled.');
  const r = await c.patch(`/api/schedules/${s.id}`, b);
  k.view(ctx, (x) => `Saved. ${detail(x, ctx)}`);
  return r;
}

function toggle(on) {
  return async (ctx, args) => {
    const c = api(ctx);
    const s = await find(c, k.need(args, 0, 'a schedule id or name'));
    const r = await c.patch(`/api/schedules/${s.id}`, { enabled: on });
    k.view(ctx, (x) => `${x.name} is ${x.enabled ? `on, next run ${k.when(x.next_run_at)}` : 'off'}.`);
    return r;
  };
}

async function lastReply(c, convId) {
  if (!convId) return null;
  try {
    const conv = await c.get(`/api/conversations/${convId}`);
    const a = [...(conv.messages || [])].reverse().find((m) => m.role === 'assistant' && k.contentText(m.content));
    return a ? k.contentText(a.content) : null;
  } catch { return null; }
}

// Runs now. With --wait, polls until the run finishes and shows what Teknik wrote.
async function run(ctx, args) {
  const c = api(ctx);
  const s = await find(c, k.need(args, 0, 'a schedule id or name'));
  const r = await c.post(`/api/schedules/${s.id}/run`, {});
  if (!ctx.flags.wait) {
    k.view(ctx, () => `Started "${s.name}". The result lands in its chat: teknik schedules open ${s.id}`);
    return { started: !!r.started, id: s.id, conversation_id: r.conversation_id || s.conversation_id || null };
  }
  const limit = Date.now() + k.int(ctx.flags.timeout || 600, '--timeout', { min: 1 }) * 1000;
  ctx.note(`Running "${s.name}"...`);
  for (;;) {
    await k.sleep(1000, ctx.signal);
    const now = (await all(c)).find((x) => x.id === s.id);
    if (!now) throw new CliError('The schedule was deleted while it ran.');
    const done = !now.running && now.last_run_at && now.last_run_at !== s.last_run_at;
    if (done) {
      const reply = await lastReply(c, now.conversation_id);
      const out = { id: now.id, status: now.last_status, last_run_at: now.last_run_at, conversation_id: now.conversation_id, reply };
      k.view(ctx, (x) => [`${s.name}: ${x.status || 'done'}`, x.reply ? `\n${x.reply}` : ''].join(''));
      if (now.last_status && /err|fail/i.test(now.last_status)) ctx.exitCode = 1;
      return out;
    }
    if (Date.now() > limit) throw new CliError(`"${s.name}" is still running. See it later with teknik schedules open ${s.id}.`, { type: 'timeout' });
  }
}

// The chat a schedule posts into, last messages first shown last.
async function open(ctx, args) {
  const c = api(ctx);
  const s = await find(c, k.need(args, 0, 'a schedule id or name'));
  if (!s.conversation_id) {
    k.view(ctx, () => `"${s.name}" has not run yet. Run it with teknik schedules run ${s.id}.`);
    return { id: s.id, conversation_id: null, messages: [] };
  }
  const conv = await c.get(`/api/conversations/${s.conversation_id}`);
  const n = ctx.flags.limit !== undefined ? k.int(ctx.flags.limit, '--limit', { min: 1 }) : 10;
  const messages = (conv.messages || []).slice(-n);
  k.view(ctx, (r) => [ctx.paint.dim(`${s.name}: chat ${r.conversation_id}. Continue it with teknik open ${r.conversation_id}`), '',
    ...r.messages.map((m) => ctx.render.message({ ...m, content: k.contentText(m.content) }, ctx.paint)).filter(Boolean)].join('\n\n'));
  return { id: s.id, conversation_id: s.conversation_id, title: conv.title, messages };
}

async function remove(ctx, args) {
  const c = api(ctx);
  const s = await find(c, k.need(args, 0, 'a schedule id or name'));
  await k.confirm(ctx, `Delete the schedule "${s.name}"?`);
  await c.del(`/api/schedules/${s.id}`);
  k.view(ctx, () => `Deleted "${s.name}".`);
  return { deleted: true, id: s.id };
}

const SUBS = { list: listAll, show, add, edit, on: toggle(true), off: toggle(false), run, open, delete: remove };

module.exports = {
  name: 'schedules',
  summary: 'Have Teknik do things on its own on a timetable',
  usage: 'teknik schedules [list | show <id> | add | edit <id> | on <id> | off <id> | run <id> [--wait] | open <id> | delete <id>]',
  help: `
Subcommands:
  list                   every schedule with its next and last run
  show <id>              one schedule (ids or names work everywhere)
  add                    --name, --cron (5 fields, UTC), --prompt (or text after the options), --model
  edit <id>              change any of --name, --cron, --prompt, --model, --enabled/--no-enabled
  on <id>, off <id>      turn a schedule on or off
  run <id>               run it now; --wait waits and prints the result
  open <id>              the chat it posts into (--limit n messages)
  delete <id>            asks first unless --yes

Tools that need approval are refused in scheduled runs.`,
  flags: {
    name: { type: 'string', short: 'n', value: 'text', desc: 'schedule name' },
    cron: { type: 'string', short: 'c', value: 'expr', desc: '5-field cron in UTC, for example "0 8 * * 1-5"' },
    prompt: { type: 'string', short: 'p', value: 'text', desc: 'what Teknik does each time' },
    file: { type: 'string', short: 'f', value: 'path', desc: 'read the prompt from a file (- for stdin)' },
    model: { type: 'string', short: 'm', value: 'id', desc: 'model to use ("default" for your default)' },
    enabled: { type: 'boolean', desc: 'on or off (--no-enabled adds it switched off)' },
    wait: { type: 'boolean', short: 'w', desc: 'run: wait for the result' },
    timeout: { type: 'string', value: 'seconds', desc: 'run --wait: give up after this long (600)' },
    limit: { type: 'string', value: 'n', desc: 'open: how many messages (10)' },
    ...k.YES,
  },
  features: ['settings.schedules'],
  run: (ctx) => k.dispatch(ctx, 'schedules', SUBS, { def: 'list', aliases: { ls: 'list', new: 'add', create: 'add', enable: 'on', disable: 'off', rm: 'delete', remove: 'delete', chat: 'open' } }),
  human: k.human,
  complete: (ctx, words) => (words.length ? [] : Object.keys(SUBS)),
};
