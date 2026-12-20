'use strict';
// teknik login / logout. Sign-in uses the device link (docs/contracts.md section 25): the Core shows a code, the owner
// approves it in Teknik, and this computer gets an ordinary scoped API key. Nothing here has a default Core.
const os = require('os');
const { Core, CoreError } = require('../core');
const { checkUrl, checkName, PROFILE_NAME } = require('../config');
const { CliError, EXIT, usage } = require('../errors');
const { openUrl } = require('../open');

// Section 17 scope names (core/auth.js SCOPES). The Core checks them too; this only gives a fast, clear error.
const SCOPES = ['chat', 'conversations', 'files', 'tools', 'crew', 'connectors', 'engines', 'computers', 'admin'];

function parseScopes(s) {
  if (s === undefined || s === null || s === '' || s === 'full' || s === 'all') return null;
  const list = [...new Set(String(s).split(/[,\s]+/).filter(Boolean))];
  const bad = list.filter((x) => !SCOPES.includes(x));
  if (bad.length) throw usage(`Unknown scope ${bad.join(', ')}. Scopes: ${SCOPES.join(', ')} (or "full").`);
  return list;
}

// A profile name from a Core address: core.example.net -> core-example-net.
function nameFromUrl(u) {
  let host = 'core';
  try { host = new URL(u).hostname; } catch { /* checked before */ }
  let n = host.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32).replace(/-+$/, '');
  if (!PROFILE_NAME.test(n)) n = 'core';
  return n;
}

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  if (signal && signal.aborted) return reject(new CliError('Stopped.', { type: 'interrupted', exit: EXIT.interrupted }));
  const t = setTimeout(resolve, ms);
  if (signal) signal.addEventListener('abort', () => { clearTimeout(t); reject(new CliError('Stopped.', { type: 'interrupted', exit: EXIT.interrupted })); }, { once: true });
});

// Polls /api/device/token until a key arrives or a final answer (section 25 table).
async function pollToken(core, start, { signal, sleepFn = sleep, now = Date.now, onWait } = {}) {
  let interval = Number.isFinite(Number(start.interval)) ? Number(start.interval) : 5;
  const deadline = now() + (Number(start.expires_in) || 600) * 1000;
  for (;;) {
    await sleepFn(interval * 1000, signal);
    try {
      return await core.post('/api/device/token', { device_code: start.device_code });
    } catch (e) {
      if (!(e instanceof CoreError)) throw e;
      switch (e.type) {
        case 'authorization_pending': if (onWait) onWait(); break;
        case 'slow_down': interval += 5; break;
        case 'access_denied': throw new CliError('The sign-in was denied in Teknik. Nothing was saved.', { type: 'access_denied', exit: EXIT.refused, status: e.status });
        case 'expired_token': throw new CliError('The code expired before it was approved. Run `teknik login` again for a new code.', { type: 'expired_token', exit: EXIT.failed, status: e.status });
        case 'invalid_grant': throw new CliError('The Core no longer knows this sign-in request (already used or unknown). Run `teknik login` again.', { type: 'invalid_grant', exit: EXIT.failed, status: e.status });
        case 'rate_limited': throw new CliError(`The Core is limiting sign-in requests from this address. Try again in ${Math.ceil((e.retryAfter || 900) / 60)} minutes.`, { type: 'rate_limited', exit: EXIT.failed, status: e.status });
        default:
          if (e.type === 'unreachable') { if (onWait) onWait(e); break; } // a network blip: keep polling until expiry
          throw e;
      }
    }
    if (now() > deadline) throw new CliError('The code expired before it was approved. Run `teknik login` again for a new code.', { type: 'expired_token', exit: EXIT.failed });
  }
}

async function readStdin(stream) {
  let s = '';
  for await (const c of stream) s += c;
  return s.trim();
}

const login = {
  name: 'login',
  summary: 'Sign in to a Teknik Core by approving this computer in the app',
  usage: 'teknik login [--core <address>] [--profile <name>] [--scopes <list>] [--open]',
  help: `
Shows a code and an address. Open the address in Teknik (signed in), check the code and approve. This computer then
gets its own API key, saved in ~/.config/teknik/credentials.json (private to you), and the key Teknik Code and
OpenCode read (code.env, code.key) is updated.

Without --core, signs in again to the current profile's Core. --scopes narrows what the key may do
(${SCOPES.join(', ')}); the default asks for full access and you can untick scopes when you approve.
A Core older than the device link: create a key in Settings > API keys and pipe it in with --key-stdin.`,
  flags: {
    core: { type: 'string', value: 'address', desc: 'the Teknik Core to sign in to, for example https://core.example.net' },
    scopes: { type: 'string', value: 'list', desc: 'comma-separated scopes to ask for (default: full access)' },
    open: { type: 'boolean', desc: 'open the approval page in your browser' },
    'key-stdin': { type: 'boolean', desc: 'read an existing tk_ API key from stdin instead of the device link' },
  },
  features: ['account.sign-in', 'cli.key-file'],
  async run(ctx) {
    const { flags, config } = ctx;
    if (ctx.env.TEKNIK_CORE || ctx.env.TEKNIK_API_KEY) throw usage('TEKNIK_CORE / TEKNIK_API_KEY are set, so profiles are not used for this run. Unset them to sign in.');
    config.load();
    const scopes = parseScopes(flags.scopes);
    const existing = flags.profile ? config.cli.profiles[flags.profile] : null;
    let base = flags.core;
    if (!base && existing && existing.kind === 'core') base = existing.core;
    if (!base && !flags.profile) {
      const cur = config.cli.current && config.cli.profiles[config.cli.current];
      if (cur && cur.kind === 'core') base = cur.core;
    }
    if (!base) base = await ctx.prompt.ask('Teknik Core address (for example https://core.example.net):', { required: true, need: '--core <address>' });
    base = checkUrl(base);
    if (existing && existing.kind !== 'core') throw usage(`Profile "${flags.profile}" uses your own AI. Pick another --profile name for a Core.`);

    // Which profile: --profile, else one that already points at this Core, else "default" (first) or a name from the host.
    let name = flags.profile;
    if (!name) {
      const same = Object.entries(config.cli.profiles).find(([, p]) => p.kind === 'core' && p.core === base);
      if (same) name = same[0];
      else if (!Object.keys(config.cli.profiles).length) name = 'default';
      else { name = nameFromUrl(base); let i = 2; while (config.cli.profiles[name]) name = `${nameFromUrl(base).slice(0, 29)}-${i++}`; }
    }
    checkName(name);

    let got;
    if (flags['key-stdin']) {
      const key = await readStdin(ctx.stdin);
      if (!/^tk_\S+$/.test(key)) throw usage('--key-stdin expects a Teknik API key (tk_...) on stdin.');
      const me = await new Core(base, key).get('/api/me');
      got = { api_key: key, key_id: null, scopes: null, user: me.user };
    } else {
      const core = new Core(base);
      const host = os.hostname().slice(0, 120);
      let start;
      try {
        start = await core.post('/api/device/start', { name: `teknik CLI (${host})`.slice(0, 80), client: 'cli', host, scopes });
      } catch (e) {
        if (e instanceof CoreError && e.status === 404) {
          throw new CliError(`${base} does not offer sign-in by approval (it may be an older Teknik Core). Create a key in Settings > API keys there and run: teknik login --core ${base} --key-stdin`, { type: 'device_link_unsupported', exit: EXIT.failed, status: 404 });
        }
        if (e instanceof CoreError && e.type === 'rate_limited') throw new CliError(`Too many sign-in requests to this Core. Try again in ${Math.ceil((e.retryAfter || 900) / 60)} minutes.`, { type: 'rate_limited', status: e.status });
        throw e;
      }
      if (!start || !start.device_code || !start.user_code) throw new CliError(`${base} answered the sign-in request without a code. Is this a Teknik Core address?`, { type: 'bad_response' });
      const link = start.verify_url_complete || start.verify_url;
      ctx.note(`To sign this computer in, open this address in Teknik and approve the code ${ctx.paint.bold(start.user_code)}:`);
      ctx.note(`  ${link}`);
      if (flags.open) { if (!openUrl(link)) ctx.note('Could not open a browser here; open the address yourself.'); }
      ctx.note(`Waiting for approval (the code works for ${Math.round((Number(start.expires_in) || 600) / 60)} minutes, Ctrl+C stops)...`);
      got = await pollToken(core, start, { signal: ctx.signal });
      if (!got || !got.api_key) throw new CliError('The Core approved the sign-in but sent no key. Try `teknik login` again.', { type: 'bad_response' });
    }

    const profile = {
      kind: 'core', core: base, user: (got.user && got.user.name) || null,
      key_id: got.key_id === undefined || got.key_id === null ? null : (/^\d+$/.test(String(got.key_id)) ? Number(got.key_id) : got.key_id),
      scopes: got.scopes === undefined ? null : got.scopes,
    };
    config.setProfile(name, profile, { api_key: got.api_key });
    return { profile: name, core: base, user: profile.user, key_id: profile.key_id, scopes: profile.scopes, current: config.cli.current === name };
  },
  human(r, ctx) {
    const scopes = r.scopes ? r.scopes.join(', ') : 'full access';
    return `${ctx.paint.green('Signed in')} to ${r.core}${r.user ? ` as ${r.user}` : ''} (profile "${r.profile}", ${scopes}).`;
  },
};

const logout = {
  name: 'logout',
  summary: 'Sign this computer out of its Core and revoke its key',
  usage: 'teknik logout [--profile <name>] [--keep-key] [--forget]',
  flags: {
    'keep-key': { type: 'boolean', desc: 'forget the key here but do not revoke it on the Core' },
    forget: { type: 'boolean', desc: 'also remove the profile (its address and settings)' },
  },
  features: [],
  async run(ctx) {
    const { config, flags } = ctx;
    const p = config.active(flags.profile);
    if (!p) throw new CliError('Nothing to sign out of: Teknik is not set up here.', { type: 'not_set_up', exit: EXIT.setup });
    if (p.oneOff) throw usage('TEKNIK_CORE / TEKNIK_API_KEY are set for this run; there is no saved sign-in to remove.');
    let revoked = false; let revokeError = null;
    if (p.kind === 'core' && p.api_key && !flags['keep-key']) {
      if (p.key_id === null || p.key_id === undefined) revokeError = 'this key\'s id is unknown here; revoke it in Settings > API keys';
      else {
        const c = new Core(p.core, p.api_key);
        try { await c.del(`/api/keys/${encodeURIComponent(p.key_id)}`); revoked = true; } catch (e) {
          if (e.status === 401 || e.status === 404) revoked = true; // already revoked or gone
          else if (e.type === 'unreachable') {
            // The Core cuts every open request of a key the moment it is revoked, this one included. Ask again.
            try { await c.get('/api/me'); revokeError = e.message; } catch (e2) { if (e2.status === 401) revoked = true; else revokeError = e.message; }
          } else revokeError = e.status === 403 ? 'this key may not revoke keys; revoke it in Settings > API keys' : e.message;
        }
      }
    }
    if (flags.forget) config.removeProfile(p.name); else config.clearSecret(p.name);
    return { profile: p.name, revoked, revoke_error: revokeError, forgotten: !!flags.forget };
  },
  human(r) {
    const lines = [`Signed out of profile "${r.profile}"${r.forgotten ? ' and removed it' : ''}.`];
    if (r.revoked) lines.push('The key was revoked on the Core.');
    else if (r.revoke_error) lines.push(`The key was not revoked: ${r.revoke_error}.`);
    return lines.join('\n');
  },
};

module.exports = [login, logout];
module.exports.pollToken = pollToken;
module.exports.parseScopes = parseScopes;
module.exports.nameFromUrl = nameFromUrl;
