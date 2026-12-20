'use strict';
// teknik keys: Settings > API keys (docs/contracts.md section 17) and the Link a device list (section 25).
// Keys: list, make one (shown once), revoke, the scopes. Device links: see who is asking to sign in and approve or
// deny them from the terminal; that needs your password, because a key can never approve another key.
const A = require('../admin');
const { usage, CliError } = require('../errors');

const ACTIONS = ['list', 'create', 'revoke', 'scopes', 'links', 'approve', 'deny'];

function parseScopes(s) {
  if (s === undefined || s === 'full') return null;
  const list = String(s).split(',').map((x) => x.trim()).filter(Boolean);
  if (!list.length) throw usage('--scopes is a comma-separated list, or full');
  return list;
}

// A pending link by id or by the code the other program shows (ABCD-EFGH).
async function findLink(s, ref) {
  if (!ref) throw usage('Say which request: the code the other program shows, or its id from `teknik keys links`.');
  const code = /^[A-Za-z0-9]{4}-?[A-Za-z0-9]{4}$/.test(ref) ? ref.toUpperCase() : null;
  const { data } = await s.get(`/api/device/pending${code ? `?user_code=${encodeURIComponent(code)}` : ''}`);
  const l = data.find((x) => x.id === ref) || (code ? data[0] : null);
  if (!l) throw new CliError(`No sign-in request is waiting under "${ref}". Requests last 10 minutes.`, { type: 'not_found' });
  return l;
}

const keys = {
  name: 'keys',
  summary: 'API keys and requests to link a device',
  usage: 'teknik keys [list|create|revoke|scopes|links|approve|deny] ...',
  help: `
  teknik keys                           your API keys
  teknik keys create <name> [--scopes chat,files]   make a key (shown once; full access without --scopes)
  teknik keys revoke <id>               revoke it now; programs using it stop at once (asks, or --yes)
  teknik keys scopes                    what each scope allows
  teknik keys links                     programs waiting for you to approve their sign-in
  teknik keys approve <code|id> [--scopes ...] [--name ...]   let it in (with the scopes it asked for, or fewer)
  teknik keys deny <code|id>

Approving and listing sign-in requests needs your Teknik password (and two-step code if on): an API key can never
approve another key. The password signs in for this one command and is signed out after.`,
  flags: {
    scopes: { type: 'string', value: 'list', desc: 'comma-separated scopes, or full' },
    name: { type: 'string', value: 'text', desc: 'approve: a name for the device' },
    ...A.SIGN_IN_FLAGS,
    ...A.YES_FLAG,
  },
  features: ['settings.keys'],
  async run(ctx) {
    const { core, profile } = A.coreFor(ctx, 'API keys');
    const [act, rest] = A.action(ctx, ACTIONS, 'list');
    switch (act) {
      case 'list': { const r = await core.get('/api/keys'); return { data: r.data, current_key_id: profile.key_id === undefined ? null : profile.key_id }; }
      case 'scopes': { const r = await core.get('/api/keys'); return { data: Object.entries(r.available_scopes).map(([scope, description]) => ({ scope, description })) }; }
      case 'create': {
        const name = rest.join(' ').trim();
        if (!name) throw usage('Give the key a name, for example: teknik keys create "backup script" --scopes conversations');
        return core.post('/api/keys', { name, scopes: parseScopes(ctx.flags.scopes) });
      }
      case 'revoke': {
        const id = rest[0];
        if (!id || !/^\d+$/.test(id)) throw usage('Say which key by its id (from `teknik keys`).');
        const own = profile.key_id !== undefined && String(profile.key_id) === id;
        await A.confirm(ctx, own ? `Key ${id} is the one this terminal uses. Revoke it and sign this terminal out?` : `Revoke key ${id}?`);
        let r;
        try { r = await core.del(`/api/keys/${id}`); } catch (e) {
          // Revoking the key this request uses: the Core cuts that key's connections at once, so the answer can be
          // lost. A 401 on the next request shows the key is gone.
          if (!own || e.type !== 'unreachable') throw e;
          const gone = await core.get('/api/me').then(() => false, (e2) => e2.status === 401);
          if (!gone) throw e;
          r = { revoked: true };
        }
        if (own && profile.name) { ctx.config.clearSecret(profile.name); r.signed_out = true; }
        return r;
      }
      case 'links': return A.withSession(ctx, profile, (s) => s.get('/api/device/pending'), { why: 'Sign-in requests need your Teknik password' });
      case 'approve': case 'deny':
        return A.withSession(ctx, profile, async (s) => {
          const l = await findLink(s, rest[0]);
          if (act === 'deny') return s.post(`/api/device/${l.id}/deny`, {});
          const body = {};
          if (ctx.flags.scopes !== undefined) body.scopes = parseScopes(ctx.flags.scopes);
          if (ctx.flags.name) body.name = ctx.flags.name;
          ctx.note(`${l.name || 'A program'}${l.host ? ` on ${l.host}` : ''} asks for ${l.scopes ? l.scopes.join(', ') : 'full access'}.`);
          await A.confirm(ctx, `Approve ${l.name || l.id}?`);
          return s.post(`/api/device/${l.id}/approve`, body);
        }, { why: 'Approving a sign-in needs your Teknik password' });
      default: throw usage('unknown action');
    }
  },
  human(r, ctx) {
    const { paint, render } = ctx;
    const act = ctx.args[0] || 'list';
    if (act === 'list') {
      if (!r.data.length) return 'No API keys.';
      return render.table(r.data.map((k) => [String(k.id), `${k.name}${String(k.id) === String(r.current_key_id) ? paint.dim(' (this terminal)') : ''}`, `${k.prefix}...`, k.scopes ? k.scopes.join(',') : 'full', A.fmtDate(k.created_at), A.fmtDate(k.last_used_at)]),
        ['id', 'name', 'starts', 'scopes', 'made', 'last used'], paint);
    }
    if (act === 'scopes') return render.table(r.data.map((s) => [s.scope, s.description]), null, paint);
    if (act === 'create') return `${paint.bold(r.key)}\n${paint.dim(`Key ${r.id} "${r.name}" (${r.scopes ? r.scopes.join(', ') : 'full access'}). It is shown only now: keep it somewhere safe.`)}`;
    if (act === 'revoke') return r.signed_out ? 'Revoked. This terminal is signed out; run `teknik login` to sign in again.' : 'Revoked.';
    if (act === 'links') {
      if (!r.data.length) return 'No program is waiting to sign in.';
      return render.table(r.data.map((l) => [l.user_code || '', l.name || '', l.client || '', l.host || '', l.scopes ? l.scopes.join(',') : 'full', l.id]), ['code', 'name', 'kind', 'computer', 'asks for', 'id'], paint);
    }
    if (act === 'approve') return `Approved ${r.name} (${r.scopes ? r.scopes.join(', ') : 'full access'}). It finishes signing in by itself.`;
    if (act === 'deny') return 'Denied.';
    return JSON.stringify(r, null, 2);
  },
};

module.exports = keys;
