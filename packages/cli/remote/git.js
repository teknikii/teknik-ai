'use strict';
// git.run for `teknik remote --stdio`: the same rules and results as desktop/src-tauri/src/code/git.rs. Runs `git`
// with an argument list (never a shell string), only a fixed set of subcommands, prompts and optional locks off.
const { spawn } = require('child_process');
const { failed } = require('./rpc');
const { ioMessage } = require('./fs');

const GIT_ALLOWED = ['status', 'diff', 'show', 'add', 'restore', 'commit', 'branch', 'switch', 'log', 'rev-parse'];

// Throws the Rust message, or returns nothing when the arguments are fine.
function gitCheckArgs(args) {
  if (!args.length) throw failed('no git command');
  const first = args[0];
  if (!GIT_ALLOWED.includes(first)) throw failed(`git ${first} is not allowed here`);
  if (args.some((a) => a.includes('\0'))) throw failed('bad argument');
  // `switch <branch>`: the branch must not look like an option. The one exception is the History view's "Check out"
  // of a commit: exactly `switch --detach <commit id>`.
  const detach = args.length === 3 && args[1] === '--detach' && /^[0-9a-f]{7,40}$/.test(args[2]);
  if (first === 'switch' && !detach && args.slice(1).some((a) => a.startsWith('-') && a !== '--')) throw failed('bad branch name');
}

function gitRun(cwd, args, { env = process.env, bin = 'git' } = {}) {
  gitCheckArgs(args);
  return new Promise((resolve, reject) => {
    let child;
    const fail = (e) => reject(failed(e && e.code === 'ENOENT' ? 'git is not installed' : ioMessage(e)));
    try {
      child = spawn(bin, ['-c', 'core.quotepath=off', '-c', 'color.ui=false', ...args], {
        cwd,
        env: { ...env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (e) { fail(e); return; }
    const out = []; const err = [];
    child.stdout.on('data', (b) => out.push(b));
    child.stderr.on('data', (b) => err.push(b));
    child.on('error', fail);
    child.on('close', (code) => {
      resolve({
        code: code === null ? -1 : code,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
      });
    });
  });
}

module.exports = { gitRun, gitCheckArgs, GIT_ALLOWED };
