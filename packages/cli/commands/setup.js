'use strict';
// teknik setup / use. Setup asks the same first question as the app: a Teknik Core (signed in by approval in the
// app) or your own AI (a provider key, no Core). Nothing is preselected and there is no built-in address.
const { checkUrl, checkName } = require('../config');
const { CliError, usage, EXIT } = require('../errors');
const { loadProviders } = require('../providers');

async function readStdin(stream) {
  let s = '';
  for await (const c of stream) s += c;
  return s.trim();
}

async function ownAi(ctx) {
  const { flags, prompt, config } = ctx;
  const { PRESETS, listModels } = await loadProviders();
  let preset = flags.preset;
  if (preset && !PRESETS.find((p) => p.id === preset)) throw usage(`Unknown provider "${preset}". Providers: ${PRESETS.map((p) => p.id).join(', ')}.`);
  if (!preset) {
    preset = await prompt.choose('Which AI provider?', PRESETS.map((p) => ({ label: p.name, value: p.id, hint: p.local ? 'runs on your computer' : (p.baseUrl ? new URL(p.baseUrl).host : '') })),
      { need: '--preset <id>' });
  }
  const pr = PRESETS.find((p) => p.id === preset);
  let baseUrl = flags['base-url'];
  if (!baseUrl) {
    if (pr.baseUrl && (!prompt.interactive || flags.yes)) baseUrl = pr.baseUrl;
    else baseUrl = await prompt.ask('Provider address (OpenAI-compatible base URL):', { def: pr.baseUrl || undefined, required: true, need: '--base-url <address>' });
  }
  baseUrl = checkUrl(baseUrl, 'Provider address');

  let key = '';
  if (flags['key-stdin']) key = await readStdin(ctx.stdin);
  else if (pr.needsKey) key = await prompt.secret(`${pr.name} API key:`, { need: '--key-stdin (and pipe the key in)' });
  else if (prompt.interactive && pr.id === 'custom' && !flags.yes) key = await prompt.secret('API key (leave empty if it needs none):');
  if (pr.needsKey && !key) throw usage(`${pr.name} needs an API key.`);

  let model = flags.model || null;
  if (!model && prompt.interactive && !flags.yes) {
    let ids = [];
    try {
      const list = await listModels({ kind: pr.kind, baseUrl, apiKey: key });
      ids = (list || []).map((m) => (typeof m === 'string' ? m : m.id)).filter(Boolean).slice(0, 30);
    } catch (e) { ctx.note(`Could not list models (${e.message}). Type a model name instead.`); }
    if (ids.length) model = await prompt.choose('Which model?', ids.map((id) => ({ label: id, value: id })));
    else model = (await prompt.ask('Model name (empty to choose later):')) || null;
  }

  const name = checkName(flags.profile || preset);
  const existing = config.load().cli.profiles[name];
  if (existing && existing.kind !== 'local') throw usage(`Profile "${name}" is a Core profile. Pick another name with --profile.`);
  config.setProfile(name, { kind: 'local', provider: { preset, kind: pr.kind, base_url: baseUrl, model } }, key ? { provider_key: key } : {});
  return { profile: name, kind: 'local', provider: { preset, base_url: baseUrl, model }, key_set: !!key };
}

const setup = {
  name: 'setup',
  summary: 'Choose how this computer uses Teknik: a Teknik Core, or your own AI',
  usage: 'teknik setup [--core <address> | --own-ai [--preset <id>] [--base-url <address>] [--model <id>] [--key-stdin]] [--profile <name>]',
  help: `
A Teknik Core keeps your chats, memories, projects and tools in one place for every app; you sign in by approving
this computer in Teknik. Your own AI uses a provider key (or a model server on this computer) with no Core; chats
stay on this computer. You can have several profiles and switch with \`teknik use\`.`,
  flags: {
    core: { type: 'string', value: 'address', desc: 'use the Teknik Core at this address (same as teknik login --core)' },
    'own-ai': { type: 'boolean', desc: 'use your own AI provider, no Core' },
    preset: { type: 'string', value: 'id', desc: 'provider: ollama, llamacpp, lmstudio, openrouter, openai, anthropic, groq, together, deepseek, mistral, custom' },
    'base-url': { type: 'string', value: 'address', desc: 'provider address (OpenAI-compatible base URL)' },
    model: { type: 'string', value: 'id', desc: 'model to use' },
    'key-stdin': { type: 'boolean', desc: 'read the API key from stdin' },
    scopes: { type: 'string', value: 'list', desc: 'with --core: scopes to ask for' },
    open: { type: 'boolean', desc: 'with --core: open the approval page in your browser' },
    yes: { type: 'boolean', short: 'y', desc: 'take the preset\'s address and skip optional questions' },
  },
  features: ['setup.first-run', 'mode.own-ai', 'desktop.first-run'],
  async run(ctx) {
    const { flags } = ctx;
    if (flags.core && flags['own-ai']) throw usage('Pick one: --core <address> or --own-ai.');
    let choice = flags.core ? 'core' : flags['own-ai'] || flags.preset ? 'local' : null;
    if (!choice) {
      choice = await ctx.prompt.choose('How should this computer use Teknik?', [
        { label: 'A Teknik Core', value: 'core', hint: 'sign in by approving this computer in Teknik' },
        { label: 'Your own AI', value: 'local', hint: 'a provider key or a model server, no Core' },
      ], { need: '--core <address> or --own-ai' });
    }
    if (choice === 'core') {
      const login = require('./login')[0];
      const r = await login.run(ctx);
      return { ...r, kind: 'core' };
    }
    return ownAi(ctx);
  },
  human(r, ctx) {
    if (r.kind === 'core') return require('./login')[0].human(r, ctx);
    return [
      `${ctx.paint.green('Ready')}: profile "${r.profile}" uses your own AI at ${r.provider.base_url}${r.provider.model ? ` with ${r.provider.model}` : ''}.`,
      'Web search, images, voice, Crew, schedules and connectors need a Teknik Core; add one any time with `teknik login --core <address>`.',
    ].join('\n');
  },
};

function describe(name, p, current) {
  return { name, kind: p.kind, current: name === current, ...(p.kind === 'core' ? { core: p.core, user: p.user || null } : { provider: p.provider || null }) };
}

const use = {
  name: 'use',
  summary: 'Switch profile, or list profiles',
  usage: 'teknik use [<profile>]',
  flags: {
    remove: { type: 'boolean', desc: 'remove the named profile and its saved key' },
  },
  features: ['desktop.change-server'],
  async run(ctx) {
    const { config, args, flags } = ctx;
    config.load();
    const target = args[0];
    if (args.length > 1) throw usage('teknik use takes one profile name.');
    if (target && flags.remove) {
      if (!config.cli.profiles[target]) throw new CliError(`There is no profile "${target}".`, { type: 'no_profile', exit: EXIT.usage });
      config.removeProfile(target);
    } else if (target) config.use(target);
    else if (flags.remove) throw usage('Name the profile to remove: teknik use <profile> --remove');
    const data = config.profileNames().map((n) => describe(n, config.cli.profiles[n], config.cli.current));
    return { current: config.cli.current, data };
  },
  human(r, ctx) {
    if (!r.data.length) return 'No profiles yet. Run `teknik setup`.';
    const rows = r.data.map((p) => [p.current ? ctx.paint.green('*') : ' ', p.name, p.kind === 'core' ? 'Teknik Core' : 'own AI', p.kind === 'core' ? p.core : (p.provider && p.provider.base_url) || '']);
    return ctx.render.table(rows, [' ', 'Profile', 'Uses', 'Address'], ctx.paint);
  },
  complete(ctx) { return ctx.config.profileNames(); },
};

module.exports = [setup, use];
