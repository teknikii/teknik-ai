'use strict';
// `teknik-core serve`: Teknik Core itself (the server, its web app and API) on this computer, on the embedded PGlite
// database, without Docker and without a window. It is the same runtime the desktop app's Core pack runs
// (packages/core-runtime/main.js, "local" mode): one Core for the people who use this computer, with this computer's
// models linked to it. Nothing here points at a hosted service: the Core listens on 127.0.0.1 (or the local network
// with --lan) and every other address is the owner's choice.
const fs = require('fs');
const os = require('os');
const path = require('path');

const HELP = `teknik-core serve: run Teknik Core on this computer (embedded database, no Docker)

  teknik-core serve [--port N] [--lan] [--data <folder>] [--resources <folder>] [--password-stdin] [--json]

  --port N            the port Teknik Core listens on (default 47320, or the last one used)
  --lan               let devices on your network reach it (default: this computer only)
  --data <folder>     where the database, files and settings live
                      (default: TEKNIK_CORE_DATA, else <Teknik data folder>/core-here)
  --resources <dir>   the folder with core/, app/ and packages/core-runtime/ (a Teknik checkout or the
                      teknik/ folder of a Core pack; default: TEKNIK_CORE_RESOURCES, else the checkout this runs from)
  --password-stdin    read the owner password from the first line of stdin (at least 10 characters)
  --json              JSON lines instead of words ({"event":"ready","url":...} when it is ready)

It prints a sign-in link that works once, from this computer, for one minute. Press Enter for a new one.
Models: the ones in the Teknik Core models folders are used (teknik-core models adds them).
Stop it with Ctrl+C.`;

function parse(argv) {
  const o = { json: false, lan: undefined, port: undefined, data: undefined, resources: undefined, passwordStdin: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]; const next = () => { const v = argv[++i]; if (v === undefined) throw new Error(`${a} needs a value`); return v; };
    if (a === '--help' || a === '-h' || a === 'help') o.help = true;
    else if (a === '--json') o.json = true;
    else if (a === '--lan') o.lan = true;
    else if (a === '--no-lan') o.lan = false;
    else if (a === '--port') { o.port = Number(next()); if (!Number.isInteger(o.port) || o.port < 1 || o.port > 65535) throw new Error('--port takes a number from 1 to 65535'); }
    else if (a === '--data') o.data = next();
    else if (a === '--resources') o.resources = next();
    else if (a === '--password-stdin') o.passwordStdin = true;
    else throw new Error(`unknown option ${a} (teknik-core serve --help)`);
  }
  return o;
}

const isRuntime = (dir) => !!dir && fs.existsSync(path.join(dir, 'packages', 'core-runtime', 'main.js')) && fs.existsSync(path.join(dir, 'core', 'server.js'));

// The Core files: an explicit folder, TEKNIK_CORE_RESOURCES, or the Teknik checkout (or Core pack) this file is in.
function findResources(explicit, env = process.env) {
  const want = explicit || env.TEKNIK_CORE_RESOURCES;
  if (want) {
    const d = path.resolve(want.replace(/^~(?=$|\/)/, os.homedir()));
    if (isRuntime(d)) return d;
    throw Object.assign(new Error(`${d} does not have Teknik Core in it (core/server.js and packages/core-runtime/main.js).`), { code: 'no_runtime' });
  }
  const here = path.join(__dirname, '..', '..');
  if (isRuntime(here)) return path.resolve(here);
  throw Object.assign(new Error('Teknik Core\'s server files are not on this computer: this teknik-core install only runs models. '
    + '`teknik-core serve` runs from a Teknik checkout or a Teknik Core pack: run it there, or pass --resources <folder> (or set TEKNIK_CORE_RESOURCES).'), { code: 'no_runtime' });
}

function defaultData(env = process.env) {
  if (env.TEKNIK_CORE_DATA) return path.resolve(env.TEKNIK_CORE_DATA);
  const home = env.TEKNIK_HOME || path.join(os.homedir(), '.local', 'share', 'teknik');
  return path.join(home, 'core-here');
}

const readLine = () => new Promise((resolve) => {
  let buf = '';
  const onData = (c) => { buf += c; const i = buf.indexOf('\n'); if (i >= 0) { done(buf.slice(0, i)); } };
  const done = (v) => { process.stdin.off('data', onData); process.stdin.off('end', onEnd); process.stdin.pause(); resolve(v.replace(/\r$/, '')); };
  const onEnd = () => done(buf);
  process.stdin.setEncoding('utf8'); process.stdin.on('data', onData); process.stdin.once('end', onEnd); process.stdin.resume();
});

// Starts Teknik Core. Returns {app, url, stop()} (the CLI keeps it running until a signal; tests call stop()).
async function serve(argv = [], { env = process.env, out = (s) => console.log(s) } = {}) {
  const o = parse(argv);
  if (o.help) { out(HELP); return null; }
  const res = findResources(o.resources, env);
  const data = path.resolve(o.data || defaultData(env));
  fs.mkdirSync(data, { recursive: true });
  const { App } = require(path.join(res, 'packages', 'core-runtime', 'main.js'));
  // The workspace for Hands-on mode: the one teknik-core uses (engine.json or TEKNIK_WORKSPACE), else the runtime's.
  let workspace = env.TEKNIK_WORKSPACE;
  if (!workspace) { try { workspace = require('./common').readConfig().workspace; } catch { /* no config */ } }
  const app = new App({ data, resources: res, ...(workspace ? { workspace: path.resolve(String(workspace).replace(/^~(?=$|\/)/, os.homedir())) } : {}) });
  const s = app.settings.get();
  // serve means this computer is the Core ("local" mode of the desktop runtime), whatever the folder held before.
  const was = s.mode;
  app.settings.patch({ mode: 'local', core: { ...s.core, ...(o.port ? { port: o.port } : {}), ...(o.lan !== undefined ? { lan: o.lan } : {}) } });
  let stopped = false;
  const stop = async () => { if (stopped) return; stopped = true; await app.shutdown().catch(() => {}); };
  try {
    await app.init();
    if (o.passwordStdin) {
      const pw = await readLine();
      await app.setPassword(pw);
    }
  } catch (e) { await stop(); throw e; }
  const url = app.coreUrl; const st = app.settings.get();
  const lanIp = Object.values(os.networkInterfaces()).flat().find((i) => i && i.family === 'IPv4' && !i.internal);
  const lanUrl = st.core.lan && lanIp ? `http://${lanIp.address}:${st.core.port}` : null;
  const signIn = await app.openUrl();
  const info = { event: 'ready', url, lanUrl, signIn, data, resources: res, previousMode: was || null, passwordSet: o.passwordStdin };
  if (o.json) out(JSON.stringify(info));
  else {
    out(`Teknik Core is running at ${url}${lanUrl ? ` (and ${lanUrl} on your network)` : ''}`);
    if (was === 'attach') out('This folder was set up to join another Teknik Core; it runs its own Core now.');
    out(`Sign in from this computer (the link works once, for one minute): ${signIn}`);
    if (!o.passwordStdin) out('To sign in from other devices, set an owner password: start it once with --password-stdin and type one (at least 10 characters).');
    out(`Data: ${data}`);
    out('Stop with Ctrl+C.');
  }
  // A model server from `teknik-core` (the systemd service) may be running too; both would load models.
  checkOtherModelServer(out, o.json).catch(() => {});
  return { app, url, signIn, data, stop, newLink: () => app.openUrl() };
}

async function checkOtherModelServer(out, json) {
  let backend = 'http://127.0.0.1:8080';
  try { backend = (require('./common').readConfig().backend || backend).replace(/\/$/, ''); } catch { /* no config */ }
  const r = await fetch(`${backend}/v1/models`, { signal: AbortSignal.timeout(1500) }).catch(() => null);
  if (r && r.ok && !json) out(`Note: the teknik-core model server at ${backend} is running too. Stop it with "teknik-core stop" to free GPU memory.`);
}

async function main(argv) {
  let h;
  try { h = await serve(argv); } catch (e) {
    console.error(`teknik-core serve: ${e.message}`);
    process.exitCode = e.code === 'no_runtime' ? 2 : 1;
    return;
  }
  if (!h) return;
  const quit = async () => { await h.stop(); process.exit(0); };
  process.on('SIGINT', quit); process.on('SIGTERM', quit);
  // Enter prints a new sign-in link (in a terminal).
  if (process.stdin.isTTY) {
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', async () => { try { console.log(`Sign in from this computer: ${await h.newLink()}`); } catch { /* stopping */ } });
    process.stdin.resume();
  }
  await new Promise(() => {}); // runs until a signal
}

module.exports = { main, serve, parse, findResources, defaultData, HELP };
