'use strict';
// `teknik-core update | status | doctor | logs | bench | bugreport | autostart | start | stop | restart |
//  backend | components | pair | settings | reset | uninstall`. Plain words by default, --json for scripts.
const fs = require('fs');
const common = require('./common');
const update = require('./update');
const lc = require('./lifecycle');
const local = require('./local');
const { ask, canAsk, close, B } = require('./tty');

const BOOL = new Set(['read-only', 'json', 'check', 'rollback', 'force', 'fix', 'yes', 'keep-models', 'delete-models', 'keep-config', 'delete-old', 'skip-models', 'help', 'keep-conversations']);
// `settings set computer-use on` on Linux: what the app does on its switch, in the terminal (computer-use-setup.js).
async function cuSetupCli() {
  const setup = require('./computer-use-setup');
  const cu = setup.createComputerUseSetup({ platform: 'linux', getOn: () => true, setOn: () => {} });
  let s = cu.status();
  if (s.state === 'needs_permission' && s.action === 'install') {
    console.log(`Installing ${s.missing.join(', ')}. Linux asks for your password.`);
    s = await cu.install();
  }
  if (s.state === 'ready') console.log('Desktop control is ready on this computer.');
  else { console.log(s.message); if (s.command) console.log(`  ${s.command}`); }
}

function parse(argv) {
  const pos = []; const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-n') { flags.lines = argv[++i]; continue; }
    if (a.startsWith('--')) {
      const [k, inline] = a.slice(2).split('=');
      if (inline !== undefined) flags[k] = inline;
      else if (BOOL.has(k)) flags[k] = true;
      else { flags[k] = argv[i + 1]; i++; }
    } else pos.push(a);
  }
  return { pos, flags };
}
const print = (flags, obj, text) => { if (flags.json) console.log(JSON.stringify(obj, null, 2)); else if (text) console.log(text); };
const gb = (n) => (n ? common.fmtGB(n) : '?');
const mark = (s) => ({ ok: 'ok  ', warn: 'warn', fail: 'FAIL' })[s] || s;

async function waitJob(job) { // jobs run in this process for the CLI
  const { jobs } = require('./admin');
  for (;;) { const j = jobs.get(job.id); if (j && j.status !== 'running') return j; await new Promise((r) => setTimeout(r, 500)); }
}

// Folders besides the workspace that you may open from the Teknik app (docs/contracts.md section 34). Only this
// computer edits the list; Teknik Core cannot add one. A running Teknik Core picks a change up within 30 seconds.
const FOLDERS_HELP = `teknik-core settings folders                   the folders the Teknik app may open on this computer
teknik-core settings folders add <path>        add one (--label name, --read-only: browse and read, no edits)
teknik-core settings folders rm <path>         take one out of the list (nothing is deleted)
The workspace is always there. Ids: workspace, then f1, f2, ... in list order.`;
function foldersCmd(pos, flags) {
  const files = require('./files');
  const [verb = 'list', target] = pos;
  if (flags.help || verb === 'help') return console.log(FOLDERS_HELP);
  const show = (list) => (list.length ? list.map((f, i) => `  f${i + 1}  ${f.path}${f.label ? `  (${f.label})` : ''}${f.write ? '' : '  read-only'}`).join('\n') : '  none yet (teknik-core settings folders add <path>)');
  const ws = () => { const c = common.readConfig(); return c.workspace || '~/TeknikWork'; };
  if (verb === 'list') { const list = files.foldersList(common.readConfig); return print(flags, { workspace: ws(), folders: list }, `The Teknik app can open:\n  workspace  ${ws()}\n${show(list)}`); }
  if (verb === 'add') {
    const r = files.foldersAdd(common.readConfig, common.writeConfig, target, { label: flags.label, readOnly: !!flags['read-only'] });
    return print(flags, r, `Added ${r.added}${r.write ? '' : ' (read-only)'}. The Teknik app can open it once Teknik Core here picks it up (within 30 seconds).\n${show(r.folders)}`);
  }
  if (verb === 'rm' || verb === 'remove') {
    const r = files.foldersRemove(common.readConfig, common.writeConfig, target);
    return print(flags, r, `Took ${r.removed} out of the list. Nothing in it was deleted.\n${show(r.folders)}`);
  }
  throw new Error(FOLDERS_HELP);
}

const COMMANDS = {
  async update(argv) {
    const { pos, flags } = parse(argv);
    if (flags.help) return console.log('teknik-core update            update Teknik Core on this computer from the Core it joined (restarts; rolls back if it does not reconnect)\n  --check                        only say what is available (Teknik Core and components)\n  --rollback                     go back to the previous Teknik Core version\n  --components [name|all]        update llama.cpp, llama-swap, whisper.cpp, stable-diffusion.cpp\n  --force                        reinstall even when up to date');
    if (flags.rollback) { const r = pos[0] && pos[0] !== 'engine' ? update.rollbackComponent(pos[0]) : update.rollbackEngine(); return print(flags, r, r.phase ? `Went back from ${r.from} to ${r.to}. Teknik Core restarts now.` : `${r.name}: previous version is back.`); }
    if (flags.check) {
      const e = await update.checkEngine().catch((err) => ({ error: err.message, current: update.installedVersion() }));
      const c = await update.checkComponents();
      return print(flags, { engine: e, components: c }, [
        e.error ? `Teknik Core ${e.current}: could not ask the Core (${e.error})` : `Teknik Core ${e.current}${e.available ? ` -> ${e.latest} available${e.changelog ? `: ${e.changelog}` : ''}` : ' (up to date)'}`,
        ...c.map((x) => `${x.name.padEnd(22)}${!x.installed ? 'not installed' : x.error ? `${x.current || '?'} (check failed: ${x.error})` : `${x.current || '?'}${x.available ? ` -> ${x.latest} available` : ' (up to date)'}`}`),
      ].join('\n'));
    }
    if (flags.components !== undefined) {
      const name = typeof flags.components === 'string' ? flags.components : (pos[0] || 'all');
      const names = name === 'all' ? Object.keys(update.COMPONENTS).filter((n) => update.COMPONENTS[n].installed()) : [name];
      const results = [];
      for (const n of names) {
        if (!flags.json) process.stdout.write(`${n}: `);
        let r; try { r = await update.updateComponent(n, { force: !!flags.force }); } catch (e) { r = { name: n, updated: false, error: e.message }; }
        results.push(r);
        if (!flags.json) console.log(r.updated ? `updated ${r.from || '?'} -> ${r.to}` : r.rolledBack ? `rolled back (${r.error})` : r.error ? r.error : `up to date (${r.from})`);
      }
      return flags.json ? print(flags, { results }) : undefined;
    }
    const r = await update.updateEngine({ force: !!flags.force });
    print(flags, r, r.phase === 'up_to_date' ? `Teknik Core is up to date (${r.from}).` : `Updating Teknik Core ${r.from} -> ${r.to}. It restarts now; if it does not reconnect to Teknik Core within a minute, the previous version comes back by itself.`);
  },

  async status(argv) {
    const { flags } = parse(argv); const s = await lc.status();
    const g = s.hardware.gpu;
    print(flags, s, [
      `${B('Teknik Core')} ${s.engine.version} on ${s.host}`,
      `Core:          ${s.core.url || 'not set'}${s.core.connected === true ? ' (connected)' : s.core.connected === false ? ' (not connected)' : ''}`,
      `Model server:  ${s.services.modelServer}${s.services.modelServerHealthy ? ', answering' : ', not answering'}; Teknik Core service: ${s.services.engine}; start with the computer: ${s.autostart}`,
      `GPU:           ${g.name || 'none found'}${g.vramTotal ? `, ${gb(g.vramUsed)} of ${gb(g.vramTotal)} used` : ''}${g.busyPercent !== null ? `, ${g.busyPercent}% busy` : ''}${g.tempC ? `, ${g.tempC} C` : ''}`,
      `CPU/RAM:       ${s.hardware.cpuTempC ? `${s.hardware.cpuTempC} C, ` : ''}${gb(s.hardware.ramTotal - s.hardware.ramFree)} of ${gb(s.hardware.ramTotal)} RAM used`,
      `Components:    ${Object.entries(s.components).map(([k, v]) => `${k} ${v || '-'}`).join(', ')} (backend ${s.backend})`,
      s.engine.lastUpdate ? `Last update:   ${s.engine.lastUpdate.from} -> ${s.engine.lastUpdate.to}: ${s.engine.lastUpdate.phase}${s.engine.lastUpdate.error ? ` (${s.engine.lastUpdate.error})` : ''}` : '',
    ].filter(Boolean).join('\n'));
  },

  async doctor(argv) {
    const { flags } = parse(argv); let d = await lc.doctor();
    if (flags.fix) {
      for (const c of d.checks.filter((x) => x.autofix)) { try { const r = await lc.doctorFix(c.id); if (!flags.json) console.log(`fixed ${c.id}: ${r.did}`); } catch (e) { if (!flags.json) console.log(`could not fix ${c.id}: ${e.message}`); } }
      d = await lc.doctor();
    }
    print(flags, d, [...d.checks.map((c) => `[${mark(c.status)}] ${c.title}: ${c.detail}${c.status !== 'ok' && c.fix ? `\n        Fix: ${c.fix}${c.autofix ? ' (teknik-core doctor --fix does this)' : ''}` : ''}`),
      '', d.status === 'ok' ? 'Everything looks good.' : d.status === 'warn' ? 'Works, with warnings above.' : 'Something needs fixing (see above).'].join('\n'));
    if (d.status === 'fail') process.exitCode = 1;
  },

  async logs(argv) {
    const { pos, flags } = parse(argv); const r = lc.logs({ unit: pos[0] || flags.unit || 'engine', lines: Number(flags.lines) || 200 });
    print(flags, r, r.lines.join('\n'));
  },

  async bench(argv) {
    const { flags } = parse(argv);
    if (!flags.json) console.log('Measuring each role (the first answer loads the model, so this takes a minute or two)...');
    const r = await lc.bench({ roles: flags.role ? String(flags.role).split(',') : undefined });
    print(flags, r, r.results.length ? r.results.map((x) => (x.error ? `${x.role.padEnd(6)} ${x.model}: failed (${x.error})` : `${x.role.padEnd(6)} ${x.model}: ${x.tokensPerSecond} tokens/s (prompt ${x.promptTokensPerSecond || '?'} tok/s, load ${x.loadS} s). ${x.advice}`)).join('\n') : 'No models have a role yet: teknik-core models');
  },

  async bugreport(argv) {
    const { flags } = parse(argv); const r = await lc.bugReport(); delete r.base64;
    print(flags, r, `Saved ${r.file} (${gb(r.size)}). Secrets are removed. Send it to whoever helps you.`);
  },

  async autostart(argv) {
    const { pos, flags } = parse(argv);
    if (!pos[0]) return print(flags, { autostart: lc.autostartState() }, `Start with the computer: ${lc.autostartState()}`);
    const r = lc.setAutostart(/^(on|true|yes|1|enable)$/i.test(pos[0])); print(flags, r, `Start with the computer: ${r.autostart}`);
  },
  async start(argv) { const { flags } = parse(argv); print(flags, lc.swapControl('start'), 'Model server started.'); },
  async stop(argv) { const { flags } = parse(argv); print(flags, lc.swapControl('stop'), 'Model server stopped (GPU memory is free).'); },
  async restart(argv) { const { flags } = parse(argv); print(flags, lc.swapControl('restart'), 'Model server restarted.'); },

  async backend(argv) {
    const { pos, flags } = parse(argv);
    if (!pos[0]) return print(flags, { backend: update.backend() }, `GPU backend: ${update.backend()} (choices: vulkan, rocm, cuda, cpu)`);
    const r = await local.switchBackend(pos[0]);
    print(flags, r, r.switched ? `Now using ${r.backend} (llama.cpp ${r.llamaCpp}).` : `Kept ${r.backend}: ${r.error}`);
    if (!r.switched) process.exitCode = 1;
  },

  async components(argv) {
    const { pos, flags } = parse(argv); const [verb, what] = pos;
    if (!verb || verb === 'list') {
      const s = local.componentsState();
      return print(flags, s, [`voice    ${s.voice ? 'on' : 'off'}`, `images   ${s.images ? `on (${s.imageModel === 'chroma' ? 'Chroma1-HD' : 'Z-Image Turbo'})` : 'off'}`, `sandbox  ${s.sandbox ? 'on' : 'off'}${s.tools ? '' : ' (Hands-on computer tools are off)'}`, `mcp      ${s.mcp ? 'on' : 'off'}`].join('\n'));
    }
    if (verb === 'add') { const r = await local.addComponent(what, { imageModel: flags['image-model'], skipModels: !!flags['skip-models'] }); return print(flags, r, `Added ${what}.${r.error ? ` The model server did not restart cleanly: ${r.error}` : ''}`); }
    if (verb === 'remove') { const r = await local.removeComponent(what, { deleteModels: !!flags['delete-models'] }); return print(flags, r, `Removed ${what}.${r.note ? ` ${r.note}` : ''}${r.modelsKept ? ' Its model files were kept (--delete-models removes them).' : ''}`); }
    throw new Error('teknik-core components [list | add <voice|images|sandbox|mcp> | remove <...>] [--image-model chroma|zimage] [--delete-models]');
  },

  async pair(argv) {
    const { pos, flags } = parse(argv);
    if (!pos[0]) throw new Error('teknik-core pair <code> [--core https://your-core] [--name this-pc]   (make a code in Teknik: Settings > Install)');
    const r = await local.pair(pos[0], { core: flags.core, name: flags.name }); print(flags, r, `Paired with ${r.core} as "${r.name}". Teknik Core restarts and connects.`);
  },

  async settings(argv) {
    const { pos, flags } = parse(argv);
    if (!pos[0] || pos[0] === 'get') { const s = local.settingsGet(); return print(flags, s, Object.entries(s).map(([k, v]) => `${k.padEnd(11)}${v}`).join('\n')); }
    if (pos[0] === 'folders') return foldersCmd(pos.slice(1), flags);
    if (pos[0] === 'set' && pos[1] === 'computer-use' && /^(on|true|1|yes)$/i.test(String(pos[2] || '')) && !flags.json) {
      console.log('Computer use lets the AI in a Hands-on chat see this whole screen and use the mouse and keyboard, in any app,\nwith your sign-ins. Only turn it on if you watch it work. Stop it any time: Stop in the chat, Ctrl+Alt+Shift+Esc\n(macOS: Control+Option+Shift+Esc), or push the mouse into the top-left corner of the screen.');
    }
    if (pos[0] === 'set' && pos[1]) {
      const r = await local.settingsSet(pos[1], pos[2] ?? '', { deleteOld: !!flags['delete-old'] });
      print(flags, r, Object.entries(r).map(([k, v]) => `${k}: ${v}`).join('\n'));
      // Linux: install what desktop control needs now, the same way the app does (Linux asks for the password).
      if (pos[1] === 'computer-use' && /^(on|true|1|yes)$/i.test(String(pos[2] || '')) && !flags.json && process.platform === 'linux') await cuSetupCli();
      return undefined;
    }
    throw new Error('teknik-core settings [get] | settings set <name|workspace|hf-token|backend|core|tools|mcp|admin|sessions|browser|browser-window|computer-use|models-dir> <value> | settings folders [list|add <path> [--label L] [--read-only]|rm <path>]');
  },

  // Start over: models (and, unless kept, conversations) go; then pick new models with teknik-core models setup.
  async reset(argv) {
    const { flags } = parse(argv);
    let keepConversations = !!flags['keep-conversations'];
    if (!flags.yes) {
      if (!canAsk()) throw new Error('run this in a terminal, or pass --yes (and --keep-conversations to keep them)');
      const st = common.store(); st.rescan();
      const list = st.list();
      console.log('Start over: this stops the model server and deletes these models:');
      for (const e of list) console.log(`  ${e.name}  ${e.locations ? '(your own copy: only forgotten, the file stays)' : gb(e.size)}`);
      if (!list.length) console.log('  (no models)');
      if (!flags['keep-conversations']) { const k = await ask('Also delete your conversations, Crew and memories on this computer? (y/N): '); keepConversations = !/^y/i.test(k || ''); }
      const go = await ask('Start over now? (y/N): '); close();
      if (!/^y/i.test(go || '')) return console.log('Nothing was deleted.');
    }
    const r = local.reset({ keepConversations });
    print(flags, r, `Deleted ${r.removedModels.length} models, ${gb(r.freed)} freed.${r.conversations ? ' Conversations deleted.' : ' Conversations kept.'}${r.kept.length ? ` Your own copies stay where they are: ${r.kept.join(', ')}.` : ''}\nPick new models with: teknik-core models setup`);
  },

  async uninstall(argv) {
    const { flags } = parse(argv);
    let keepModels = flags['delete-models'] ? false : true; let keepConfig = !!flags['keep-config'];
    if (!flags.yes) {
      if (!canAsk()) throw new Error('run this in a terminal, or pass --yes (with --delete-models / --keep-config as you like)');
      const p = common.paths();
      console.log(`This removes Teknik Core from this computer (services, program files, the teknik-core command).`);
      const m = await ask(`Keep your models in ${p.models}? (Y/n): `); keepModels = !/^n/i.test(m || '');
      const c = await ask(`Keep your settings in ${p.config}? (y/N): `); keepConfig = /^y/i.test(c || '');
      const go = await ask('Uninstall now? (y/N): '); close();
      if (!/^y/i.test(go || '')) return console.log('Nothing was removed.');
    }
    const r = local.uninstall({ keepModels, keepConfig });
    print(flags, r, `Removed ${r.removed.length} items.${r.keptModels ? ` Your models are still in ${r.keptModels}.` : ''}${r.keptConfig ? ` Your settings are still in ${r.keptConfig}.` : ''}`);
  },
};

const DESCRIBE = {
  update: 'update Teknik Core and its components (with rollback)', status: 'versions, services, GPU, memory and the Core link',
  doctor: 'find problems and how to fix them (--fix applies safe fixes)', logs: 'recent log lines (engine or model-server)',
  bench: 'measure tokens per second for each model role', bugreport: 'a .tar.gz with logs and settings (secrets removed)',
  autostart: 'start with the computer: on or off', start: 'start the model server', stop: 'stop the model server', restart: 'restart the model server',
  backend: 'switch the GPU backend: vulkan, rocm, cuda or cpu', components: 'add or remove voice, images, sandbox, MCP',
  pair: 'connect to a Teknik Core with a pairing code', settings: 'see or change settings (move the models folder too; folders the app may open)', uninstall: 'remove Teknik Core from this computer', reset: 'start over: delete the models (and, unless kept, conversations), then pick new ones',
};

function register(registerCommand) {
  for (const [name, fn] of Object.entries(COMMANDS)) {
    registerCommand(name, DESCRIBE[name], async (argv) => {
      try { await fn(argv); } catch (e) { console.error(e.message); process.exitCode = 1; }
      if (!['update'].includes(name) || !argv.includes('--components')) { /* nothing open */ }
    });
  }
}

module.exports = { register, parse, COMMANDS };
