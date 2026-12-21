'use strict';
// teknik remote: the parts of `teknik` that work with another computer over ssh (docs/contracts.md sections 32, 33).
//
//   teknik remote install <target> [--yes] [--node-from-nodejs-org]   put teknik on another computer (asks first)
//   teknik remote key-setup <target> [--yes]   sign in there with an SSH key: make one with ssh-keygen if there is
//                                          none, show the public key, add it to authorized_keys there (asks first)
//   teknik remote --version [--json]      what this teknik can do over ssh; run by the probe of `teknik code --ssh`
//                                          and the Code view (prints the VERSION sentinel first)
//   teknik remote --stdio                  the helper behind remote folders in the Code view (WP-R3a,
//                                          packages/cli/remote/stdio.js)
const fs = require('fs');
const path = require('path');
const { CliError, usage } = require('../errors');
const pkg = require('../package.json');

// rpc: 1 once packages/cli/remote/stdio.js is in this install (WP-R3a).
const hasStdio = () => fs.existsSync(path.join(__dirname, '..', 'remote', 'stdio.js'));

function versionInfo(env = process.env) {
  let opencode = null;
  try {
    const code = require('./code');
    const found = code.findOpencode(env);
    if (found) opencode = code.opencodeVersion(found.file, env);
  } catch { /* none */ }
  return {
    version: pkg.version,
    protocol: { tunnel: 1, rpc: hasStdio() ? 1 : 0 },
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    home: require('os').homedir(),
    opencode,
  };
}

module.exports = {
  name: 'remote',
  summary: 'Work with another computer over ssh: install teknik there, sign in with a key',
  usage: 'teknik remote install <target> [--yes] [--node-from-nodejs-org] | teknik remote key-setup <target> [--yes] | teknik remote --version',
  help: `
install <target> copies this teknik to another computer over your own ssh (user@host, an ssh config alias or
ssh://user@host:port) into ~/.local/share/teknik/cli and ~/.local/bin/teknik. It asks first; --yes answers for you.
That computer needs Node.js 20 or newer; when it has none, --node-from-nodejs-org (or a second yes) fetches it there
from nodejs.org. Nothing comes from a Teknik server, and no AI key is copied: \`teknik code --ssh\` keeps the key here.

key-setup <target> lets you sign in there with an SSH key instead of a password. With no key in ~/.ssh it offers to
make one with ssh-keygen (ed25519, ~/.ssh/id_ed25519; ssh-keygen asks for an optional passphrase). It shows the
public key, then offers to add it to ~/.ssh/authorized_keys on the target (ssh-copy-id when you have it), where ssh
asks for your password once. Private keys and passwords never pass through Teknik. --yes answers both questions.`,
  flags: {
    yes: { type: 'boolean', short: 'y', desc: 'with install or key-setup: say yes without asking' },
    'node-from-nodejs-org': { type: 'boolean', desc: 'with install: allow fetching Node.js from nodejs.org there' },
    version: { type: 'boolean', desc: 'what this teknik offers over ssh (prints a marker line first)' },
    stdio: { type: 'boolean', desc: 'the helper behind remote folders in the Code view' },
  },
  features: ['cli.remote-install', 'cli.remote-helper'],
  complete(ctx, words) { return words.length ? [] : ['install', 'key-setup', '--version']; },
  async run(ctx) {
    if (ctx.flags.stdio) return void (await require('../remote/stdio').runStdio(ctx)); // WP-R3a
    if (ctx.flags.version) {
      // The sentinel comes before anything else, so a login banner on stdout cannot be mistaken for the answer.
      ctx.stdout.write(require('../ssh/ssh').SENTINEL('VERSION'));
      const v = versionInfo(ctx.env);
      if (!ctx.json) { ctx.say(`teknik ${v.version} (ssh tunnel ${v.protocol.tunnel}, remote folders ${v.protocol.rpc || 'not yet'}), Node ${v.node}${v.opencode ? `, OpenCode ${v.opencode}` : ''}`); return undefined; }
      return v;
    }
    const [action, target, ...extra] = ctx.args;
    if (action !== 'install' && action !== 'key-setup') throw usage(action ? `teknik remote has no "${action}". Use: teknik remote install <target> or teknik remote key-setup <target>` : 'Use: teknik remote install <target> or teknik remote key-setup <target>');
    if (!target) throw usage(`teknik remote ${action} needs a target: user@host, an ssh config alias or ssh://user@host:port`);
    if (extra.length) throw usage(`Unexpected words after the target: ${extra.join(' ')}`);
    const t = require('../ssh/target').parseTarget(target);
    if (action === 'key-setup') {
      if (t.path) throw usage('teknik remote key-setup takes a computer, not a folder (leave out the :/path part)');
      const r = await require('../ssh/keys').keySetup(ctx, t, { yes: !!ctx.flags.yes });
      return { key_setup: true, ...r };
    }
    const r = await require('../ssh/install').install(ctx, t, { yes: !!ctx.flags.yes, nodeFromNodejs: !!ctx.flags['node-from-nodejs-org'], flag: '--yes' });
    return { installed: true, version: r.version, host: r.host, path: r.path };
  },
  human(r) {
    if (r && r.key_setup) {
      if (!r.method) return `Nothing was added on ${r.host}. Your public key is in ${r.key}.`;
      return r.already ? `${r.host} already accepts ${r.key}. Try: ssh ${r.host}` : `Added ${r.key} on ${r.host}. ssh signs in with this key from now on. Try: ssh ${r.host}`;
    }
    return `Installed teknik ${r.version} on ${r.host} (${r.path}). Start coding there with: teknik code --ssh ${r.host}`; },
  versionInfo,
};
