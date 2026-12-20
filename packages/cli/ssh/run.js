'use strict';
// `teknik code --ssh <target>` (this computer) and `teknik code --tunnel <id>` (the remote), docs/contracts.md
// section 32.
//
// This computer: probe the remote (offer to install teknik there), start the proxy on 127.0.0.1:L with a random
// token T, write a ticket {url: http://127.0.0.1:<P>, token: T, ...} on the remote (umask 077), then
// `ssh -t -o ExitOnForwardFailure=yes -R 127.0.0.1:<P>:127.0.0.1:<L> -- <target> "<teknik> code --tunnel <id> ..."`.
// A busy P (exit 255, "remote port forwarding failed") gets a new P and ticket, at most 5 tries. When ssh exits the
// proxy stops and the ticket is removed (best effort); the exit code is ssh's.
//
// The remote: read and delete the ticket at once, refuse it when missing, expired, of an unknown version or (POSIX)
// readable by others; run OpenCode with TEKNIK_CORE=<url>, TEKNIK_API_KEY=T and OPENCODE_CONFIG_CONTENT (the
// `teknik` provider with apiKey {env:TEKNIK_API_KEY} and the ticket's models, plus the Teknik plugin with core:<url>).
// The remote user's opencode.json and cli.json are never written.
//
// The AI key (a Core's tk_ key or a provider key) and the Core or provider address are never sent: not in a file,
// not in argv, not in the environment. The remote only gets T and http://127.0.0.1:<P>.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { dirs, cleanUrl } = require('../config');
const { CliError, EXIT, notSetUp } = require('../errors');
const pt = require('../passthrough');
const ssh = require('./ssh');
const { parseTarget } = require('./target');
const { startProxy, token: newToken } = require('./proxy');
const inst = require('./install');

const WIN = process.platform === 'win32';
const TICKET_TTL_MS = 2 * 60 * 1000;
const TRIES = 5;
const ID = /^[0-9a-f]{16}$/;
const TICKETS = '${TEKNIK_CONFIG_DIR:-$HOME/.config/teknik}/tunnels';

const newId = () => crypto.randomBytes(8).toString('hex');
const randomPort = () => 49152 + crypto.randomInt(0, 65535 - 49152 + 1);

// ---------- this computer ----------

// The models the remote's `teknik` provider lists: the Core's three, or the own-AI profile's model.
function ticketModels(profile, coreModels) {
  if (profile.kind === 'core') return JSON.parse(JSON.stringify(coreModels));
  const m = profile.provider && profile.provider.model;
  return m ? { [m]: { name: m, capabilities: { tools: true, input: ['text'], output: ['text'] } } } : {};
}

function ticket({ port, token, kind, models, now = Date.now() }) {
  return { v: 1, url: `http://127.0.0.1:${port}`, token, kind, models, from: os.hostname(), expires_at: new Date(now + TICKET_TTL_MS).toISOString() };
}

const writeTicketCommand = (id) => ssh.shCommand(`umask 077; mkdir -p "${TICKETS}" && cat > "${TICKETS}/${id}.json"`);
const removeTicketsCommand = (ids) => ssh.shCommand(`rm -f ${ids.map((id) => `"${TICKETS}/${id}.json"`).join(' ')}`);

// The words `teknik code --tunnel` gets on the remote.
function tunnelArgs(id, o, target) {
  const a = ['code', '--tunnel', id];
  if (o.review) a.push('--review');
  if (o.continueId) a.push('--continue', o.continueId);
  if (target.path) a.push(target.path);
  a.push('--', ...o.opencode);
  return a;
}

// The store adapter the proxy answers /api from in own-AI mode (null when this install has none).
async function ownStore(env) {
  const { storeModulePath, storeDir } = require('../local/index');
  const file = env.TEKNIK_LOCAL_STORE ? path.resolve(env.TEKNIK_LOCAL_STORE) : storeModulePath();
  if (!file || !pt.isFile(file)) return null;
  const mod = require(file);
  const make = mod.createStore || (mod.default && mod.default.createStore);
  return make ? make({ dir: storeDir(env) }) : null;
}

// ctx: the router's ctx; o: code.js parseArgs result (o.ssh set); helpers: {activeProfile, CORE_MODELS}.
async function sshLaunch(ctx, o, { activeProfile, CORE_MODELS }) {
  const env = ctx.env;
  const target = parseTarget(o.ssh);
  const profile = activeProfile(ctx, o);
  if (!profile) throw notSetUp('Teknik is not set up on this computer yet. Run `teknik setup` (or `teknik login --core <address>`), then `teknik code --ssh` again.');
  if (profile.kind === 'local' && !(profile.provider && profile.provider.base_url)) throw notSetUp(`Profile "${profile.name}" has no provider address. Run \`teknik setup --own-ai\`.`);
  if (profile.kind === 'local' && !(profile.provider && profile.provider.model)) ctx.note(`Profile "${profile.name}" has no model chosen yet; pick one with /models on the remote, or run \`teknik setup --own-ai --model <id>\` here.`);

  ctx.note(`Checking ${target.display}`);
  let probe = await inst.probe(ctx, target);
  if (!inst.tunnelReady(probe)) {
    ctx.note(probe.teknik ? `teknik ${probe.teknik.version || ''} on ${target.display} is too old for --ssh.` : `teknik is not installed on ${target.display}.`);
    const r = await inst.install(ctx, target, { yes: o.install, nodeFromNodejs: o.nodeFromNodejs, flag: '--install', probe });
    probe = r.probe;
    ctx.note(`Installed teknik ${r.version} on ${target.display}.`);
  }

  let store = null; let providers = null;
  if (profile.kind === 'local') {
    store = await ownStore(env);
    if (!store) ctx.note('This install has no local store, so the remote session is not saved in your history.');
    if (profile.provider.kind === 'anthropic') providers = await require('../providers').loadProviders();
  }
  const T = newToken();
  const models = ticketModels(profile, CORE_MODELS);
  const proxy = await startProxy({ profile, token: T, remote: target.display, models, store, providers });
  const ids = [];
  let result = null;
  try {
    for (let i = 0; i < TRIES; i++) {
      const id = newId(); const P = randomPort();
      ids.push(id);
      const t = JSON.stringify(ticket({ port: P, token: T, kind: profile.kind, models }));
      const w = await ssh.capture(target, { command: writeTicketCommand(id), batch: true, input: t, env, timeoutMs: 60000 });
      if (w.code !== 0) throw ssh.sshFailed(target, w, 'Starting the session');
      if (i === 0) ctx.note(`Starting OpenCode on ${target.display}; the AI stays on this computer (${profile.kind === 'core' ? 'your Teknik Core' : 'your own AI'}).`);
      result = await ssh.interactive(target, { command: ssh.teknikCommand(tunnelArgs(id, o, target)), forward: { remote: P, local: proxy.port }, env, stderr: ctx.stderr });
      if (!(result.code === 255 && /remote port forwarding failed/i.test(result.stderr))) break;
      if (i < TRIES - 1) ctx.note(`Port ${P} is busy on ${target.display}; trying another.`);
    }
  } finally {
    await proxy.close();
    if (ids.length) await ssh.capture(target, { command: removeTicketsCommand(ids), batch: true, env, timeoutMs: 15000 }).catch(() => {});
  }
  if (result && result.code === 255 && /remote port forwarding failed/i.test(result.stderr)) {
    throw new CliError(`ssh could not open a port on ${target.display} after ${TRIES} tries. Check that AllowTcpForwarding is on in its sshd_config.`, { type: 'ssh_forward_failed' });
  }
  ctx.exitCode = result ? result.code : EXIT.failed;
  return undefined;
}

// ---------- the remote ----------

function ticketFile(id, env = process.env) { return path.join(dirs(env).config, 'tunnels', `${id}.json`); }

const unusable = (why) => new CliError(`this ssh ticket is not usable (${why}). Start again with \`teknik code --ssh\` on your computer.`, { type: 'bad_ticket', exit: EXIT.failed });

// Reads and deletes the ticket; returns it, or throws exit 1.
function takeTicket(id, env = process.env, { now = Date.now(), platform = process.platform } = {}) {
  if (!ID.test(String(id || ''))) throw unusable('bad id');
  const file = ticketFile(id, env);
  let st;
  try { st = fs.lstatSync(file); } catch { throw unusable('missing'); }
  let text = null;
  try {
    if (st.isFile()) text = fs.readFileSync(file, 'utf8');
  } finally {
    try { fs.unlinkSync(file); } catch { /* already gone */ }
  }
  if (!st.isFile()) throw unusable('not a file');
  if (platform !== 'win32' && (st.mode & 0o077)) throw unusable('other users could read it');
  let t;
  try { t = JSON.parse(text); } catch { throw unusable('not JSON'); }
  if (!t || t.v !== 1) throw unusable('unknown version');
  if (!/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(String(t.url || ''))) throw unusable('bad address');
  if (typeof t.token !== 'string' || t.token.length < 20) throw unusable('no token');
  const exp = Date.parse(t.expires_at);
  if (!Number.isFinite(exp) || exp < now) throw unusable('expired');
  if (t.kind !== 'core' && t.kind !== 'local') throw unusable('unknown kind');
  return { ...t, models: t.models && typeof t.models === 'object' && !Array.isArray(t.models) ? t.models : {} };
}

// OPENCODE_CONFIG_CONTENT for a tunnel run: the `teknik` provider over the tunnel and the plugin pointed at it.
function tunnelConfig(t, { pluginSpec, pluginOptions = {} }) {
  const url = cleanUrl(t.url);
  const ids = Object.keys(t.models);
  const cfg = {
    $schema: 'https://opencode.ai/config.json',
    providers: {
      teknik: {
        name: t.kind === 'core' ? 'Teknik' : 'Your own AI (through ssh)',
        env: ['TEKNIK_API_KEY'],
        package: '@opencode/ai/providers/openai-compatible',
        settings: { baseURL: `${url}/v1`, apiKey: '{env:TEKNIK_API_KEY}', headerTimeout: 600000 },
        models: t.models,
      },
    },
    plugins: [{ package: pluginSpec, options: { mirror: true, tools: true, context: true, commands: true, websearch: t.kind === 'core' ? 'auto' : false, ...pluginOptions, core: url, keyEnv: 'TEKNIK_API_KEY' } }],
  };
  if (ids.length) cfg.model = `teknik/${ids.includes('coder') ? 'coder' : ids[0]}`;
  return cfg;
}

// helpers: {ensureOpencode, reviewConfig, pluginSpec, extraPluginOptions, SENTINEL write}.
async function tunnelLaunch(ctx, o, helpers) {
  const env = ctx.env;
  const t = takeTicket(o.tunnel, env);
  const cfg = tunnelConfig(t, { pluginSpec: helpers.pluginSpec(env), pluginOptions: helpers.extraPluginOptions(env) });
  ctx.stdout.write(ssh.SENTINEL('TUNNEL'));
  ctx.note(`AI from ${String(t.from || 'your computer').slice(0, 80)} through ssh`);
  const words = o.opencode.slice();
  // The folder: the first word, as the local side sends it (~/... is expanded here).
  if (words[0] && (words[0] === '~' || words[0].startsWith('~/'))) words[0] = path.join(os.homedir(), words[0].slice(1));
  let cwd;
  if (words[0] && words[0].startsWith('/')) {
    let isDir = false; try { isDir = fs.statSync(words[0]).isDirectory(); } catch { /* missing */ }
    if (!isDir) throw new CliError(`There is no folder ${words[0]} on this computer.`, { type: 'no_folder' });
    cwd = words[0]; // OpenCode opens the folder it is given; starting there too keeps the plugin's folder right
  }
  const oc = await helpers.ensureOpencode(ctx, { update: false });
  const child = { ...env, TEKNIK_CORE: cleanUrl(t.url), TEKNIK_API_KEY: t.token, OPENCODE_CONFIG_CONTENT: JSON.stringify(cfg) };
  delete child.TEKNIK_PROFILE;
  let args = words;
  if (o.continueId) child.TEKNIK_CONTINUE = o.continueId;
  if (o.review) child.OPENCODE_CONFIG_CONTENT = helpers.reviewConfig(child.OPENCODE_CONFIG_CONTENT);
  if ((o.continueId || o.review) && !args.includes('--standalone')) args = ['--standalone', ...args];
  ctx.exitCode = await pt.run(oc.file, args, { env: child, cwd, label: 'OpenCode' });
  return undefined;
}

module.exports = { sshLaunch, tunnelLaunch, takeTicket, tunnelConfig, ticket, ticketModels, tunnelArgs, ticketFile, writeTicketCommand, removeTicketsCommand, newId, randomPort, TICKET_TTL_MS, TRIES, ID, WIN };
