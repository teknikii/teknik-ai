'use strict';
// `teknik-core <command> [sub] [flags]`. Commands register here; each takes --json and --help.
// No command (or `run`) starts the Engine connector itself (what the systemd service runs).
const commands = new Map(); // name -> {describe, main(argv)}
function registerCommand(name, describe, main) { commands.set(name, { describe, main }); }

// The full-screen dashboard (also what `teknik-core` with no arguments opens in a terminal).
registerCommand('ui', 'the full-screen dashboard: Home, Models, Memory, Context, Connections, Logs, Health, Settings', async () => {
  const T = require('./common').requireTui();
  if (!T.canTui()) { console.error('teknik-core ui needs a terminal. Use the commands instead (teknik-core help).'); process.exitCode = 1; return; }
  await require('./dashboard').start();
});
// Teknik Core itself on this computer (embedded PGlite database, no Docker): the desktop Core pack's runtime, headless.
registerCommand('serve', 'run Teknik Core (the server and web app) on this computer, no Docker needed', (argv) => require('./serve').main(argv));
registerCommand('models', 'install, swap, edit, replace and delete models', (argv) => require('./models-cli').main(argv));
registerCommand('ops', 'list the admin operations this computer supports (used by the Teknik Core it joined)', async (argv) => {
  const ops = require('./admin').listOps();
  if (argv.includes('--json')) console.log(JSON.stringify(ops, null, 2)); else for (const o of ops) console.log(`  ${o.name.padEnd(18)}${o.destructive ? '(confirm) ' : ''}${o.describe}`);
});

// Folders the Teknik app may open on this computer (same as `teknik-core settings folders`).
registerCommand('folders', 'the folders the Teknik app may open here: list, add <path> [--read-only], rm <path>', (argv) => require('./lifecycle-cli').COMMANDS.settings(['folders', ...argv]).catch((e) => { console.error(e.message); process.exitCode = 1; }));
// Lifecycle: update, status, doctor, logs, bench, bugreport, autostart, start/stop/restart, backend, components, pair, settings, uninstall
require('./lifecycle-cli').register(registerCommand);

function help() {
  const lines = ['teknik-core: Teknik Core for this computer, without a window (runs your models; can join another Teknik Core)', '',
    '  teknik-core                    the dashboard (in a terminal); otherwise starts it like run', '  teknik-core run                start it (what the service runs)'];
  for (const [n, c] of commands) lines.push(`  teknik-core ${n.padEnd(17)}${c.describe}`);
  lines.push('  teknik-core version', '', 'Add --help to a command for its options, --json for machine-readable output.');
  return lines.join('\n');
}

async function main(argv) {
  const [cmd, ...rest] = argv;
  if (cmd === 'help' || cmd === '--help' || cmd === '-h') { console.log(help()); return; }
  if (cmd === 'version' || cmd === '--version') { console.log((() => { try { return require('../package.json').version; } catch { return 'dev'; } })()); return; }
  const c = commands.get(cmd);
  if (!c) { console.error(`unknown command: ${cmd}\n\n${help()}`); process.exitCode = 1; return; }
  await c.main(rest);
}

module.exports = { main, registerCommand, commands, help };
