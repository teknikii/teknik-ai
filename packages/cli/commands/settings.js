'use strict';
// teknik settings: Settings > General and Permissions on the Core (docs/contracts.md section 6), plus the terminal's
// own settings (colour, updates, the OpenCode version `teknik code` uses), kept in cli.json (section 30).
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const A = require('../admin');
const { usage } = require('../errors');
const { checkUrl } = require('../config');
const perms = require('../permissions');

const ACTIONS = ['show', 'set', 'instructions', 'permissions', 'code', 'terminal'];
// Tools that act on a computer and ask first unless allowed here (core/settings.js APPROVABLE).
const APPROVABLE = { pc_shell: 'Run commands on your computer', pc_write_file: 'Write files on your computer' };
const TOOL_ALIAS = { shell: 'pc_shell', commands: 'pc_shell', write: 'pc_write_file', files: 'pc_write_file' };

const onOff = (v, what) => {
  if (/^(on|yes|true|1)$/i.test(String(v))) return true;
  if (/^(off|no|false|0)$/i.test(String(v))) return false;
  throw usage(`${what} is on or off`);
};

// Opens $VISUAL / $EDITOR on a temp file with text; returns the edited text.
function editText(ctx, text) {
  const editor = ctx.env.VISUAL || ctx.env.EDITOR || (process.platform === 'win32' ? 'notepad' : 'vi');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teknik-edit-'));
  const file = path.join(dir, 'instructions.md');
  fs.writeFileSync(file, text);
  try {
    const r = spawnSync(editor, [file], { stdio: 'inherit', shell: process.platform === 'win32' });
    if (r.error || r.status !== 0) throw usage(`The editor (${editor}) did not finish cleanly; nothing was saved.`);
    return fs.readFileSync(file, 'utf8');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

function terminalPrefs(ctx) {
  const prefs = ctx.config.load().cli.prefs;
  return {
    color: prefs.color || 'auto',
    updates: { auto: prefs.updates.auto !== false, url: prefs.updates.url || null, env_url: ctx.env.TEKNIK_UPDATE_URL || null },
    opencode: { version: prefs.opencode.version || null, env_version: ctx.env.TEKNIK_OPENCODE_VERSION || null, plugin: ctx.env.TEKNIK_PLUGIN || null },
  };
}

const settings = {
  name: 'settings',
  summary: 'Settings: instructions, default model, chat history, permissions, and this terminal\'s own settings',
  usage: 'teknik settings [show|set|instructions|permissions|code|terminal] ...',
  help: `
  teknik settings                       the settings on your Core
  teknik settings set <name> <value>    default-model <model>, history <0 or 4-10000 messages>, summarize on|off,
                                        instructions <text> (or - to read stdin, or "" to clear)
  teknik settings instructions [--edit] show your instructions, or edit them in $EDITOR
  teknik settings permissions           the mode for new chats and which computer actions run without asking
  teknik settings permissions mode <ask|edits|auto|plan|bypass>    the mode for new chats and projects
  teknik settings permissions model-check on|off    Auto asks the Quick model about commands it cannot classify
  teknik settings permissions allow|ask <pc_shell|pc_write_file>
  teknik settings code [--opencode-version <v>|--reset]    the OpenCode version \`teknik code\` uses (default: pinned)
  teknik settings terminal [color auto|always|never] [updates on|off] [update-url <url>|none]`,
  flags: {
    edit: { type: 'boolean', desc: 'instructions: open them in $EDITOR' },
    'opencode-version': { type: 'string', value: 'v', desc: 'code: use this OpenCode version' },
    reset: { type: 'boolean', desc: 'code: back to the pinned OpenCode version' },
  },
  features: ['settings.general', 'settings.permissions', 'code.settings'],
  async run(ctx) {
    const [act, rest] = A.action(ctx, ACTIONS, 'show');
    // The terminal's own settings work for every profile, even before setup.
    if (act === 'code') {
      if (ctx.flags.reset) ctx.config.setPref(['opencode', 'version'], null);
      else if (ctx.flags['opencode-version'] !== undefined) {
        const v = String(ctx.flags['opencode-version']).replace(/^v/, '');
        if (!/^\d+\.\d+\.\d+([-.][\w.]+)?$|^latest$/.test(v)) throw usage('--opencode-version is a version like 2.6.4, or latest');
        ctx.config.setPref(['opencode', 'version'], v);
      }
      return terminalPrefs(ctx).opencode;
    }
    if (act === 'terminal') {
      for (let i = 0; i < rest.length; i += 2) {
        const [k, v] = [rest[i], rest[i + 1]];
        if (v === undefined) throw usage(`${k} needs a value`);
        if (k === 'color' || k === 'colour') { if (!['auto', 'always', 'never'].includes(v)) throw usage('color is auto, always or never'); ctx.config.setPref(['color'], v); }
        else if (k === 'updates') ctx.config.setPref(['updates', 'auto'], onOff(v, 'updates'));
        else if (k === 'update-url') ctx.config.setPref(['updates', 'url'], /^(none|off|-)$/i.test(v) ? null : checkUrl(v, 'update-url'));
        else throw usage(`Unknown terminal setting "${k}". Use color, updates or update-url.`);
      }
      return terminalPrefs(ctx);
    }
    // Own AI: instructions and the default model live on this computer (packages/cli/local); permissions and chat
    // history are Core settings.
    const p = ctx.config.require(ctx.flags.profile);
    const coreOnly = act === 'permissions' || (act === 'set' && /^(history|summarize)$/.test(rest[0] || ''));
    const { core } = p.kind === 'local' && !coreOnly
      ? { core: await require('../local').clientFor(ctx) }
      : A.coreFor(ctx, 'Core settings (terminal settings: `teknik settings terminal`)');
    switch (act) {
      case 'show': return core.get('/api/settings');
      case 'instructions': {
        const s = await core.get('/api/settings');
        if (!ctx.flags.edit) return { instructions: s.instructions };
        if (!ctx.prompt.interactive) throw usage('--edit needs a terminal. Use `teknik settings set instructions -` with stdin instead.');
        const next = editText(ctx, s.instructions || '');
        if (next === s.instructions) return { instructions: s.instructions, changed: false };
        const out = await core.patch('/api/settings', { instructions: next.replace(/\s+$/, '') });
        return { instructions: out.instructions, changed: true };
      }
      case 'set': {
        const [name, ...vals] = rest;
        let value = vals.join(' ');
        if (!name) throw usage('Say what to set: default-model, history, summarize or instructions.');
        const b = {};
        if (name === 'instructions') {
          if (value === '-') value = (await A.readStream(ctx.stdin)).toString('utf8').replace(/\s+$/, '');
          if (value.length > 8000) throw usage('Instructions are at most 8000 characters.');
          b.instructions = value;
        } else if (name === 'default-model' || name === 'model') {
          if (!value) throw usage('Say which model, e.g. main, coder, quick or provider:model.');
          b.default_model = value;
        } else if (name === 'history') {
          const n = /^all$/i.test(value) ? 0 : Number(value);
          if (!Number.isInteger(n)) throw usage('history is how many recent messages go to the model word for word: 0 (all) or 4 to 10000');
          b.history = { recent: n };
        } else if (name === 'summarize') {
          b.history = { summarize: onOff(value, 'summarize') };
        } else throw usage(`Unknown setting "${name}". Use default-model, history, summarize or instructions.`);
        return core.patch('/api/settings', b);
      }
      case 'permissions': {
        const [verb, tool] = rest;
        let s = await core.get('/api/settings');
        let auto = new Set(s.auto_approve || []);
        if (verb === 'mode') {
          if (!tool) throw usage('Use: teknik settings permissions mode ask|edits|auto|plan|bypass');
          const m = await perms.parseMode(tool, 'The mode');
          const body = { default_mode: m };
          if (m === 'bypass') { ctx.note(`Bypass: ${(await perms.loadPermissions()).BYPASS_WARNING}`); body.bypass_ok = true; }
          s = await core.patch('/api/settings', { permissions: body });
        } else if (verb === 'model-check') {
          s = await core.patch('/api/settings', { permissions: { model_check: onOff(tool, 'model-check') } });
        } else if (verb) {
          if (!['allow', 'ask'].includes(verb)) throw usage('Use: teknik settings permissions allow|ask <pc_shell|pc_write_file>');
          const t = TOOL_ALIAS[tool] || tool;
          if (!APPROVABLE[t]) throw usage(`The tools that can run without asking are ${Object.keys(APPROVABLE).join(' and ')}.`);
          if (verb === 'allow') auto.add(t); else auto.delete(t);
          const out = await core.patch('/api/settings', { auto_approve: [...auto] });
          auto = new Set(out.auto_approve || []);
        }
        const pm = s.permissions || {};
        return {
          mode: pm.default_mode || 'auto', model_check: !!pm.model_check, bypass_ok: !!pm.bypass_ok,
          data: Object.entries(APPROVABLE).map(([id, title]) => ({ tool: id, title, runs: auto.has(id) ? 'without asking' : 'asks first' })),
        };
      }
      default: throw usage('unknown action');
    }
  },
  human(r, ctx) {
    const { paint, render } = ctx;
    const act = ctx.args[0] || 'show';
    if (act === 'show' || act === 'set') {
      const h = r.history || {};
      return render.kv([['Default model', r.default_model], ['Chat history', h.recent ? `the newest ${h.recent} messages word for word${h.summarize ? ', older ones summarized' : ', older ones left out'}` : 'all messages'],
        ['Runs without asking', (r.auto_approve || []).length ? r.auto_approve.join(', ') : 'nothing (always asks)'],
        ['Role mappings', Object.keys(r.aliases || {}).length ? Object.entries(r.aliases).map(([k, v]) => `${k}: ${v.model}`).join(', ') : null],
        ['Instructions', r.instructions ? render.short(r.instructions.replace(/\s+/g, ' '), 100) : 'none']], paint);
    }
    if (act === 'instructions') return r.changed === false ? 'No change.' : (r.instructions || paint.dim('(no instructions)'));
    if (act === 'permissions') {
      const label = { ask: 'Ask', edits: 'Accept edits', auto: 'Auto', plan: 'Plan', bypass: 'Bypass' }[r.mode] || r.mode;
      return `${render.kv([['Mode for new chats and projects', r.mode === 'bypass' ? paint.yellow(label) : label], ['Check unclear commands with the Quick model', r.model_check ? 'on' : 'off']], paint)}\n\n`
        + render.table(r.data.map((x) => [x.tool, x.title, x.runs === 'without asking' ? paint.yellow(x.runs) : x.runs]), ['tool', 'what', 'runs'], paint);
    }
    if (act === 'code') return render.kv([['OpenCode version', r.version || 'pinned (the tested one)'], ['TEKNIK_OPENCODE_VERSION', r.env_version], ['TEKNIK_PLUGIN', r.plugin]], paint);
    if (act === 'terminal') return render.kv([['Colour', r.color], ['Automatic updates', r.updates.auto ? 'on' : 'off'], ['Update feed', r.updates.url || 'the one it was installed from'], ['TEKNIK_UPDATE_URL', r.updates.env_url]], paint);
    return JSON.stringify(r, null, 2);
  },
};

module.exports = settings;
