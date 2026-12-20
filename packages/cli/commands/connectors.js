'use strict';
// teknik connectors: the app's Settings > Connections. Email and calendar accounts (any IMAP/CalDAV provider, or
// Google and Microsoft through OAuth: the sign-in address is printed, opened with --open, and the command waits until
// the account shows up), watching for new mail and upcoming events, check now, remove; plus this account's push
// devices (send a test). docs/contracts.md section 16.
const k = require('../subcommands');
const { usage, CliError, EXIT } = require('../errors');
const { openUrl } = require('../open');

const FEATURE = 'Connections (email and calendar)';
const api = (ctx) => k.backend(ctx, FEATURE);

// Same presets as the app (app/js/connections.js).
const PRESETS = {
  fastmail: { label: 'Fastmail', imap_host: 'imap.fastmail.com', smtp_host: 'smtp.fastmail.com', caldav_url: 'https://caldav.fastmail.com/' },
  icloud: { label: 'iCloud', imap_host: 'imap.mail.me.com', smtp_host: 'smtp.mail.me.com', smtp_port: 587, caldav_url: 'https://caldav.icloud.com/' },
  yahoo: { label: 'Yahoo', imap_host: 'imap.mail.yahoo.com', smtp_host: 'smtp.mail.yahoo.com', caldav_url: 'https://caldav.calendar.yahoo.com/' },
  gmail: { label: 'Gmail (app password)', imap_host: 'imap.gmail.com', smtp_host: 'smtp.gmail.com', caldav_url: '' },
  zoho: { label: 'Zoho', imap_host: 'imap.zoho.com', smtp_host: 'smtp.zoho.com', caldav_url: '' },
};
const KIND = { imap: 'Email (IMAP)', google: 'Google', microsoft: 'Microsoft 365' };
const OAUTH = ['google', 'microsoft'];

async function accounts(c) { return c.get('/api/connectors'); }
const findAccount = async (c, q) => k.pick((await accounts(c)).data || [], q, 'connection', { fields: ['email', 'label'] });

function status(a, paint) {
  if (a.status === 'ok') return a.watch.enabled ? paint.green('watching') : 'connected';
  return paint.red(a.status === 'reconnect' ? 'reconnect needed' : 'error');
}
const caps = (a) => (a.capabilities || []).join(' + ') || '-';

function accountText(a, ctx) {
  const w = a.watch || {};
  const pairs = [
    ['Connection', `${a.label} (${a.id})`], ['Kind', KIND[a.provider] || a.provider], ['Email', a.email], ['Has', caps(a)], ['Status', status(a, ctx.paint)],
    ['Problem', a.last_error], ['Last checked', k.when(a.last_checked_at)],
    ['Watching', w.enabled ? `yes, every ${w.interval_min} min, next ${k.when(a.next_check_at)}` : 'no'],
    ['Counts as important', { important: 'only important mail', all: 'every new mail', none: 'nothing (tools only)' }[w.notify] || w.notify],
    ['VIP senders', (w.vip || []).join(', ') || null], ['Keywords', (w.keywords || []).join(', ') || null],
    ['Warn before events', w.events_ahead_min ? `${w.events_ahead_min} min` : 'off'], ['Alerts per hour', w.max_per_hour],
    ['Crew member', w.crew_member_id ? String(w.crew_member_id) : null],
  ];
  const s = a.settings || {};
  if (s.imap) pairs.push(['IMAP', `${s.imap.host}:${s.imap.port || 993}`]);
  if (s.smtp) pairs.push(['SMTP', `${s.smtp.host}:${s.smtp.port || 465}`]);
  if (s.caldav) pairs.push(['CalDAV', s.caldav.url]);
  return ctx.render.kv(pairs, ctx.paint);
}

async function listAll(ctx) {
  const r = await accounts(api(ctx));
  k.view(ctx, (x) => {
    const out = [x.data.length
      ? ctx.render.table(x.data.map((a) => [String(a.id), a.label, KIND[a.provider] || a.provider, caps(a), status(a, ctx.paint), k.when(a.last_checked_at)]), ['ID', 'Label', 'Kind', 'Has', 'Status', 'Checked'], ctx.paint)
      : 'No connections yet.'];
    const p = x.providers || {};
    out.push('', `Add one: teknik connectors add imap --email you@example.com${p.google && p.google.configured ? ' | add google' : ''}${p.microsoft && p.microsoft.configured ? ' | add microsoft' : ''}`);
    if (!x.crew) out.push(ctx.paint.dim('Alerts go to an "Inbox" chat and your notifications.'));
    return out.join('\n');
  });
  return r;
}

async function show(ctx, args) {
  const a = await findAccount(api(ctx), k.need(args, 0, 'a connection id, email or label'));
  k.view(ctx, (x) => accountText(x, ctx));
  return a;
}

async function secret(ctx, flag, question) {
  if (ctx.flags[flag]) return (await k.readStdin(ctx)).replace(/\r?\n$/, '');
  if (ctx.prompt.interactive && !ctx.json) return ctx.prompt.secret(question, { need: `--${flag}` });
  throw usage(`${question.replace(/:$/, '')} is needed: pass --${flag} and pipe it in (it is never taken on the command line).`);
}

async function addImap(ctx) {
  const f = ctx.flags;
  const preset = f.preset ? PRESETS[f.preset] : null;
  if (f.preset && !preset) throw usage(`Unknown preset "${f.preset}". Presets: ${Object.keys(PRESETS).join(', ')} (or none, and give --imap-host).`);
  const email = f.email || (ctx.prompt.interactive && !ctx.json ? await ctx.prompt.ask('Email address:', { required: true }) : '');
  if (!email) throw usage('Give the address: --email you@example.com');
  const b = { email, password: await secret(ctx, 'password-stdin', 'App password:') };
  if (!b.password) throw usage('The app password is empty.');
  const pick = (flag, key) => { const v = f[flag] !== undefined ? f[flag] : preset ? preset[key] : undefined; if (v !== undefined && v !== '') b[key] = v; };
  pick('imap-host', 'imap_host'); pick('smtp-host', 'smtp_host'); pick('caldav-url', 'caldav_url');
  if (f['imap-port'] !== undefined) b.imap_port = k.int(f['imap-port'], '--imap-port', { min: 1, max: 65535 });
  const smtpPort = f['smtp-port'] !== undefined ? k.int(f['smtp-port'], '--smtp-port', { min: 1, max: 65535 }) : preset && preset.smtp_port;
  if (smtpPort) { b.smtp_port = smtpPort; b.smtp_secure = smtpPort === 465; }
  if (f.label) b.label = f.label;
  if (f.username) b.username = f.username;
  if (f['caldav-username']) b.caldav_username = f['caldav-username'];
  if (f['skip-test']) b.skip_test = true;
  ctx.note(f['skip-test'] ? 'Saving...' : 'Signing in to test it...');
  const a = await api(ctx).post('/api/connectors/imap', b, { timeoutMs: 90000 });
  k.view(ctx, (x) => `Connected ${x.email} (${caps(x)}). Turn on watching with: teknik connectors watch ${x.id} --on`);
  return a;
}

// OAuth: ask the Core for the sign-in address, show it (open it with --open), then poll until the account appears
// (or an existing one is signed in again). --no-wait returns the address straight away.
async function addOAuth(ctx, provider) {
  const c = api(ctx);
  const before = await accounts(c);
  const info = (before.providers || {})[provider] || {};
  if (info.configured === false) {
    const steps = (info.setup || []).map((s, i) => `  ${i + 1}. ${s}`).join('\n');
    throw new CliError(`${KIND[provider]} sign-in is not set up on this Core yet. The server owner does this once:\n${steps}`, { type: 'not_configured', exit: EXIT.failed });
  }
  const { url } = await c.post(`/api/connectors/oauth/${provider}/start`, {});
  if (!ctx.flags.wait && ctx.flags.wait !== undefined) {
    k.view(ctx, () => `Open this address to sign in (valid for 10 minutes):\n${url}`);
    return { url, waited: false };
  }
  ctx.note(`Sign in to ${KIND[provider]} at this address (valid for 10 minutes):\n\n  ${url}\n`);
  if (ctx.flags.open) { if (!openUrl(url)) ctx.note('Could not open a browser here. Open the address yourself.'); }
  ctx.note('Waiting for the sign-in to finish (Ctrl+C to stop)...');
  const seen = new Map((before.data || []).map((a) => [a.id, a]));
  const limit = Date.now() + k.int(ctx.flags.timeout || 600, '--timeout', { min: 1 }) * 1000;
  for (;;) {
    await k.sleep(ctx.flags.interval ? Number(ctx.flags.interval) * 1000 : 2000, ctx.signal);
    const now = (await accounts(c)).data || [];
    const fresh = now.find((a) => a.provider === provider && (!seen.has(a.id)
      || (seen.get(a.id).status !== 'ok' && a.status === 'ok')
      || (a.updated_at && seen.get(a.id).updated_at !== a.updated_at)));
    if (fresh) {
      k.view(ctx, (x) => `Connected ${x.account.email} (${caps(x.account)}). Turn on watching with: teknik connectors watch ${x.account.id} --on`);
      return { url, waited: true, account: fresh, new: !seen.has(fresh.id) };
    }
    if (Date.now() > limit) throw new CliError('The sign-in did not finish in time. Run the command again for a new address.', { type: 'timeout' });
  }
}

async function add(ctx, args) {
  const kind = (args[0] || (ctx.flags.email ? 'imap' : '')).toLowerCase();
  if (kind === 'imap' || kind === 'email') return addImap(ctx);
  if (OAUTH.includes(kind) || kind === 'outlook' || kind === 'gmail-oauth') return addOAuth(ctx, kind === 'outlook' ? 'microsoft' : kind === 'gmail-oauth' ? 'google' : kind);
  throw usage('Add which kind? teknik connectors add imap --email you@example.com | add google | add microsoft');
}

async function edit(ctx, args) {
  const c = api(ctx);
  const a = await findAccount(c, k.need(args, 0, 'a connection id, email or label'));
  const f = ctx.flags; const b = {};
  if (f.label) b.label = f.label;
  if (f['password-stdin']) b.password = await secret(ctx, 'password-stdin', 'App password:');
  const map = { 'imap-host': 'imap_host', 'smtp-host': 'smtp_host', 'caldav-url': 'caldav_url', username: 'username', 'caldav-username': 'caldav_username' };
  for (const [flag, key] of Object.entries(map)) if (f[flag] !== undefined) b[key] = f[flag];
  if (f['imap-port'] !== undefined) b.imap_port = k.int(f['imap-port'], '--imap-port', { min: 1, max: 65535 });
  if (f['smtp-port'] !== undefined) { b.smtp_port = k.int(f['smtp-port'], '--smtp-port', { min: 1, max: 65535 }); b.smtp_secure = b.smtp_port === 465; }
  if (!Object.keys(b).length) throw usage('Nothing to change: --label, --password-stdin, --imap-host, --smtp-host, --caldav-url and their ports.');
  const r = await c.patch(`/api/connectors/${a.id}`, b);
  k.view(ctx, (x) => `Saved.\n${accountText(x, ctx)}`);
  return r;
}

// Watching: --on/--off and the watch settings, the same as the app's "Watch settings".
async function watch(ctx, args) {
  const c = api(ctx);
  const a = await findAccount(c, k.need(args, 0, 'a connection id, email or label', 'teknik connectors watch <connection> [on|off] [--notify ...]'));
  const f = ctx.flags; const w = {};
  if (args[1] !== undefined) w.enabled = k.onOff(args[1], 'Watching');
  if (f.on) w.enabled = true;
  if (f.off) w.enabled = false;
  if (f.notify !== undefined) { if (!['important', 'all', 'none'].includes(f.notify)) throw usage('--notify is important, all or none.'); w.notify = f.notify; }
  if (f.vip !== undefined) w.vip = k.list(f.vip);
  if (f.keywords !== undefined) w.keywords = k.list(f.keywords);
  if (f.every !== undefined) w.interval_min = k.int(f.every, '--every', { min: 1, max: 240 });
  if (f.ahead !== undefined) w.events_ahead_min = k.int(f.ahead, '--ahead', { min: 0, max: 1440 });
  if (f['max-per-hour'] !== undefined) w.max_per_hour = k.int(f['max-per-hour'], '--max-per-hour', { min: 1, max: 1000 });
  if (f.crew !== undefined) {
    if (/^none$/i.test(f.crew)) w.crew_member_id = null;
    else {
      const crew = await c.get('/api/crew');
      w.crew_member_id = k.pick(crew.members || [], f.crew, 'crew member').id;
    }
  }
  if (!Object.keys(w).length) { k.view(ctx, (x) => accountText(x, ctx)); return a; }
  const r = await c.patch(`/api/connectors/${a.id}`, { watch: w });
  k.view(ctx, (x) => `${x.watch.enabled ? `Watching ${x.email}` : `Not watching ${x.email}`}. Saved.`);
  return r;
}

async function check(ctx, args) {
  const c = api(ctx);
  const a = await findAccount(c, k.need(args, 0, 'a connection id, email or label'));
  ctx.note(`Checking ${a.email}...`);
  const r = await c.post(`/api/connectors/${a.id}/check`, {}, { timeoutMs: 120000 });
  k.view(ctx, (x) => (x.baseline ? 'Connected. New mail from now on will be watched.' : `Checked: ${x.mail_new || 0} new mail, ${(x.mail_fired || 0) + (x.events_fired || 0)} alerts${x.skipped_rate ? `, ${x.skipped_rate} held back by the hourly limit` : ''}.`));
  return r;
}

async function remove(ctx, args) {
  const c = api(ctx);
  const a = await findAccount(c, k.need(args, 0, 'a connection id, email or label'));
  await k.confirm(ctx, `Disconnect ${a.email}? Teknik forgets its password or sign-in.`);
  await c.del(`/api/connectors/${a.id}`);
  k.view(ctx, () => `Disconnected ${a.email}.`);
  return { deleted: true, id: a.id };
}

function presets(ctx) {
  const data = Object.entries(PRESETS).map(([id, p]) => ({ id, ...p }));
  k.view(ctx, (x) => ctx.render.table(x.data.map((p) => [p.id, p.label, p.imap_host, p.smtp_host, p.caldav_url || '-']), ['Preset', 'Provider', 'IMAP', 'SMTP', 'CalDAV'], ctx.paint));
  return { data };
}

// Push devices: web push is a browser feature, so the terminal lists the devices and can send a test.
async function push(ctx, args) {
  const c = api(ctx);
  const what = args[0] || 'list';
  if (what === 'test') {
    const r = await c.post('/api/push/test', {});
    k.view(ctx, (x) => `Sent to ${x.sent} of ${x.devices} devices.`);
    return r;
  }
  if (what !== 'list') throw usage('teknik connectors push [list | test]');
  const r = await c.get('/api/push/subscriptions');
  k.view(ctx, (x) => (x.data.length ? ctx.render.table(x.data.map((d) => [String(d.id), d.service, k.when(d.created_at), k.when(d.last_ok_at), ctx.render.short(d.user_agent || '', 50)]), ['ID', 'Service', 'Added', 'Last sent', 'Browser'], ctx.paint)
    : 'No devices get notifications. Turn them on in the Teknik app (Settings > Connections) on each device.'));
  return r;
}

const SUBS = { list: listAll, show, add, edit, watch, check, remove, presets, push };

module.exports = {
  name: 'connectors',
  summary: 'Email and calendar connections, watching, notifications',
  usage: 'teknik connectors [list | show <c> | add imap|google|microsoft | edit <c> | watch <c> [on|off] | check <c> | remove <c> | presets | push [list|test]]',
  help: `
Subcommands (a connection is its id, email or label):
  list                      connected accounts and what can be added
  show <c>                  one account with its watch settings
  add imap                  any email + calendar: --email, --password-stdin (an app password, piped in), --preset
                            (fastmail, icloud, yahoo, gmail, zoho) or --imap-host/--smtp-host/--caldav-url and ports
  add google, add microsoft prints the sign-in address (--open opens it), then waits until you have signed in
                            (--no-wait just prints it; --timeout seconds, 600)
  edit <c>                  --label, --password-stdin, hosts and ports
  watch <c> [on|off]        and --notify important|all|none, --vip a@b.com,@team.org, --keywords invoice,urgent,
                            --every minutes, --ahead minutes before events (0 off), --max-per-hour, --crew <member|none>
  check <c>                 run the watcher once now
  remove <c>                asks first unless --yes
  presets                   IMAP presets
  push [list | test]        devices that get notifications, or send a test

Anything that sends, accepts or changes mail or events asks you first.`,
  flags: {
    email: { type: 'string', value: 'address', desc: 'add imap: the email address' },
    'password-stdin': { type: 'boolean', desc: 'read the app password from stdin' },
    preset: { type: 'string', value: 'name', desc: 'add imap: fastmail, icloud, yahoo, gmail, zoho' },
    label: { type: 'string', value: 'text', desc: 'a name for the connection' },
    username: { type: 'string', value: 'name', desc: 'IMAP login when it differs from the email' },
    'imap-host': { type: 'string', value: 'host', desc: 'IMAP server' },
    'imap-port': { type: 'string', value: 'port', desc: 'IMAP port (993)' },
    'smtp-host': { type: 'string', value: 'host', desc: 'SMTP server, for sending' },
    'smtp-port': { type: 'string', value: 'port', desc: 'SMTP port (465)' },
    'caldav-url': { type: 'string', value: 'url', desc: 'calendar (CalDAV) address' },
    'caldav-username': { type: 'string', value: 'name', desc: 'CalDAV login when it differs' },
    'skip-test': { type: 'boolean', desc: 'add imap: save without a test sign-in' },
    open: { type: 'boolean', desc: 'add google|microsoft: open the sign-in address in the browser' },
    wait: { type: 'boolean', desc: 'add google|microsoft: wait for the sign-in (--no-wait prints the address only)' },
    timeout: { type: 'string', value: 'seconds', desc: 'how long to wait for the sign-in (600)' },
    interval: { type: 'string', value: 'seconds', desc: 'how often to look for the new account (2)' },
    on: { type: 'boolean', desc: 'watch: turn watching on' },
    off: { type: 'boolean', desc: 'watch: turn watching off' },
    notify: { type: 'string', value: 'important|all|none', desc: 'watch: what counts' },
    vip: { type: 'string', value: 'list', desc: 'watch: senders that are always important (comma separated)' },
    keywords: { type: 'string', value: 'list', desc: 'watch: words that make mail important' },
    every: { type: 'string', value: 'minutes', desc: 'watch: check interval (1-240)' },
    ahead: { type: 'string', value: 'minutes', desc: 'watch: warn this long before events (0 = off)' },
    'max-per-hour': { type: 'string', value: 'n', desc: 'watch: most alerts per hour' },
    crew: { type: 'string', value: 'member', desc: 'watch: the crew member who picks up alerts (none: the Inbox chat)' },
    ...k.YES,
  },
  features: ['settings.connections'],
  run: (ctx) => k.dispatch(ctx, 'connectors', SUBS, { def: 'list', aliases: { ls: 'list', connect: 'add', new: 'add', rm: 'remove', delete: 'remove', disconnect: 'remove', notifications: 'push' } }),
  human: k.human,
  complete: (ctx, words) => (!words.length ? Object.keys(SUBS) : words.length === 1 && words[0] === 'add' ? ['imap', 'google', 'microsoft'] : []),
};
module.exports.PRESETS = PRESETS;
