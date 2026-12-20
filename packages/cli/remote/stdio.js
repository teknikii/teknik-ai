'use strict';
// `teknik remote --stdio`: the helper a desktop Code window talks to over ssh (docs/contracts.md section 33).
// It writes the sentinel, then serves NDJSON JSON-RPC 2.0 on stdin/stdout: files, search, git and language
// servers, with the same results and error strings as the desktop's own Rust commands. stderr is the log.
// No AI, no keys and no prompts ever pass through here. stdin closing stops the language servers and ends with 0.
const os = require('os');
const { serve, checkParams } = require('./rpc');
const rfs = require('./fs');
const { search } = require('./search');
const { gitRun } = require('./git');
const { Lsps } = require('./lsp');

const SENTINEL = '\x1eTEKNIK RPC 1\n';
const PROTOCOL = 1;

function methodTable({ version, env, lsps, finish }) {
  return {
    hello: async (params) => {
      checkParams(params, { client: '?string', version: '?any', protocol: '?any' });
      return {
        protocol: PROTOCOL, version, platform: process.platform, hostname: os.hostname(), home: os.homedir(),
        features: { fs: true, search: true, git: true, lsp: true, pty: false },
      };
    },
    'fs.listDir': async (p) => rfs.listDir(checkParams(p, { dir: 'string' }).dir),
    'fs.readFile': async (p) => rfs.readFile(checkParams(p, { path: 'string' }).path),
    'fs.writeFile': async (p) => { checkParams(p, { path: 'string', text: 'string' }); return rfs.writeFile(p.path, p.text); },
    'fs.createFile': async (p) => { checkParams(p, { dir: 'string', name: 'string' }); return rfs.createFile(p.dir, p.name); },
    'fs.createDir': async (p) => { checkParams(p, { dir: 'string', name: 'string' }); return rfs.createDir(p.dir, p.name); },
    'fs.rename': async (p) => { checkParams(p, { path: 'string', newName: 'string' }); return rfs.rename(p.path, p.newName); },
    'fs.remove': async (p) => rfs.remove(checkParams(p, { path: 'string' }).path),
    search: async (p, req) => {
      checkParams(p, { root: 'string', query: 'string', caseSensitive: 'boolean', max: 'uint' });
      return search(p.root, p.query, p.caseSensitive, p.max, { cancelled: req.cancelled, env });
    },
    'git.run': async (p) => { checkParams(p, { cwd: 'string', args: 'string[]' }); return gitRun(p.cwd, p.args, { env }); },
    'lsp.start': async (p) => {
      checkParams(p, { command: 'string', args: 'string[]', cwd: '?string' });
      return lsps.start(p.command, p.args, p.cwd);
    },
    'lsp.send': async (p) => { checkParams(p, { id: 'u32', message: 'string' }); return lsps.send(p.id, p.message); },
    'lsp.stop': async (p) => lsps.stop(checkParams(p, { id: 'u32' }).id),
    shutdown: async () => { setImmediate(() => finish('shutdown')); return null; },
  };
}

// Runs the helper on ctx.stdin / ctx.stdout (the router's ctx, or {stdin, stdout, stderr, env, version}).
// Resolves with the exit code once the connection ends (stdin EOF or `shutdown`: 0; a protocol error: 1).
async function runStdio(ctx = {}) {
  const input = ctx.stdin || process.stdin;
  const output = ctx.stdout || process.stdout;
  const errOut = ctx.stderr || process.stderr;
  const env = ctx.env || process.env;
  const version = ctx.version || require('../package.json').version;
  const log = (s) => { try { errOut.write(`teknik remote: ${s}\n`); } catch { /* log is best effort */ } };

  output.write(SENTINEL);
  let server = null;
  const lsps = new Lsps((method, params) => server && server.notify(method, params), { log });
  const methods = methodTable({ version, env, lsps, finish: (reason) => server.close(reason) });
  server = serve({ input, output, methods, log });
  const { reason } = await server.done;
  // Stop the language servers first, so nothing keeps the process alive; then let running requests answer.
  await lsps.stopAll();
  await Promise.race([Promise.allSettled([...server.pending]), new Promise((r) => setTimeout(r, 2000).unref())]);
  if (input !== process.stdin && typeof input.destroy === 'function' && reason !== 'eof') input.destroy();
  if (input === process.stdin) { try { process.stdin.pause(); process.stdin.unref && process.stdin.unref(); } catch { /* ignore */ } }
  const code = reason === 'protocol' ? 1 : 0;
  if (ctx && typeof ctx === 'object' && 'exitCode' in ctx) ctx.exitCode = code;
  return code;
}

module.exports = { runStdio, SENTINEL, PROTOCOL };
