'use strict';
// teknik activity: Settings > Activity (docs/contracts.md section 18). The audit log (sign-ins, keys, settings,
// approvals...), a live feed of it with --watch, storage used against the quota, and cleanup of files nothing uses.
const A = require('../admin');
const { usage } = require('../errors');

const ACTIONS = ['log', 'storage', 'cleanup'];
const sleep = (ms, signal) => new Promise((resolve) => { const t = setTimeout(resolve, ms); if (signal) signal.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true }); });

function query(ctx, extra = {}) {
  const q = new URLSearchParams();
  const f = ctx.flags;
  if (f.action) q.set('action', f.action);
  if (f.since) q.set('since', f.since);
  if (f.until) q.set('until', f.until);
  if (f.before) q.set('before', f.before);
  if (f.limit) { if (!/^\d+$/.test(f.limit)) throw usage('--limit is a number from 1 to 500'); q.set('limit', f.limit); }
  for (const [k, v] of Object.entries(extra)) q.set(k, v);
  const s = q.toString();
  return s ? `?${s}` : '';
}

function line(e, paint) {
  const who = e.actor === 'session' ? 'browser' : e.actor;
  const details = e.details && Object.keys(e.details).length ? ` ${paint.dim(JSON.stringify(e.details))}` : '';
  return `${paint.dim(A.fmtDate(e.at))}  ${paint.bold(e.action)}${e.target ? ` ${e.target}` : ''}  ${paint.dim(`by ${who}${e.ip ? ` from ${e.ip}` : ''}`)}${details}`;
}

// The live feed: prints events newer than the last one seen, oldest first, until Ctrl+C.
async function watch(ctx, core) {
  const ms = Math.max(1, Number(ctx.flags.interval || 5)) * 1000;
  const first = await core.get(`/api/audit${query(ctx, { limit: ctx.flags.limit || '20' })}`);
  let last = first.data.length ? first.data[0].id : 0;
  const emit = (e) => { if (ctx.json) ctx.out(JSON.stringify(e)); else ctx.out(line(e, ctx.paint)); };
  [...first.data].reverse().forEach(emit);
  if (!ctx.json) ctx.note('Watching for new activity. Ctrl+C stops.');
  let shown = first.data.length;
  while (!(ctx.signal && ctx.signal.aborted)) {
    await sleep(ms, ctx.signal);
    if (ctx.signal && ctx.signal.aborted) break;
    let r;
    try { r = await core.get(`/api/audit${query(ctx, { limit: '500' })}`, { signal: ctx.signal }); } catch (e) {
      if (ctx.signal && ctx.signal.aborted) break;
      ctx.note(`Could not check (${e.message}); trying again.`); continue;
    }
    const fresh = r.data.filter((e) => Number(e.id) > Number(last)).reverse();
    for (const e of fresh) { emit(e); shown++; }
    if (fresh.length) last = fresh[fresh.length - 1].id;
  }
  return { watched: true, events: shown };
}

const activity = {
  name: 'activity',
  summary: 'Activity log (live with --watch), storage used, and cleanup of unused files',
  usage: 'teknik activity [log|storage|cleanup] [--watch] [--action name] [--since time]',
  help: `
  teknik activity                       your recent activity: sign-ins, keys, settings, approvals, backups...
  teknik activity --watch               keep showing new activity as it happens (--interval seconds, Ctrl+C stops)
  teknik activity storage               space used against your quota
  teknik activity cleanup [--days 30]   files nothing uses any more, older than --days; --delete removes them

Filters: --action (a name or prefix, e.g. auth.login or key), --since and --until (ISO time), --limit, --before (id).
With --watch --json each event is one JSON line.`,
  flags: {
    watch: { type: 'boolean', short: 'w', desc: 'keep showing new activity' },
    interval: { type: 'string', value: 's', desc: 'watch: seconds between checks (default 5)' },
    action: { type: 'string', value: 'name', desc: 'only this action or prefix' },
    since: { type: 'string', value: 'time', desc: 'from this time' },
    until: { type: 'string', value: 'time', desc: 'until this time' },
    before: { type: 'string', value: 'id', desc: 'older than this event (from next_before)' },
    limit: { type: 'string', value: 'n', desc: 'how many (1-500, default 100)' },
    days: { type: 'string', value: 'n', desc: 'cleanup: older than this many days (default 30)' },
    delete: { type: 'boolean', desc: 'cleanup: delete them (asks, or --yes)' },
    ...A.YES_FLAG,
  },
  features: ['settings.activity'],
  async run(ctx) {
    const { core } = A.coreFor(ctx, 'The activity log');
    const [act] = A.action(ctx, ACTIONS, 'log');
    if (act === 'log') return ctx.flags.watch ? watch(ctx, core) : core.get(`/api/audit${query(ctx)}`);
    if (act === 'storage') return core.get('/api/storage');
    const days = ctx.flags.days || '30';
    if (!/^\d+$/.test(days)) throw usage('--days is a whole number');
    const dry = await core.get(`/api/storage/cleanup?days=${days}`);
    if (!ctx.flags.delete || !dry.count) return dry;
    await A.confirm(ctx, `Delete ${dry.count} unused file(s), ${A.fmtBytes(dry.bytes)}?`);
    return core.post('/api/storage/cleanup', { ids: dry.files.map((f) => f.id), days: Number(days), confirm: true });
  },
  human(r, ctx) {
    const { paint, render } = ctx;
    const act = ctx.args[0] || 'log';
    if (r.watched) return null;
    if (act === 'log') {
      if (!r.data.length) return 'No activity found.';
      return `${r.data.map((e) => line(e, paint)).join('\n')}${r.next_before && r.data.length >= Number(ctx.flags.limit || 100) ? paint.dim(`\nOlder: --before ${r.next_before}`) : ''}`;
    }
    if (act === 'storage') {
      const pct = r.quota ? Math.round((r.used / r.quota) * 100) : 0;
      return render.kv([['Used', `${A.fmtBytes(r.used)} of ${A.fmtBytes(r.quota)} (${pct}%)`], ['Files', r.files], ['Quota', r.custom ? 'set for you by the owner' : 'the server default']], paint);
    }
    if (r.removed !== undefined) return `Deleted ${r.removed} file(s), ${A.fmtBytes(r.bytes)}.${r.skipped ? ` ${r.skipped} were in use again and were kept.` : ''}`;
    if (!r.count) return `No unused files older than ${r.days} days.`;
    return `${render.table(r.files.map((f) => [f.name, f.mime, A.fmtBytes(f.size), A.fmtDate(f.created_at)]), ['file', 'type', 'size', 'added'], paint)}\n${r.count} unused file(s), ${A.fmtBytes(r.bytes)}. Delete them with \`teknik activity cleanup --days ${r.days} --delete\`.`;
  },
};

module.exports = activity;
