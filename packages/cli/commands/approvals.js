'use strict';
// teknik approvals / teknik decide: one inbox for everything waiting for your OK (Hands-on tool calls in live chats
// and Crew tasks), from GET /api/approvals (docs/contracts.md section 26).
const { usage, CliError, EXIT } = require('../errors');
const chat = require('./chat');

const MIN_INTERVAL = 5;
const VERB = { allow: 'once', once: 'once', deny: 'refuse', refuse: 'refuse', always: 'always' };

function age(iso, now = Date.now()) {
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  return s < 60 ? `${s} s` : s < 3600 ? `${Math.floor(s / 60)} min` : `${Math.floor(s / 3600)} h`;
}

async function fetchList(core, kind) {
  return (await core.get(`/api/approvals${kind ? `?kind=${kind}` : ''}`)).data || [];
}

function kindParam(v) {
  if (!v) return null;
  if (/^conv(ersation)?s?$|^chats?$/i.test(v)) return 'conversation';
  if (/^crew(_task)?s?$|^tasks?$/i.test(v)) return 'crew_task';
  throw usage('--kind is chat or crew.');
}

// An approval by full id, by its number in the list (1 = oldest), or by a unique part of its id.
function pick(list, ref) {
  const r = String(ref || '').trim();
  if (!r) throw usage('Which one? Pass its id or number from `teknik approvals`.');
  const exact = list.find((a) => a.id === r);
  if (exact) return exact;
  if (/^#?\d+$/.test(r) && !/^task:/.test(r)) {
    const n = Number(r.replace('#', ''));
    if (n >= 1 && n <= list.length) return list[n - 1];
  }
  const hits = list.filter((a) => a.id.includes(r));
  if (hits.length === 1) return hits[0];
  if (hits.length > 1) throw usage(`"${r}" matches ${hits.length} approvals. Use the full id.`);
  throw new CliError(`Nothing is waiting with "${r}" (decided elsewhere, timed out, or the chat closed).`, { type: 'not_found' });
}

async function decideOne(core, item, decision) {
  if (!item.decisions.includes(decision)) {
    throw new CliError(`${item.tool} cannot be allowed always. Allow it once instead.`, { type: 'always_not_available' });
  }
  const r = await core.post(`/api/approvals/${encodeURIComponent(item.id)}/decide`, { decision });
  return { ...r, tool: item.tool, title: item.title };
}

function itemLine(a, i, paint, render) {
  const who = a.member ? `${a.member.name}: ` : '';
  const live = a.kind === 'crew_task' && !a.live ? paint.dim(' (runs when allowed)') : '';
  return `${paint.bold(`#${i + 1}`)} ${paint.cyan(a.tool || 'tool')} ${render.short(a.arguments, 120)}${live}\n    ${who}${a.title}  ${paint.dim(`${age(a.created_at)} ago  ${a.id}`)}`;
}

const approvals = {
  name: 'approvals',
  summary: 'What is waiting for your OK (Hands-on and Crew); allow, deny or always allow',
  usage: 'teknik approvals [list|allow <id>|deny <id>|always <id>] [--watch] [--kind chat|crew]',
  help: `An id can be the number shown in the list (#1 is the oldest) or part of the id.
  teknik approvals                 list
  teknik approvals allow 1         allow once
  teknik approvals always 1        allow, and stop asking for this tool
  teknik approvals deny --all --yes
  teknik approvals --watch         show new ones as they come (and ask, on a terminal)

With --watch --json, each new approval is printed as one JSON line, and a summary line at the end.`,
  flags: {
    watch: { type: 'boolean', short: 'w', desc: 'keep watching for new approvals (checks every 5 s)' },
    interval: { type: 'string', value: 's', desc: 'seconds between checks with --watch (5 or more)' },
    max: { type: 'string', value: 'n', desc: 'with --watch: stop after n new approvals' },
    kind: { type: 'string', value: 'chat|crew', desc: 'only Hands-on chats or only Crew tasks' },
    all: { type: 'boolean', desc: 'with allow, deny or always: every waiting approval' },
    yes: { type: 'boolean', short: 'y', desc: 'with --all: do not ask first' },
  },
  features: ['approvals.thread'],
  complete(ctx, words) {
    if (words[words.length - 1] === '--kind') return ['chat', 'crew'];
    return words.filter((w) => !w.startsWith('-')).length ? [] : ['list', 'allow', 'deny', 'always'];
  },
  async run(ctx) {
    const { flags, paint, render } = ctx;
    const { core } = chat.coreFor(ctx, 'Approvals');
    const kind = kindParam(flags.kind);
    const [sub = 'list', ...rest] = ctx.args;
    if (sub !== 'list' && !VERB[sub]) throw usage(`Unknown "${sub}". Use list, allow, deny or always.`);
    if (VERB[sub]) {
      if (flags.watch) throw usage('--watch only goes with list.');
      const decision = VERB[sub];
      const list = await fetchList(core, kind);
      if (flags.all) {
        if (rest.length) throw usage('Use an id or --all, not both.');
        if (!list.length) return { decided: [] };
        if (!flags.yes) {
          const verb = decision === 'refuse' ? 'Deny' : decision === 'always' ? 'Always allow' : 'Allow';
          const ok = await ctx.prompt.confirm(`${verb} all ${list.length} waiting approvals?`, { need: '--yes' });
          if (!ok) return { decided: [] };
        }
        const decided = [];
        for (const a of list) {
          try { decided.push(await decideOne(core, a, decision === 'always' && !a.decisions.includes('always') ? 'once' : decision)); } catch (e) {
            if (!(e instanceof CliError) || e.status !== 404) throw e; // decided elsewhere meanwhile
          }
        }
        return { decided };
      }
      if (!rest[0]) throw usage(`Which one? \`teknik approvals ${sub} <id or number>\``);
      return decideOne(core, pick(list, rest[0]), decision);
    }
    if (!flags.watch) return { data: await fetchList(core, kind) };

    // --watch: poll, print what is new, ask on a terminal.
    const interval = flags.interval === undefined ? MIN_INTERVAL : Number(flags.interval);
    if (!(interval >= MIN_INTERVAL)) throw usage(`--interval is ${MIN_INTERVAL} seconds or more.`);
    const max = flags.max === undefined ? Infinity : Number(flags.max);
    if (!(Number.isInteger(max) ? max >= 1 : max === Infinity)) throw usage('--max is a number of approvals.');
    const interactive = !!(ctx.prompt && ctx.prompt.interactive) && !ctx.json;
    const seen = new Set(); const decided = []; let shown = 0;
    if (!ctx.json) ctx.note(paint.dim(`Watching for approvals every ${interval} s. Ctrl+C stops.`));
    const sleep = (ms) => new Promise((resolve) => {
      const t = setTimeout(resolve, ms);
      if (ctx.signal) ctx.signal.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
    });
    try {
      while (!(ctx.signal && ctx.signal.aborted) && shown < max) {
        const list = await fetchList(core, kind);
        for (let i = 0; i < list.length && shown < max; i++) {
          const a = list[i];
          if (seen.has(a.id)) continue;
          seen.add(a.id); shown++;
          if (ctx.json) { ctx.stdout.write(`${JSON.stringify(a)}\n`); continue; }
          ctx.say(itemLine(a, i, paint, render));
          if (!interactive) continue;
          const choices = [{ label: 'Allow once', value: 'once' }, ...(a.decisions.includes('always') ? [{ label: 'Always allow', value: 'always' }] : []), { label: 'Refuse', value: 'refuse' }, { label: 'Decide later', value: 'skip' }];
          const d = await ctx.prompt.choose('Your call:', choices);
          if (d === 'skip') continue;
          try { const r = await decideOne(core, a, d); decided.push(r); ctx.say(`  ${d === 'refuse' ? paint.red('refused') : paint.green(d === 'always' ? 'allowed (always)' : 'allowed once')}`); } catch (e) {
            if (!(e instanceof CliError) || e.status !== 404) throw e;
            ctx.say(paint.dim('  already gone (decided elsewhere or timed out)'));
          }
        }
        if (shown >= max) break;
        await sleep(interval * 1000);
      }
    } catch (e) {
      if (!(ctx.signal && ctx.signal.aborted)) throw e;
    }
    if (ctx.signal && ctx.signal.aborted) ctx.exitCode = EXIT.interrupted;
    return { watched: true, seen: shown, decided };
  },
  human(r, ctx) {
    const { paint, render } = ctx;
    if (r.watched) return r.decided.length ? `Decided ${r.decided.length}.` : undefined;
    if (Array.isArray(r.data)) {
      if (!r.data.length) return 'Nothing is waiting for your OK.';
      return r.data.map((a, i) => itemLine(a, i, paint, render)).join('\n');
    }
    if (r.decided) return r.decided.length ? r.decided.map((d) => `${d.status === 'refused' ? 'Refused' : 'Allowed'} ${d.tool}: ${d.title}`).join('\n') : 'Nothing decided.';
    const word = r.decision === 'refuse' ? paint.red('Refused') : paint.green(r.decision === 'always' ? 'Allowed (always)' : 'Allowed once');
    return `${word} ${r.tool}: ${r.title}${r.result ? `\n${render.short(r.result, 400)}` : ''}`;
  },
};

const decide = {
  name: 'decide',
  summary: 'Answer one approval: allow, refuse or always',
  usage: 'teknik decide <id> allow|refuse|always',
  help: 'Same as `teknik approvals allow|deny|always <id>`. The id can be the number from `teknik approvals`.',
  flags: {},
  features: ['approvals.thread'],
  complete(ctx, words) { return words.length === 1 ? ['allow', 'refuse', 'always'] : []; },
  async run(ctx) {
    const [ref, word] = ctx.args;
    const decision = word && { allow: 'once', once: 'once', refuse: 'refuse', deny: 'refuse', always: 'always' }[word.toLowerCase()];
    if (!ref || !decision) throw usage('Use `teknik decide <id> allow|refuse|always`.');
    const { core } = chat.coreFor(ctx, 'Approvals');
    return decideOne(core, pick(await fetchList(core), ref), decision);
  },
  human: (r, ctx) => approvals.human(r, ctx),
};

module.exports = [approvals, decide];
module.exports.pick = pick;
