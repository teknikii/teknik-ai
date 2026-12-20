'use strict';
// teknik tools: the app's Settings > Tools. MCP servers (remote HTTP, or a command on your computer through Teknik
// Core) and plugins: add, install, turn on or off, per-tool "on" and "no asking", reconnect, plugin settings, remove.
// Also the plugins' quick prompts and running one Core tool directly. docs/contracts.md sections 12.2, 12.3, 5.
const k = require('../subcommands');
const { usage } = require('../errors');

const FEATURE = 'Tools (MCP servers and plugins)';
const api = (ctx) => k.backend(ctx, FEATURE);

// "Name: value" lines (headers) or "NAME=value" lines (env) into an object. Several may be given in one value,
// separated by new lines.
function pairs(text, sep) {
  const out = {};
  for (const line of String(text || '').split('\n')) {
    if (!line.trim()) continue;
    const i = line.indexOf(sep);
    if (i <= 0) throw usage(`"${line.trim()}" needs the form ${sep === '=' ? 'NAME=value' : 'Name: value'}.`);
    out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return out;
}

function toolTable(list, ctx, plugin) {
  if (!list.length) return ctx.paint.dim('  no tools listed');
  return ctx.render.table(list.map((t) => [`  ${t.name}`, t.enabled ? 'on' : ctx.paint.dim('off'),
    plugin && t.read_only ? 'read-only, never asks' : t.auto ? 'no asking' : 'asks first', ctx.render.short(t.description || '', 70)]));
}

function serverText(s, ctx, full) {
  const where = s.transport === 'http' ? s.url : `${s.command} ${(s.args || []).join(' ')}`.trim();
  const head = `${ctx.paint.bold(s.name)} (${s.id})  ${s.enabled ? 'on' : ctx.paint.dim('off')}  ${s.transport === 'http' ? 'remote' : 'on your computer'}: ${where}`;
  const out = [head];
  if (s.plugin_id) out.push(ctx.paint.dim('  added by a plugin'));
  if (s.last_error) out.push(ctx.paint.yellow(`  ${s.last_error}`));
  if (full) {
    if ((s.header_names || []).length) out.push(`  headers: ${s.header_names.join(', ')}`);
    if ((s.env_names || []).length) out.push(`  env: ${s.env_names.join(', ')}`);
  }
  out.push(toolTable(s.tools || [], ctx, false));
  return out.join('\n');
}

function pluginText(p, ctx, full) {
  const out = [`${ctx.paint.bold(`${p.name} ${p.version || ''}`.trim())} (${p.id})  ${p.enabled ? 'on' : ctx.paint.dim('off')}  ${ctx.render.short(p.description || p.source || '', 80)}`];
  if ((p.prompts || []).length) out.push(`  quick prompts: ${p.prompts.map((x) => `/${x.name}`).join(', ')}`);
  if (p.mcp_server_id) out.push(ctx.paint.dim('  its tools come from an MCP server (teknik tools mcp)'));
  out.push(toolTable(p.tools || [], ctx, true));
  if (full && (p.settings || []).length) {
    out.push('  settings:');
    for (const f of p.settings) out.push(`    ${f.key}${f.required ? ' (required)' : ''}: ${f.secret ? (f.has_value ? 'saved' : 'not set') : f.value === undefined || f.value === null ? ctx.paint.dim(`default ${f.default ?? '-'}`) : JSON.stringify(f.value)}${f.help ? ctx.paint.dim(`  ${f.help}`) : ''}`);
  }
  return out.join('\n');
}

async function overview(ctx) {
  const c = api(ctx);
  const [servers, plugins] = await Promise.all([c.get('/api/mcp/servers'), c.get('/api/plugins')]);
  const r = { mcp_servers: servers.data || [], plugins: plugins.data || [] };
  k.view(ctx, (x) => [ctx.paint.bold('MCP servers'), x.mcp_servers.length ? x.mcp_servers.map((s) => serverText(s, ctx)).join('\n\n') : ctx.paint.dim('none (teknik tools mcp add)'),
    '', ctx.paint.bold('Plugins'), x.plugins.length ? x.plugins.map((p) => pluginText(p, ctx)).join('\n\n') : ctx.paint.dim('none (teknik tools plugins install <url or folder>)')].join('\n'));
  return r;
}

/* ---------- MCP servers ---------- */
async function servers(c) { return (await c.get('/api/mcp/servers')).data || []; }
const findServer = async (c, q) => k.pick(await servers(c), q, 'MCP server', { fields: ['name', 'slug'] });

async function headersFrom(ctx) {
  let h = {};
  if (ctx.flags.header) h = pairs(ctx.flags.header, ':');
  if (ctx.flags['headers-stdin']) Object.assign(h, pairs(await k.readStdin(ctx), ':'));
  return h;
}
async function envFrom(ctx) {
  let e = {};
  if (ctx.flags.env) e = pairs(String(ctx.flags.env).split(/\n|,(?=[A-Za-z_][A-Za-z0-9_]*=)/).join('\n'), '=');
  if (ctx.flags['env-stdin']) Object.assign(e, pairs(await k.readStdin(ctx), '='));
  return e;
}

// add <name> <url>, or add <name> --stdio -- <command> [args...]
async function mcpAdd(ctx, args) {
  const name = k.need(args, 0, 'a name', 'teknik tools mcp add <name> <url> | teknik tools mcp add <name> -- <command> [args...]');
  const stdio = ctx.flags.stdio || ctx.rest.length > 0;
  let body;
  if (stdio) {
    const [command, ...cargs] = ctx.rest.length ? ctx.rest : args.slice(1);
    if (!command) throw usage('Give the command after --: teknik tools mcp add <name> -- npx -y @modelcontextprotocol/server-filesystem ~/TeknikWork');
    body = { name, transport: 'stdio', command, args: cargs, env: await envFrom(ctx) };
  } else {
    const url = k.need(args, 1, 'the server URL', 'teknik tools mcp add <name> <url> [--header "Authorization: Bearer ..."]');
    if (!/^https?:\/\//i.test(url)) throw usage('The URL starts with http:// or https://. For a command on your computer use: teknik tools mcp add <name> -- <command> [args...]');
    body = { name, transport: 'http', url, headers: await headersFrom(ctx) };
  }
  const s = await api(ctx).post('/api/mcp/servers', body);
  k.view(ctx, (x) => `${x.last_error ? `Added, but it did not connect: ${x.last_error}` : `Connected: ${x.tools.length} tool${x.tools.length === 1 ? '' : 's'}.`}\n${serverText(x, ctx)}`);
  if (s.last_error) ctx.note(stdio ? 'Commands run on your computer through Teknik Core. Its tools appear once that computer is online with MCP on.' : '');
  return s;
}

async function mcpEdit(ctx, args) {
  const c = api(ctx);
  const s = await findServer(c, k.need(args, 0, 'an MCP server id or name'));
  const b = {};
  if (ctx.flags.name) b.name = ctx.flags.name;
  if (s.transport === 'http') {
    if (args[1]) b.url = args[1];
    if (ctx.flags.header || ctx.flags['headers-stdin']) b.headers = await headersFrom(ctx);
  } else {
    if (ctx.rest.length) { b.command = ctx.rest[0]; b.args = ctx.rest.slice(1); }
    if (ctx.flags.env || ctx.flags['env-stdin']) b.env = await envFrom(ctx);
  }
  if (!Object.keys(b).length) throw usage('Nothing to change: pass --name, a new URL, --header, --env, or -- <command> [args...].');
  const r = await c.patch(`/api/mcp/servers/${s.id}`, b);
  k.view(ctx, (x) => `Saved.\n${serverText(x, ctx, true)}`);
  return r;
}

const mcpShow = async (ctx, args) => { const s = await findServer(api(ctx), k.need(args, 0, 'an MCP server id or name')); k.view(ctx, (x) => serverText(x, ctx, true)); return s; };
const mcpList = async (ctx) => { const data = await servers(api(ctx)); k.view(ctx, (x) => (x.data.length ? x.data.map((s) => serverText(s, ctx)).join('\n\n') : 'No MCP servers yet. Add one with `teknik tools mcp add <name> <url>`.')); return { data }; };

function mcpToggle(on) {
  return async (ctx, args) => {
    const c = api(ctx);
    const s = await findServer(c, k.need(args, 0, 'an MCP server id or name'));
    const r = await c.patch(`/api/mcp/servers/${s.id}`, { enabled: on });
    k.view(ctx, () => `${s.name} is ${on ? 'on' : 'off'}.`);
    return r;
  };
}

async function mcpRefresh(ctx, args) {
  const c = api(ctx);
  const s = await findServer(c, k.need(args, 0, 'an MCP server id or name'));
  const r = await c.post(`/api/mcp/servers/${s.id}/refresh`, {});
  k.view(ctx, (x) => (x.last_error ? `Could not connect: ${x.last_error}` : `Reconnected: ${x.tools.length} tool${x.tools.length === 1 ? '' : 's'}.`));
  if (r.last_error) ctx.exitCode = 1;
  return r;
}

async function mcpRemove(ctx, args) {
  const c = api(ctx);
  const s = await findServer(c, k.need(args, 0, 'an MCP server id or name'));
  await k.confirm(ctx, `Remove the MCP server "${s.name}"?`);
  await c.del(`/api/mcp/servers/${s.id}`);
  k.view(ctx, () => `Removed ${s.name}.`);
  return { deleted: true, id: s.id };
}

// One tool of a server or plugin: --on/--off (enabled) and --auto/--no-auto ("no asking").
function toolPatch(ctx, kind, owner, toolName) {
  const t = k.pick(owner.tools || [], toolName, `tool of ${owner.name}`);
  const patch = {};
  if (ctx.flags.enabled !== undefined) patch.enabled = ctx.flags.enabled;
  if (ctx.flags.auto !== undefined) {
    if (kind === 'plugins' && t.read_only) throw usage(`${t.name} is read-only: it never asks.`);
    patch.auto = ctx.flags.auto;
  }
  if (!Object.keys(patch).length) throw usage('Say what to change: --enabled/--no-enabled, --auto (runs without asking) or --no-auto (asks first).');
  return { t, body: { tools: { [t.name]: patch } } };
}

async function mcpTool(ctx, args) {
  const c = api(ctx);
  const s = await findServer(c, k.need(args, 0, 'an MCP server id or name', 'teknik tools mcp tool <server> <tool> [--enabled|--no-enabled] [--auto|--no-auto]'));
  const { t, body } = toolPatch(ctx, 'mcp', s, k.need(args, 1, 'a tool name'));
  const r = await c.patch(`/api/mcp/servers/${s.id}`, body);
  const now = r.tools.find((x) => x.name === t.name) || t;
  k.view(ctx, () => `${now.name}: ${now.enabled ? 'on' : 'off'}, ${now.auto ? 'runs without asking' : 'asks first'}.`);
  return now;
}

const MCP = { list: mcpList, show: mcpShow, add: mcpAdd, edit: mcpEdit, on: mcpToggle(true), off: mcpToggle(false), refresh: mcpRefresh, tool: mcpTool, remove: mcpRemove };

/* ---------- plugins ---------- */
async function plugins(c) { return (await c.get('/api/plugins')).data || []; }
const findPlugin = async (c, q) => k.pick(await plugins(c), q, 'plugin', { fields: ['name', 'slug', 'id'] });

const plList = async (ctx) => { const data = await plugins(api(ctx)); k.view(ctx, (x) => (x.data.length ? x.data.map((p) => pluginText(p, ctx)).join('\n\n') : 'No plugins yet. Install one with `teknik tools plugins install <url or folder on the Core server>`.')); return { data }; };
const plShow = async (ctx, args) => { const p = await findPlugin(api(ctx), k.need(args, 0, 'a plugin id or name')); k.view(ctx, (x) => pluginText(x, ctx, true)); return p; };

async function plInstall(ctx, args) {
  const src = k.need(args, 0, 'a manifest URL or a folder on the Core server', 'teknik tools plugins install <url | folder>');
  const p = await api(ctx).post('/api/plugins', /^https?:\/\//i.test(src) ? { url: src } : { path: src });
  k.view(ctx, (x) => `Installed ${x.name} ${x.version || ''}`.trim() + `.\n${pluginText(x, ctx, true)}`);
  return p;
}

function plToggle(on) {
  return async (ctx, args) => {
    const c = api(ctx);
    const p = await findPlugin(c, k.need(args, 0, 'a plugin id or name'));
    const r = await c.patch(`/api/plugins/${p.id}`, { enabled: on });
    k.view(ctx, () => `${p.name} is ${on ? 'on' : 'off'}.`);
    return r;
  };
}

// settings <plugin> [key=value ...] [key= (clears)]. Secret values: --stdin reads "key=value" lines.
async function plSettings(ctx, args) {
  const c = api(ctx);
  const p = await findPlugin(c, k.need(args, 0, 'a plugin id or name', 'teknik tools plugins settings <plugin> [key=value ...]'));
  const given = args.slice(1);
  if (ctx.flags.stdin) given.push(...(await k.readStdin(ctx)).split('\n').filter((l) => l.trim()));
  if (!given.length) {
    k.view(ctx, (x) => (x.settings.length ? pluginText(x, ctx, true) : `${x.name} has no settings.`));
    return { id: p.id, name: p.name, settings: p.settings };
  }
  const settings = {};
  for (const kv of given) {
    const i = kv.indexOf('=');
    if (i <= 0) throw usage(`"${kv}" needs the form key=value (key= clears it).`);
    const key = kv.slice(0, i).trim(); const raw = kv.slice(i + 1);
    const f = (p.settings || []).find((x) => x.key === key);
    if (!f) throw usage(`${p.name} has no setting "${key}". Settings: ${(p.settings || []).map((x) => x.key).join(', ') || 'none'}.`);
    settings[key] = raw === '' ? null : f.type === 'boolean' ? k.onOff(raw, key) : f.type === 'number' ? Number(raw) : raw;
    if (f.type === 'number' && Number.isNaN(settings[key])) throw usage(`${key} must be a number.`);
  }
  const r = await c.patch(`/api/plugins/${p.id}`, { settings });
  k.view(ctx, () => `Saved ${Object.keys(settings).join(', ')} for ${p.name}.`);
  return r;
}

async function plTool(ctx, args) {
  const c = api(ctx);
  const p = await findPlugin(c, k.need(args, 0, 'a plugin id or name', 'teknik tools plugins tool <plugin> <tool> [--enabled|--no-enabled] [--auto|--no-auto]'));
  const { t, body } = toolPatch(ctx, 'plugins', p, k.need(args, 1, 'a tool name'));
  const r = await c.patch(`/api/plugins/${p.id}`, body);
  const now = r.tools.find((x) => x.name === t.name) || t;
  k.view(ctx, () => `${now.name}: ${now.enabled ? 'on' : 'off'}, ${now.read_only ? 'read-only' : now.auto ? 'runs without asking' : 'asks first'}.`);
  return now;
}

async function plRemove(ctx, args) {
  const c = api(ctx);
  const p = await findPlugin(c, k.need(args, 0, 'a plugin id or name'));
  await k.confirm(ctx, `Remove the plugin "${p.name}"?`);
  await c.del(`/api/plugins/${p.id}`);
  k.view(ctx, () => `Removed ${p.name}.`);
  return { deleted: true, id: p.id };
}

const PLUGINS = { list: plList, show: plShow, install: plInstall, on: plToggle(true), off: plToggle(false), settings: plSettings, tool: plTool, remove: plRemove };

/* ---------- prompts and direct runs ---------- */
async function prompts(ctx, args) {
  const data = (await api(ctx).get('/api/plugins/prompts')).data || [];
  if (args[0]) {
    const p = k.pick(data, args[0], 'quick prompt', { fields: ['name', 'title'], id: 'name' });
    k.view(ctx, (x) => x.prompt);
    return p;
  }
  k.view(ctx, (x) => (x.data.length ? ctx.render.table(x.data.map((p) => [`/${p.name}`, p.title || '', p.plugin_name || p.plugin, ctx.render.short(p.description || '', 60)]), ['Prompt', 'Title', 'Plugin', 'About'], ctx.paint) : 'No quick prompts. Plugins can add them.'));
  return { data };
}

// run <tool> [key=value ...] or --args '{"query":"..."}'. Core tools that never need approval.
async function runTool(ctx, args) {
  const name = k.need(args, 0, 'a tool name', 'teknik tools run <web_search|fetch_url|remember|recall|generate_image> [key=value ...] [--args json]');
  let a = ctx.flags.args ? k.jsonArg(ctx.flags.args, '--args') : {};
  for (const kv of args.slice(1)) {
    const i = kv.indexOf('=');
    if (i <= 0) throw usage(`"${kv}" needs the form key=value.`);
    a[kv.slice(0, i)] = kv.slice(i + 1);
  }
  if (!a || typeof a !== 'object' || Array.isArray(a)) a = {};
  const r = await api(ctx).post(`/api/tools/${encodeURIComponent(name)}/run`, { args: a }, { timeoutMs: 180000 });
  if (!r.ok) ctx.exitCode = 1;
  k.view(ctx, (x) => `${typeof x.result === 'string' ? x.result : JSON.stringify(x.result, null, 2)}${x.file ? `\nfile: ${x.file.url}` : ''}`);
  return r;
}

async function nested(ctx, table, name, aliases) {
  const sub = { ...ctx, args: ctx.args.slice(1) };
  const r = await k.dispatch(sub, `tools ${name}`, table, { def: 'list', aliases });
  ctx.view = sub.view; ctx.exitCode = sub.exitCode;
  return r;
}

const SUBS = {
  list: overview,
  mcp: (ctx) => nested(ctx, MCP, 'mcp', { ls: 'list', new: 'add', rm: 'remove', delete: 'remove', reconnect: 'refresh', enable: 'on', disable: 'off' }),
  plugins: (ctx) => nested(ctx, PLUGINS, 'plugins', { ls: 'list', add: 'install', rm: 'remove', delete: 'remove', upgrade: 'install', enable: 'on', disable: 'off', set: 'settings' }),
  prompts,
  run: runTool,
};

module.exports = {
  name: 'tools',
  summary: 'MCP servers and plugins that give Teknik more tools',
  usage: 'teknik tools [list | mcp ... | plugins ... | prompts [name] | run <tool> [key=value...]]',
  help: `
Subcommands:
  list                                 MCP servers and plugins with their tools
  mcp list | show <s>
  mcp add <name> <url>                 a remote server (--header "Authorization: Bearer ..." or --headers-stdin)
  mcp add <name> -- <command> [args]   a command on your computer, run by Teknik Core there (--env NAME=value, --env-stdin)
  mcp edit <s> [url | -- command...]   --name, --header, --env
  mcp on|off <s>, mcp refresh <s>, mcp remove <s>
  mcp tool <s> <tool>                  --enabled/--no-enabled, --auto (runs without asking)/--no-auto (asks first)
  plugins list | show <p>
  plugins install <url | folder>       a teknik-plugin.json URL (or its folder), or a folder on the Core server. Again upgrades
  plugins on|off <p>, plugins remove <p>
  plugins settings <p> [key=value...]  show or change settings (key= clears; --stdin reads key=value lines, for secrets)
  plugins tool <p> <tool>              --enabled/--no-enabled, --auto/--no-auto
  prompts [name]                       quick prompts from plugins (with a name: print its text)
  run <tool> [key=value...]            run web_search, fetch_url, remember, recall or generate_image directly (--args json)

Header and env values are stored encrypted and never shown again. Tools ask before running unless you set --auto.`,
  flags: {
    name: { type: 'string', short: 'n', value: 'text', desc: 'mcp edit: new name' },
    header: { type: 'string', short: 'H', value: '"Name: value"', desc: 'mcp: a request header (new lines separate several)' },
    'headers-stdin': { type: 'boolean', desc: 'mcp: read "Name: value" header lines from stdin' },
    env: { type: 'string', short: 'e', value: 'NAME=value', desc: 'mcp stdio: environment (comma or new line separates several)' },
    'env-stdin': { type: 'boolean', desc: 'mcp stdio: read NAME=value lines from stdin' },
    stdio: { type: 'boolean', desc: 'mcp add: the server is a command on your computer' },
    enabled: { type: 'boolean', desc: 'tool: turn it on (--no-enabled: off)' },
    auto: { type: 'boolean', desc: 'tool: run without asking (--no-auto: ask first)' },
    stdin: { type: 'boolean', desc: 'plugins settings: read key=value lines from stdin' },
    args: { type: 'string', value: 'json', desc: 'run: tool arguments as JSON' },
    ...k.YES,
  },
  features: ['settings.tools'],
  run: (ctx) => k.dispatch(ctx, 'tools', SUBS, { def: 'list', aliases: { ls: 'list', plugin: 'plugins', servers: 'mcp' } }),
  human: k.human,
  complete: (ctx, words) => (!words.length ? Object.keys(SUBS) : words.length === 1 && words[0] === 'mcp' ? Object.keys(MCP) : words.length === 1 && words[0] === 'plugins' ? Object.keys(PLUGINS) : []),
};
