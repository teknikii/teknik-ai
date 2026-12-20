'use strict';
// What is on the remote, and putting `teknik` there (docs/contracts.md section 32, "Probe" and "Install").
//
// probe():   one ssh run (BatchMode) that prints `teknik remote --version --json` after its sentinel, then the
//            system, the Node version and $HOME after a marker.
// install(): asks first ("Install teknik <version> on <host> ...?"; --yes / --install answer it; no terminal and no
//            flag is exit 2 naming the flag), then sends a ustar of this CLI's own files to the remote's
//            `tar -xf -` and writes ~/.local/bin/teknik and source.json {url:null, from:'ssh'}. Needs Node 20+ on the
//            remote; when it is missing, Node is fetched there from nodejs.org only after a second yes or
//            --node-from-nodejs-org. Nothing is ever fetched from a Teknik server.
const pkg = require('../package.json');
const { CliError, EXIT, usage } = require('../errors');
const ssh = require('./ssh');
const { cliArchive } = require('./tar');

const SYS = '\x1eTEKNIK-SYS\n';
const NODE_MIN = 20;
const HOME_DIR = '${TEKNIK_HOME:-$HOME/.local/share/teknik}';

const PROBE_SCRIPT = [
  `D="${HOME_DIR}"`,
  'T=$(command -v teknik || echo "$HOME/.local/bin/teknik")',
  'if [ -x "$T" ]; then "$T" remote --version --json 2>/dev/null; fi',
  "printf '\\036TEKNIK-SYS\\n'",
  'uname -sm 2>/dev/null || echo unknown',
  'N="$D/node/bin/node"; [ -x "$N" ] || N=$(command -v node 2>/dev/null || true)',
  'if [ -n "$N" ]; then "$N" -v 2>/dev/null || echo none; else echo none; fi',
  'echo "$HOME"',
].join('\n');

// Parses the probe's stdout: {teknik: version JSON | null, system, node, home}.
function parseProbe(stdout) {
  const text = String(stdout || '');
  const i = text.lastIndexOf(SYS);
  const before = i < 0 ? text : text.slice(0, i);
  const sys = i < 0 ? [] : text.slice(i + SYS.length).split(/\r?\n/);
  let teknik = null;
  const after = ssh.afterSentinel(before, 'VERSION');
  if (after !== null) {
    const line = after.split(/\r?\n/).find((l) => l.trim());
    try { const v = JSON.parse(line); if (v && typeof v === 'object') teknik = v; } catch { /* an old or broken teknik */ }
  }
  const node = /^v\d+/.test(String(sys[1] || '').trim()) ? sys[1].trim() : null;
  return { teknik, system: (sys[0] || '').trim() || null, node, home: (sys[2] || '').trim() || null, ok: i >= 0 };
}

const nodeMajor = (v) => { const m = String(v || '').match(/^v(\d+)/); return m ? Number(m[1]) : 0; };
const tunnelReady = (p) => !!(p && p.teknik && p.teknik.protocol && Number(p.teknik.protocol.tunnel) >= 1);

// One probe. BatchMode first (no prompt); on a terminal, a refused login is tried once more with ssh's own prompts
// (password, host key), which the ControlMaster connection then keeps for the next steps.
async function probe(ctx, target) {
  const env = ctx.env;
  const command = ssh.shCommand(PROBE_SCRIPT, { login: true });
  let r = await ssh.capture(target, { command, batch: true, env, timeoutMs: 60000 });
  if (r.code === 255 && ctx.prompt && ctx.prompt.interactive) {
    r = await ssh.capture(target, { command, batch: false, env, timeoutMs: 300000, stderrTo: ctx.stderr });
  }
  const parsed = parseProbe(r.stdout);
  if (!parsed.ok) throw ssh.sshFailed(target, r, 'Connecting');
  return parsed;
}

const NODE_SCRIPT = [
  'set -e',
  `D="${HOME_DIR}"`,
  'case "$(uname -s)" in Linux) os=linux;; Darwin) os=darwin;; *) echo "teknik needs Linux or macOS here, not $(uname -s)" >&2; exit 3;; esac',
  'case "$(uname -m)" in x86_64|amd64) arch=x64;; aarch64|arm64) arch=arm64;; *) echo "no Node.js build for $(uname -m)" >&2; exit 3;; esac',
  'if command -v curl >/dev/null 2>&1; then get() { curl -fsSL "$1"; }; elif command -v wget >/dev/null 2>&1; then get() { wget -qO- "$1"; }; else echo "neither curl nor wget is installed" >&2; exit 3; fi',
  'nv=$(get https://nodejs.org/dist/index.json | grep -o \'"version":"v22[^"]*"\' | head -1 | cut -d\'"\' -f4)',
  '[ -n "$nv" ] || { echo "could not reach nodejs.org" >&2; exit 3; }',
  'mkdir -p "$D"',
  'get "https://nodejs.org/dist/$nv/node-$nv-$os-$arch.tar.gz" | tar -xz -C "$D"',
  'rm -rf "$D/node"; mv "$D/node-$nv-$os-$arch" "$D/node"',
  '"$D/node/bin/node" -v',
].join('\n');

function installScript(sourceJson) {
  return [
    'set -e',
    'umask 022',
    `D="${HOME_DIR}"`,
    'B="$HOME/.local/bin"',
    'mkdir -p "$D" "$B"',
    'rm -rf "$D/cli.partial"; mkdir -p "$D/cli.partial"',
    'tar -xf - -C "$D/cli.partial"',
    '[ -f "$D/cli.partial/bin/teknik.js" ] || { echo "the files arrived incomplete (no bin/teknik.js)" >&2; exit 3; }',
    `printf '%s\\n' ${ssh.shq(sourceJson)} > "$D/cli.partial/source.json"`,
    'chmod 755 "$D/cli.partial/bin/teknik.js"',
    'rm -rf "$D/cli.old"; if [ -d "$D/cli" ]; then mv "$D/cli" "$D/cli.old"; fi',
    'mv "$D/cli.partial" "$D/cli"; rm -rf "$D/cli.old"',
    'cat > "$B/teknik.partial" <<WRAP',
    '#!/bin/sh',
    '# teknik: Teknik in the terminal. Installed over ssh by `teknik remote install`; files in $D/cli.',
    'export TEKNIK_HOME="\\${TEKNIK_HOME:-$D}"',
    'N="$D/node/bin/node"; [ -x "\\$N" ] || N="\\$(command -v node)"',
    'exec "\\$N" "$D/cli/bin/teknik.js" "\\$@"',
    'WRAP',
    'chmod 755 "$B/teknik.partial"; mv "$B/teknik.partial" "$B/teknik"',
    '"$B/teknik" remote --version --json',
  ].join('\n');
}

// Asks (or reads the flag). flag: the option that answers yes without a terminal.
async function ask(ctx, question, { yes, flag }) {
  if (yes) return true;
  if (!ctx.prompt.interactive) throw usage(`${question} There is no terminal to ask in: pass ${flag} to say yes.`);
  return ctx.prompt.confirm(question, { def: false });
}

// opts: {yes, nodeFromNodejs, flag ('--install' or '--yes'), probe (an earlier probe result)}.
// Resolves {installed, version, host, path, node, probe}.
async function install(ctx, target, opts = {}) {
  const flag = opts.flag || '--yes';
  let p = opts.probe || await probe(ctx, target);
  const ok = await ask(ctx, `Install teknik ${pkg.version} on ${target.display} into ~/.local/share/teknik/cli and ~/.local/bin/teknik?`, { yes: opts.yes, flag });
  if (!ok) throw new CliError(`Nothing was installed on ${target.display}.`, { type: 'declined', exit: EXIT.failed });
  if (p.system && !/^(Linux|Darwin)\b/.test(p.system)) throw new CliError(`${target.display} runs ${p.system}; teknik over ssh needs Linux or macOS there.`, { type: 'unsupported_remote' });
  let nodeFetched = false;
  if (nodeMajor(p.node) < NODE_MIN) {
    ctx.note(`${target.display} has ${p.node ? `Node ${p.node}` : 'no Node.js'}; teknik needs Node ${NODE_MIN} or newer there.`);
    const fetchIt = opts.nodeFromNodejs || await ask(ctx, `Download Node.js 22 from nodejs.org on ${target.display} into ~/.local/share/teknik/node?`, { yes: false, flag: '--node-from-nodejs-org' });
    if (!fetchIt) throw new CliError(`teknik needs Node ${NODE_MIN} or newer on ${target.display}. Install it there, or run again with --node-from-nodejs-org.`, { type: 'node_missing' });
    ctx.note(`Downloading Node.js on ${target.display} from nodejs.org`);
    const r = await ssh.capture(target, { command: ssh.shCommand(NODE_SCRIPT), batch: true, env: ctx.env, timeoutMs: 600000, stderrTo: ctx.stderr });
    if (r.code !== 0) throw ssh.sshFailed(target, r, 'Downloading Node.js');
    nodeFetched = true;
  }
  const { buffer, count } = cliArchive(opts.root);
  ctx.note(`Copying teknik ${pkg.version} (${count} files) to ${target.display}`);
  const source = JSON.stringify({ url: null, from: 'ssh', installed_at: new Date().toISOString() });
  const r = await ssh.capture(target, { command: ssh.shCommand(installScript(source)), batch: true, input: buffer, env: ctx.env, timeoutMs: 600000 });
  if (r.code !== 0 || ssh.afterSentinel(r.stdout, 'VERSION') === null) throw ssh.sshFailed(target, r, 'Installing teknik');
  p = await probe(ctx, target);
  if (!tunnelReady(p)) throw new CliError(`teknik was copied to ${target.display}, but it does not start there. Run \`ssh ${target.display} ~/.local/bin/teknik --version\` to see why.`, { type: 'install_failed' });
  return { installed: true, version: p.teknik.version, host: target.display, path: '~/.local/bin/teknik', node: nodeFetched ? 'nodejs.org' : 'system', probe: p };
}

module.exports = { probe, parseProbe, install, installScript, tunnelReady, nodeMajor, PROBE_SCRIPT, NODE_SCRIPT, NODE_MIN };
