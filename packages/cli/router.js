'use strict';
// The `teknik` command router. Every file in commands/ is a command (or an array of commands):
//   { name, summary, usage, flags: {name: {type:'boolean'|'string', short, desc, value, multiple}}, features: [registry ids],
//     hidden, passthrough, run(ctx) -> result, human(result, ctx) -> text }
// A passthrough command (teknik core, teknik server) gets every word after its name unparsed in ctx.args; only a
// leading --help / -h is ours.
// Later work packages add commands by adding files; nothing here needs to change.
// Conventions (docs/contracts.md section 30): every command takes --help and --json. With --json the result is one
// JSON value on stdout (lists as {data:[...]}), errors are {error:{message,type,code}} on stdout, and nothing else
// goes to stdout. Exit codes are in errors.js.
const fs = require('fs');
const path = require('path');
const { CliError, EXIT, usage } = require('./errors');
const { Config } = require('./config');
const { Prompter } = require('./prompt');
const render = require('./render');
const pkg = require('./package.json');

const GLOBAL_FLAGS = {
  help: { type: 'boolean', short: 'h', desc: 'show help for the command' },
  json: { type: 'boolean', desc: 'print the result as JSON on stdout' },
  profile: { type: 'string', value: 'name', desc: 'use this profile for one run (also TEKNIK_PROFILE)' },
  color: { type: 'boolean', desc: 'colour output (--no-color turns it off; NO_COLOR and TERM=dumb also do)' },
};
const TOP_FLAGS = {
  version: { type: 'boolean', short: 'V', desc: 'print the version' },
  features: { type: 'boolean', desc: 'list commands and the feature ids they cover (with --json)' },
};

function loadCommands(dir = path.join(__dirname, 'commands')) {
  const out = new Map();
  for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.js')).sort()) {
    const mod = require(path.join(dir, f));
    for (const c of Array.isArray(mod) ? mod : [mod]) {
      if (!c || typeof c.name !== 'string' || typeof c.run !== 'function') throw new Error(`commands/${f}: a command needs a name and run()`);
      if (out.has(c.name)) throw new Error(`commands/${f}: command "${c.name}" is defined twice`);
      out.set(c.name, { ...c, file: f, flags: c.flags || {} });
    }
  }
  return out;
}

// Parses argv against a flag spec. Returns {flags, args, rest}. Unknown flags and missing values are usage errors.
function parseArgs(argv, spec) {
  const flags = {}; const args = []; let rest = [];
  const shorts = {};
  for (const [k, v] of Object.entries(spec)) if (v.short) shorts[v.short] = k;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { rest = argv.slice(i + 1); break; }
    if (a.startsWith('--') && a.length > 2) {
      let name = a.slice(2); let val;
      const eq = name.indexOf('=');
      if (eq >= 0) { val = name.slice(eq + 1); name = name.slice(0, eq); }
      let def = spec[name];
      if (!def && name.startsWith('no-') && spec[name.slice(3)] && spec[name.slice(3)].type === 'boolean') {
        if (val !== undefined) throw usage(`--${name} takes no value`);
        flags[name.slice(3)] = false; continue;
      }
      if (!def) throw usage(`Unknown option --${name}. Run with --help to see the options.`);
      if (def.type === 'boolean') {
        if (val === undefined) flags[name] = true;
        else if (/^(true|1|yes)$/i.test(val)) flags[name] = true;
        else if (/^(false|0|no)$/i.test(val)) flags[name] = false;
        else throw usage(`--${name} is a switch: use --${name} or --no-${name}`);
        continue;
      }
      if (val === undefined && def.bare !== undefined) { flags[name] = def.bare; continue; } // --share alone, --share=view
      if (val === undefined) {
        if (i + 1 >= argv.length) throw usage(`--${name} needs a value${def.value ? ` (${def.value})` : ''}`);
        val = argv[++i];
      }
      if (def.multiple) (flags[name] = flags[name] || []).push(val); else flags[name] = val;
      continue;
    }
    if (a.startsWith('-') && a.length > 1 && !/^-\d/.test(a)) {
      const letters = a.slice(1);
      for (let j = 0; j < letters.length; j++) {
        const name = shorts[letters[j]];
        if (!name) throw usage(`Unknown option -${letters[j]}. Run with --help to see the options.`);
        if (spec[name].type === 'boolean') { flags[name] = true; continue; }
        const val = letters.slice(j + 1) || argv[++i];
        if (val === undefined) throw usage(`-${letters[j]} needs a value`);
        if (spec[name].multiple) (flags[name] = flags[name] || []).push(val); else flags[name] = val;
        break;
      }
      continue;
    }
    args.push(a);
  }
  return { flags, args, rest };
}

// The command name is the first argument that is not a global option (or a global option's value).
function splitCommand(argv) {
  const spec = { ...GLOBAL_FLAGS, ...TOP_FLAGS };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') return { name: null, index: -1 };
    if (a.startsWith('-')) {
      const name = a.replace(/^--?/, '').split('=')[0];
      const def = spec[name] || spec[Object.keys(spec).find((k) => spec[k].short === name)];
      if (def && def.type === 'string' && !a.includes('=')) i++;
      continue;
    }
    return { name: a, index: i };
  }
  return { name: null, index: -1 };
}

function flagLines(spec) {
  const rows = Object.entries(spec).map(([k, v]) => [`${v.short ? `-${v.short}, ` : '    '}--${k}${v.type === 'string' ? ` <${v.value || 'value'}>` : ''}`, v.desc || '']);
  return render.table(rows).split('\n').map((l) => `  ${l}`).join('\n');
}

function commandHelp(c) {
  const out = [`${c.usage || `teknik ${c.name}`}`, '', c.summary || ''];
  if (c.help) out.push('', c.help.trim());
  if (Object.keys(c.flags).length) out.push('', 'Options:', flagLines(c.flags));
  if (!c.passthrough) out.push('', 'Every command also takes:', flagLines(GLOBAL_FLAGS));
  return out.join('\n').replace(/\n{3,}/g, '\n\n');
}

function mainHelp(commands) {
  const rows = [...commands.values()].filter((c) => !c.hidden).map((c) => [c.name, c.summary || '']);
  return [
    `teknik ${pkg.version}: Teknik in the terminal.`,
    '',
    'Usage: teknik <command> [options]',
    '',
    'Commands:',
    render.table(rows).split('\n').map((l) => `  ${l}`).join('\n'),
    '',
    'Options:',
    flagLines({ ...GLOBAL_FLAGS, ...TOP_FLAGS }),
    '',
    'Start with `teknik setup`. `teknik <command> --help` shows a command\'s options.',
  ].join('\n');
}

// `teknik --features --json`: {version, commands:[{name:'teknik chats', features:[ids]}]}.
function featureList(commands) {
  return {
    version: pkg.version,
    commands: [...commands.values()].filter((c) => !c.hidden).map((c) => ({ name: `teknik ${c.name}`, features: [...(c.features || [])] })),
  };
}

function errorJson(e) {
  return { error: { message: e.message, type: e.type || 'failed', code: e.exit === undefined ? EXIT.failed : e.exit, ...(e.status ? { status: e.status } : {}) } };
}

// Runs one command line. io: {env, stdout, stderr, stdin, interactive, signal}. Returns the exit code.
async function main(argv, io = {}) {
  const env = io.env || process.env;
  const stdout = io.stdout || process.stdout;
  const stderr = io.stderr || process.stderr;
  const commands = io.commands || loadCommands();
  const { name, index } = splitCommand(argv);
  const wantsJson = argv.includes('--json');
  const writeOut = (s) => stdout.write(s.endsWith('\n') ? s : `${s}\n`);
  let prompter = null;
  try {
    if (!name) {
      const { flags } = parseArgs(argv, { ...GLOBAL_FLAGS, ...TOP_FLAGS });
      if (flags.version) { writeOut(flags.json ? JSON.stringify({ version: pkg.version }) : `teknik ${pkg.version}`); return EXIT.ok; }
      if (flags.features) { const f = featureList(commands); writeOut(flags.json ? JSON.stringify(f) : f.commands.map((c) => `${c.name}: ${c.features.join(', ') || '-'}`).join('\n')); return EXIT.ok; }
      if (flags.json) { writeOut(JSON.stringify({ version: pkg.version, commands: featureList(commands).commands.map((c) => c.name) })); return EXIT.ok; }
      // On a terminal, plain `teknik` opens the full-screen home (home.js); otherwise it prints help.
      if (!flags.help && io.home !== false) {
        const home = require('./home');
        if (home.canHome({ stdout }, env)) return await home.run({ commands, env: flags.profile ? { ...env, TEKNIK_PROFILE: flags.profile } : env, stdout, stderr });
      }
      writeOut(mainHelp(commands));
      return EXIT.ok;
    }
    if (name === 'help') {
      const target = argv[index + 1];
      if (!target || target.startsWith('-')) { writeOut(mainHelp(commands)); return EXIT.ok; }
      const c = commands.get(target);
      if (!c) throw usage(`There is no command "${target}". Run \`teknik --help\` to see them.`);
      writeOut(commandHelp(c)); return EXIT.ok;
    }
    const cmd = commands.get(name);
    if (!cmd) throw usage(`There is no command "${name}". Run \`teknik --help\` to see them.`);
    const argvRest = [...argv.slice(0, index), ...argv.slice(index + 1)];
    const { flags, args, rest } = cmd.passthrough
      ? { flags: /^(--help|-h)$/.test(argv[index + 1] || '') ? { help: true } : {}, args: argv.slice(index + 1), rest: [] }
      : parseArgs(argvRest, { ...GLOBAL_FLAGS, ...cmd.flags });
    if (flags.help) { writeOut(commandHelp(cmd)); return EXIT.ok; }
    const config = io.config || new Config(env);
    let prefColor = 'auto';
    try { prefColor = config.load().cli.prefs.color || 'auto'; } catch { /* reported when the command loads it */ }
    const paint = render.painter(render.colorOn({ env, stream: stdout, pref: prefColor, flag: flags.color }));
    const json = !!flags.json;
    prompter = io.prompter || new Prompter({ input: io.stdin || process.stdin, output: stderr, interactive: io.interactive, signal: io.signal });
    const ctx = {
      name, args, flags, rest, json, env, config, paint, render, version: pkg.version, commands,
      prompt: prompter, signal: io.signal, stdin: io.stdin || process.stdin,
      // stdout itself, for live feeds (one JSON line per event with --json) and terminal picture previews.
      stdout, out: writeOut,
      say: (s = '') => { if (!json) writeOut(String(s)); },
      // Raw output for streaming (no newline added; silent with --json), and the streams themselves (isTTY checks,
      // one JSON value per line for --watch style commands).
      write: (s = '') => { if (!json) stdout.write(String(s)); },
      stderr, interactive: io.interactive,
      note: (s = '') => { stderr.write(`${s}\n`); },
      exitCode: EXIT.ok,
    };
    for (const w of config.loaded ? config.warnings.splice(0) : []) ctx.note(w);
    const result = await cmd.run(ctx);
    for (const w of config.loaded ? config.warnings.splice(0) : []) ctx.note(w);
    if (json) writeOut(JSON.stringify(result === undefined ? { ok: true } : result));
    else if (cmd.human && result !== undefined) { const text = cmd.human(result, ctx); if (text) writeOut(text); }
    return ctx.exitCode;
  } catch (e) {
    const err = e instanceof CliError ? e : (io.signal && io.signal.aborted) || (e && e.name === 'AbortError')
      ? new CliError('Stopped.', { type: 'interrupted', exit: EXIT.interrupted })
      : new CliError((e && e.message) || String(e), { type: 'failed' });
    if (!(e instanceof CliError) && err.exit === EXIT.failed && env.TEKNIK_DEBUG) stderr.write(`${e && e.stack}\n`);
    if (wantsJson) writeOut(JSON.stringify(errorJson(err)));
    else stderr.write(`teknik: ${err.message}\n`);
    return err.exit;
  } finally {
    if (prompter && !io.prompter) prompter.close();
  }
}

module.exports = { main, loadCommands, parseArgs, splitCommand, featureList, commandHelp, mainHelp, errorJson, GLOBAL_FLAGS, TOP_FLAGS };
