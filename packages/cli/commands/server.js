'use strict';
// teknik server ...: passes through to the Teknik Core admin tool, `node bin/teknik.js` (API keys, computer tokens,
// the web password, two-factor, migrations). It needs the Core's database, so it runs where the Core runs:
//   - a Core started with Docker (a compose file with a running `core` service): docker compose exec core node bin/teknik.js
//   - a Core checkout run with Node: node bin/teknik.js in that folder
// Where it looks, first found: TEKNIK_SERVER_DIR, this folder and the ones above it, the checkout teknik runs from,
// /opt/teknik (where install/self-host.sh puts it). TEKNIK_SERVER_MODE=docker|node skips the Docker check.
// Arguments, the terminal and the exit code are passed through unchanged; `teknik server --help` is answered here.
const path = require('path');
const pt = require('../passthrough');
const { CliError, usage } = require('../errors');

// What bin/teknik.js does (its header comment). The passthrough test checks these against that file.
const SUBCOMMANDS = [
  ['migrate', 'apply database migrations (creates TEKNIK_SECRET_KEY in .env if missing)'],
  ['key create <name> [--user u] [--scopes a,b]', 'make an API key (full access unless --scopes)'],
  ['key list', 'list API keys'],
  ['key revoke <id>', 'revoke an API key (open streams on it are cut at once)'],
  ['scopes', 'list the API key scopes'],
  ['engine-token create <name>', 'a token for a computer that joins this Teknik Core (old name: node-token)'],
  ['engine-token list', 'list computer tokens'],
  ['engine-token revoke <id>', 'revoke a computer token'],
  ['password set [--user u]', 'set the web password (reads it from stdin or asks)'],
  ['2fa status [--user u]', 'two-factor sign-in state'],
  ['2fa disable [--user u]', 'turn off codes, passkeys and recovery codes (for lockouts)'],
];

const COMPOSE_FILES = ['compose.yaml', 'compose.yml', 'docker-compose.yaml', 'docker-compose.yml'];
const isCheckout = (dir) => pt.isFile(path.join(dir, 'bin', 'teknik.js')) && pt.isFile(path.join(dir, 'core', 'db.js'));
const composeFile = (dir) => COMPOSE_FILES.map((f) => path.join(dir, f)).find(pt.isFile) || null;

function candidates(env, cwd) {
  if (env.TEKNIK_SERVER_DIR) return [path.resolve(cwd, env.TEKNIK_SERVER_DIR)];
  const list = pt.checkoutRoots(cwd);
  if (process.platform !== 'win32') list.push('/opt/teknik');
  return [...new Set(list)];
}

// Returns {dir, compose} for the first Core folder, or null.
function findServerDir(env = process.env, { cwd = process.cwd() } = {}) {
  for (const dir of candidates(env, cwd)) if (isCheckout(dir)) return { dir, compose: composeFile(dir) };
  return null;
}

// docker or node for a found folder. With a compose file, Docker is used when its `core` service is running.
async function pickMode(found, env) {
  const want = String(env.TEKNIK_SERVER_MODE || '').toLowerCase();
  if (want && want !== 'docker' && want !== 'node') throw usage(`TEKNIK_SERVER_MODE must be docker or node, not "${env.TEKNIK_SERVER_MODE}".`);
  if (want) return { mode: want };
  if (!found.compose) return { mode: 'node' };
  const docker = pt.which('docker', env);
  if (!docker) return { mode: 'node', note: null };
  const r = await pt.capture(docker, ['compose', '-f', found.compose, 'ps', '--status', 'running', '-q', 'core'], { env, cwd: found.dir });
  if (r.code === 0 && r.stdout.trim()) return { mode: 'docker' };
  // Docker is there but this user may not use it (self-host.sh runs Docker as root): say so, then try Node.
  const why = r.code !== 0 && /permission denied/i.test(r.stderr) ? r.stderr.trim().split('\n').pop() : null;
  return { mode: 'node', note: why };
}

function notFound(env) {
  const lines = env.TEKNIK_SERVER_DIR
    ? [`TEKNIK_SERVER_DIR is ${env.TEKNIK_SERVER_DIR}, but there is no Teknik Core there (bin/teknik.js and core/ are missing).`]
    : ['No Teknik Core server was found here. `teknik server` runs the Core admin tool (bin/teknik.js) where the Core runs.'];
  lines.push(
    'Run it from inside the Core\'s folder (a Teknik checkout, or the folder install/self-host.sh made, /opt/teknik by',
    'default), or set TEKNIK_SERVER_DIR=<folder>. To set up a Core server, run install/self-host.sh from the Teknik',
    'repository (github.com/teknikii/teknik-ai). For Teknik Core on this computer, use `teknik core`.',
  );
  return lines.join('\n');
}

module.exports = {
  name: 'server',
  summary: 'Teknik Core admin on the server: API keys, computer tokens, password, two-factor (runs bin/teknik.js)',
  usage: 'teknik server <command> [options]',
  passthrough: true,
  help: `
Everything after \`teknik server\` goes to the Core admin tool (node bin/teknik.js) unchanged, and its exit code
comes back. It needs the Core's database, so run it on the computer where the Core runs.

Commands:
${pt.subcommandLines('teknik server', SUBCOMMANDS)}

--user defaults to owner. The old form \`node bin/teknik.js ...\` keeps working.

teknik server looks for the Core in TEKNIK_SERVER_DIR, this folder and the ones above it, the checkout teknik runs
from, then /opt/teknik. With a compose file and a running \`core\` service it uses
\`docker compose exec core node bin/teknik.js\`; otherwise Node in that folder. TEKNIK_SERVER_MODE=docker or node
picks one.`,
  flags: {},
  features: ['admin.server'],
  complete(ctx, words) {
    if (!words.length) return [...new Set(SUBCOMMANDS.map(([n]) => n.split(' ')[0]))];
    if (words.length === 1) return [...new Set(SUBCOMMANDS.filter(([n]) => n.startsWith(`${words[0]} `)).map(([n]) => n.split(' ')[1]))];
    return [];
  },
  async run(ctx) {
    const found = findServerDir(ctx.env);
    if (!found) throw pt.missing(notFound(ctx.env), 'server_not_found');
    const env = pt.childEnv(ctx.env, 'server');
    const { mode, note } = await pickMode(found, ctx.env);
    if (mode === 'docker') {
      const docker = pt.which('docker', ctx.env);
      if (!docker) throw new CliError('TEKNIK_SERVER_MODE is docker, but the docker command was not found.', { type: 'docker_missing' });
      const tty = process.stdin.isTTY && process.stdout.isTTY;
      const args = ['compose', ...(found.compose ? ['-f', found.compose] : []), 'exec', ...(tty ? [] : ['-T']), 'core', 'node', 'bin/teknik.js', ...ctx.args];
      ctx.exitCode = await pt.run(docker, args, { env, cwd: found.dir, label: 'docker compose' });
      return undefined;
    }
    if (note) ctx.note(`teknik: found a compose file in ${found.dir} but could not ask Docker about it (${note}); running the admin tool with Node instead. If the Core runs in Docker, try again with sudo or as a user in the docker group.`);
    ctx.exitCode = await pt.run(process.execPath, [path.join(found.dir, 'bin', 'teknik.js'), ...ctx.args], { env, cwd: found.dir, label: 'bin/teknik.js' });
    return undefined;
  },
  findServerDir,
  pickMode,
  SUBCOMMANDS,
};
