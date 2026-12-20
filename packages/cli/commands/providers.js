'use strict';
// teknik providers: Settings > Providers on the Core (docs/contracts.md section 11). Bring your own AI: any
// OpenAI-compatible service or Anthropic, saved on the Core with its key (write-only; only the last 4 are shown).
// Also which provider and model each role (Main, Coder, Quick) uses when no computer serves it.
const A = require('../admin');
const { usage, CliError } = require('../errors');

const ACTIONS = ['list', 'presets', 'add', 'show', 'edit', 'remove', 'test', 'models', 'role'];
const ROLES = ['main', 'coder', 'quick'];

const bool = (v, name) => {
  if (v === undefined) return undefined;
  if (/^(on|yes|true|1)$/i.test(v)) return true;
  if (/^(off|no|false|0)$/i.test(v)) return false;
  throw usage(`--${name} is on or off`);
};

async function keyInput(ctx, { required = false } = {}) {
  if (ctx.flags['key-stdin']) return A.secret(ctx, { stdinFlag: 'key-stdin', question: 'API key:' });
  if (!ctx.prompt.interactive) { if (required) throw usage('This provider needs an API key: pass --key-stdin.'); return ''; }
  return ctx.prompt.secret(required ? 'API key:' : 'API key (empty for none):');
}

// Finds a provider by id, slug or name.
async function find(core, ref) {
  if (!ref) throw usage('Say which provider (its id, slug or name). `teknik providers` lists them.');
  const { data } = await core.get('/api/providers');
  const p = data.find((x) => String(x.id) === String(ref)) || data.find((x) => x.slug === ref) || data.find((x) => x.name.toLowerCase() === String(ref).toLowerCase());
  if (!p) throw new CliError(`There is no provider "${ref}". \`teknik providers\` lists them.`, { type: 'not_found' });
  return p;
}

const providers = {
  name: 'providers',
  summary: 'Bring your own AI: providers saved on your Core, their keys and models',
  usage: 'teknik providers [list|presets|add|show|edit|remove|test|models|role] ...',
  help: `
  teknik providers                      your providers
  teknik providers presets              the known services (choose one with --preset, or give --base-url)
  teknik providers add                  add one (asks; or --preset/--name/--kind/--base-url/--model, key with --key-stdin)
  teknik providers show <id>            one provider
  teknik providers edit <id>            change --name, --base-url, --model, --enabled on|off, --thinking on|off,
                                        a new key (--key-stdin) or no key (--remove-key)
  teknik providers remove <id>          delete it (asks, or --yes)
  teknik providers test [<id>]          check it answers; without an id, test --base-url/--kind (key from --key-stdin)
  teknik providers models <id>          fetch and save its model list
  teknik providers role                 which provider each role uses when no computer serves it
  teknik providers role <main|coder|quick> <id> <model>   set it; role <name> --clear removes it

Keys are never shown again after saving and are kept encrypted on the Core.`,
  flags: {
    preset: { type: 'string', value: 'id', desc: 'a preset from `teknik providers presets`' },
    name: { type: 'string', value: 'text', desc: 'a name for it' },
    kind: { type: 'string', value: 'openai|anthropic', desc: 'the API it speaks' },
    'base-url': { type: 'string', value: 'url', desc: 'its address, e.g. https://api.example.com/v1' },
    model: { type: 'string', value: 'id', desc: 'default model' },
    enabled: { type: 'string', value: 'on|off', desc: 'turn it on or off' },
    thinking: { type: 'string', value: 'on|off', desc: 'show the model\'s thinking when it has it' },
    'key-stdin': { type: 'boolean', desc: 'read the API key from stdin' },
    'remove-key': { type: 'boolean', desc: 'edit: forget the saved key' },
    clear: { type: 'boolean', desc: 'role: stop using a provider for this role' },
    ...A.YES_FLAG,
  },
  features: ['settings.providers'],
  async run(ctx) {
    const { core } = A.coreFor(ctx, 'Providers on a Core (your own AI is set with `teknik setup`)');
    const [act, rest] = A.action(ctx, ACTIONS, 'list');
    const f = ctx.flags;
    switch (act) {
      case 'list': { const r = await core.get('/api/providers'); return { data: r.data }; }
      case 'presets': { const r = await core.get('/api/providers'); return { data: r.presets }; }
      case 'add': {
        const { presets } = await core.get('/api/providers');
        let preset = f.preset ? presets.find((p) => p.id === f.preset) : null;
        if (f.preset && !preset) throw usage(`Unknown preset "${f.preset}". \`teknik providers presets\` lists them.`);
        if (!preset && !f['base-url']) {
          if (!ctx.prompt.interactive) throw usage('Pass --preset <id> or --base-url <url> (and --kind).');
          // Every service is one choice among others; nothing is picked for you.
          const pick = await ctx.prompt.choose('Which service?', [...presets.map((p) => ({ label: p.name, value: p.id, hint: p.local ? 'runs on your computer' : p.baseUrl })), { label: 'Another OpenAI-compatible or Anthropic address', value: '' }]);
          preset = presets.find((p) => p.id === pick) || null;
        }
        const body = {
          name: f.name || (preset && preset.name) || '',
          kind: f.kind || (preset && preset.kind) || '',
          base_url: f['base-url'] || (preset && preset.baseUrl) || '',
          ...(preset ? { preset: preset.id } : {}),
        };
        if (!body.base_url) body.base_url = await ctx.prompt.ask('Address (base URL):', { required: true, need: '--base-url' });
        if (!body.kind) body.kind = ctx.prompt.interactive ? await ctx.prompt.choose('Which API does it speak?', [{ label: 'OpenAI-compatible', value: 'openai' }, { label: 'Anthropic', value: 'anthropic' }]) : 'openai';
        if (!['openai', 'anthropic'].includes(body.kind)) throw usage('--kind is openai or anthropic');
        if (!body.name) body.name = await ctx.prompt.ask('Name:', { def: new URL(body.base_url).hostname, need: '--name' }).catch(() => new URL(body.base_url).hostname);
        const key = await keyInput(ctx, { required: !!(preset && preset.needsKey) });
        if (key) body.api_key = key;
        const test = await core.post('/api/providers/test', { kind: body.kind, base_url: body.base_url, ...(key ? { api_key: key } : {}) }, { timeoutMs: 60000 });
        if (test.ok) body.models = test.models || [];
        else ctx.note(`Warning: the provider did not answer the test (${test.error || 'no reason given'}). It is saved anyway; fix it with \`teknik providers edit\`.`);
        if (f.model) body.default_model = f.model;
        else if (test.ok && test.models && test.models.length && ctx.prompt.interactive) {
          body.default_model = await ctx.prompt.choose('Default model?', test.models.slice(0, 30).map((m) => ({ label: m, value: m })));
        }
        if (f.thinking !== undefined) body.thinking = bool(f.thinking, 'thinking');
        if (f.enabled !== undefined) body.enabled = bool(f.enabled, 'enabled');
        const p = await core.post('/api/providers', body);
        return { ...p, test };
      }
      case 'show': return find(core, rest[0]);
      case 'edit': {
        const p = await find(core, rest[0]);
        const b = {};
        if (f.name !== undefined) b.name = f.name;
        if (f.kind !== undefined) b.kind = f.kind;
        if (f['base-url'] !== undefined) b.base_url = f['base-url'];
        if (f.model !== undefined) b.default_model = f.model;
        if (f.enabled !== undefined) b.enabled = bool(f.enabled, 'enabled');
        if (f.thinking !== undefined) b.thinking = bool(f.thinking, 'thinking');
        if (f['remove-key']) b.api_key = '';
        else if (f['key-stdin']) b.api_key = await keyInput(ctx);
        if (!Object.keys(b).length) throw usage('Nothing to change. Pass --name, --base-url, --model, --enabled, --thinking, --key-stdin or --remove-key.');
        return core.patch(`/api/providers/${encodeURIComponent(p.id)}`, b);
      }
      case 'remove': {
        const p = await find(core, rest[0]);
        await A.confirm(ctx, `Remove the provider ${p.name}?`);
        return core.del(`/api/providers/${encodeURIComponent(p.id)}`);
      }
      case 'test': {
        if (rest[0]) {
          const p = await find(core, rest[0]);
          const key = f['key-stdin'] ? await keyInput(ctx) : '';
          return core.post('/api/providers/test', { id: p.id, ...(key ? { api_key: key } : {}), ...(f['base-url'] ? { base_url: f['base-url'] } : {}) }, { timeoutMs: 60000 });
        }
        if (!f['base-url']) throw usage('Test a saved provider (teknik providers test <id>) or pass --base-url.');
        const key = await keyInput(ctx);
        return core.post('/api/providers/test', { kind: f.kind === 'anthropic' ? 'anthropic' : 'openai', base_url: f['base-url'], ...(key ? { api_key: key } : {}) }, { timeoutMs: 60000 });
      }
      case 'models': {
        const p = await find(core, rest[0]);
        try { return await core.post(`/api/providers/${encodeURIComponent(p.id)}/models`, {}, { timeoutMs: 60000 }); } catch (e) {
          if (e.status === 502) throw new CliError(`${p.name} did not list its models: ${e.message}`, { type: 'provider_error' });
          throw e;
        }
      }
      case 'role': {
        const role = rest[0];
        if (!role) {
          const [s, list] = await Promise.all([core.get('/api/settings'), core.get('/api/providers')]);
          const byId = new Map(list.data.map((p) => [String(p.id), p]));
          return { data: ROLES.map((r) => { const a = (s.aliases || {})[r]; return { role: r, provider_id: a ? a.provider_id : null, provider: a && byId.get(String(a.provider_id)) ? byId.get(String(a.provider_id)).name : null, model: a ? a.model : null }; }) };
        }
        if (!ROLES.includes(role)) throw usage(`The roles are ${ROLES.join(', ')}.`);
        if (f.clear) return core.patch('/api/settings', { aliases: { [role]: null } });
        const p = await find(core, rest[1]);
        const model = rest[2] || p.default_model;
        if (!model) throw usage(`Say which model of ${p.name} the ${role} role uses.`);
        return core.patch('/api/settings', { aliases: { [role]: { provider_id: Number(p.id), model } } });
      }
      default: throw usage('unknown action');
    }
  },
  human(r, ctx) {
    const { paint, render } = ctx;
    const act = ctx.args[0] || 'list';
    const one = (p) => render.kv([['Id', p.id], ['Name', p.name], ['Slug', p.slug], ['Kind', p.kind], ['Address', p.base_url],
      ['Key', p.has_key ? `saved (ends ${p.key_last4})` : 'none'], ['Default model', p.default_model], ['Enabled', p.enabled ? 'yes' : 'no'],
      ['Thinking', p.thinking ? 'shown' : null], ['Models', p.models && p.models.length ? `${p.models.length} (${render.short(p.models.slice(0, 5).join(', '), 80)})` : null]], paint);
    if (act === 'list') {
      if (!r.data.length) return 'No providers yet. Add one with `teknik providers add`.';
      return render.table(r.data.map((p) => [String(p.id), p.name, p.kind, p.base_url, p.default_model || '-', p.enabled ? 'on' : 'off', p.has_key ? `...${p.key_last4}` : 'no key']), ['id', 'name', 'kind', 'address', 'model', 'on', 'key'], paint);
    }
    if (act === 'presets') return render.table(r.data.map((p) => [p.id, p.name, p.kind, p.baseUrl || '', p.needsKey ? 'key' : '']), ['preset', 'name', 'kind', 'address', ''], paint);
    if (act === 'add') return `${one(r)}\n${r.test && r.test.ok ? paint.green(`Tested: ${(r.test.models || []).length} models.`) : paint.yellow('Saved, but the test failed.')}`;
    if (act === 'show' || act === 'edit') return one(r);
    if (act === 'remove') return 'Removed.';
    if (act === 'test') return r.ok ? paint.green(`It works: ${(r.models || []).length} models.`) : paint.red(`It does not work: ${r.error}${r.status ? ` (${r.status})` : ''}`);
    if (act === 'models') return `${(r.models || []).length} models saved.`;
    if (act === 'role') {
      if (r.data) return render.table(r.data.map((x) => [x.role, x.provider || '(a computer, or the first provider with a default model)', x.model || '']), ['role', 'provider', 'model'], paint);
      return 'Saved.';
    }
    return JSON.stringify(r, null, 2);
  },
};

module.exports = providers;
