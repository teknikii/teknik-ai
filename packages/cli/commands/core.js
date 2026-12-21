'use strict';
// teknik core ...: passes through to `teknik-core`, Teknik Core on this computer without a window
// (node/teknik-engine.js: models, status, doctor, the dashboard and the rest). Arguments, the terminal and the exit
// code are passed through unchanged; `teknik core --help` is the only thing answered here.
//
// Where it looks, first found:
//   1. TEKNIK_CORE_BIN: a program, or a teknik-engine.js (run with Node)
//   2. teknik-core, teknik-engine or teknik-node on the PATH (what computer/install.sh puts in ~/.local/bin)
//   3. an install in the Teknik data folder: $TEKNIK_HOME/teknik-engine/teknik-engine.js
//      (TEKNIK_HOME defaults to ~/.local/share/teknik, %LOCALAPPDATA%\Teknik on Windows), with its own Node if it has one
//   4. a Teknik checkout: node/teknik-engine.js in this folder or one above it, or in the checkout teknik runs from
const fs = require('fs');
const path = require('path');
const { dirs } = require('../config');
const pt = require('../passthrough');

// The subcommands of node/engine/cli.js (and `run`, `version` from teknik-engine.js / cli.js). The passthrough test
// checks this list against the real one, so a new teknik-core command shows up here or the test says so.
const SUBCOMMANDS = [
  ['(nothing)', 'the dashboard in a terminal; otherwise starts it like run'],
  ['run', 'start it (what the service runs)'],
  ['ui', 'the full-screen dashboard: Home, Models, Memory, Context, Connections, Logs, Health, Settings'],
  ['serve', 'run Teknik Core (the server and web app) on this computer, no Docker needed'],
  ['models', 'install, swap, edit, replace and delete models'],
  ['ops', 'list the admin operations this computer supports (used by the Teknik Core it joined)'],
  ['update', 'update Teknik Core and its components (with rollback)'],
  ['status', 'versions, services, GPU, memory and the Core link'],
  ['doctor', 'find problems and how to fix them (--fix applies safe fixes)'],
  ['logs', 'recent log lines (engine or model-server)'],
  ['bench', 'measure tokens per second for each model role'],
  ['bugreport', 'a .tar.gz with logs and settings (secrets removed)'],
  ['autostart', 'start with the computer: on or off'],
  ['start', 'start the model server'],
  ['stop', 'stop the model server'],
  ['restart', 'restart the model server'],
  ['backend', 'switch the GPU backend: vulkan, rocm, cuda or cpu'],
  ['components', 'add or remove voice, images, sandbox, MCP'],
  ['pair', 'connect to a Teknik Core with a pairing code'],
  ['settings', 'see or change settings (move the models folder too)'],
  ['folders', 'the folders the Teknik app may open here: list, add <path> [--read-only], rm <path>'],
  ['reset', 'start over: delete the models (and, unless kept, conversations), then pick new ones'],
  ['uninstall', 'remove Teknik Core from this computer'],
  ['version', 'the installed version'],
  ['help', 'teknik-core\'s own help'],
];

const PATH_NAMES = ['teknik-core', 'teknik-engine', 'teknik-node'];
const node = (env) => {
  const own = path.join(dirs(env).data, 'node', 'bin', process.platform === 'win32' ? 'node.exe' : 'node');
  return pt.executable(own) ? own : process.execPath;
};

// Returns {how, file, args, label} or null.
function findCore(env = process.env, { cwd = process.cwd() } = {}) {
  if (env.TEKNIK_CORE_BIN) {
    const f = path.resolve(cwd, env.TEKNIK_CORE_BIN);
    if (/\.c?js$/i.test(f) && pt.isFile(f)) return { how: 'env', file: node(env), args: [f], label: f };
    if (pt.executable(f)) return { how: 'env', file: f, args: [], label: f };
    return null;
  }
  // A teknik-core alias may itself call `teknik core`: after one hop, look only at files.
  if (!pt.alreadyIn(env, 'core')) {
    for (const n of PATH_NAMES) {
      const f = pt.which(n, env);
      if (f) return { how: 'path', file: f, args: [], label: n };
    }
  }
  const installed = path.join(dirs(env).data, 'teknik-engine', 'teknik-engine.js');
  if (pt.isFile(installed)) return { how: 'installed', file: node(env), args: [installed], label: installed };
  for (const root of pt.checkoutRoots(cwd)) {
    const f = path.join(root, 'node', 'teknik-engine.js');
    if (pt.isFile(f) && pt.isFile(path.join(root, 'node', 'engine', 'cli.js'))) return { how: 'checkout', file: process.execPath, args: [f], label: f };
  }
  return null;
}

function installHint(ctx) {
  let core = null;
  try { const p = ctx.config.active(); if (p && p.kind === 'core' && p.core) core = String(p.core).replace(/\/+$/, ''); } catch { /* not set up */ }
  const lines = [
    'Teknik Core is not installed on this computer (no teknik-core command was found).',
    'Install it with the installer your Teknik Core serves:',
    `  curl -fsSL ${core || '<your Teknik Core address>'}/install/core.sh | bash`,
    'or make an install command in Teknik: Settings > Install. In a Teknik checkout, run this from inside it.',
  ];
  if (ctx.env.TEKNIK_CORE_BIN) lines.splice(0, 1, `TEKNIK_CORE_BIN is set to ${ctx.env.TEKNIK_CORE_BIN}, but that is not a program or a teknik-engine.js file.`);
  return lines.join('\n');
}

module.exports = {
  name: 'core',
  summary: 'Teknik Core on this computer: models, status, doctor, the dashboard (runs teknik-core)',
  usage: 'teknik core [command] [options]',
  passthrough: true,
  help: `
Everything after \`teknik core\` goes to teknik-core unchanged, and its exit code comes back.
\`teknik core <command> --help\` shows that command's options; most take --json.

Commands:
${pt.subcommandLines('teknik core', SUBCOMMANDS)}

teknik core finds teknik-core on the PATH (also as teknik-engine or teknik-node), in the Teknik data folder
($TEKNIK_HOME/teknik-engine), or in a Teknik checkout. Set TEKNIK_CORE_BIN to use another copy.`,
  flags: {},
  features: [
    'computer.tray', 'computer.autostart', 'computer.setup', 'computer.local-core', 'computer.attach', 'computer.models',
    'computer.context', 'computer.health', 'computer.gpu', 'computer.extras', 'computer.remote', 'computer.kokoro',
    'computer.updates', 'tui.picker', 'tui.lifecycle', 'tui.ops', 'computer.folders',
  ],
  complete(ctx, words) { return words.length ? [] : SUBCOMMANDS.map(([n]) => n).filter((n) => !n.startsWith('(')); },
  async run(ctx) {
    const found = findCore(ctx.env);
    if (!found) throw pt.missing(installHint(ctx), 'core_not_installed');
    const env = pt.childEnv(ctx.env, 'core');
    if (found.how === 'installed' && !env.TEKNIK_HOME) env.TEKNIK_HOME = dirs(ctx.env).data;
    ctx.exitCode = await pt.run(found.file, [...found.args, ...ctx.args], { env, label: found.label });
    return undefined;
  },
  findCore,
  SUBCOMMANDS,
};
