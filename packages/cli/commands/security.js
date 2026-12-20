'use strict';
// teknik security: Settings > Security (docs/contracts.md section 13): two-step sign-in, recovery codes, passkeys and
// the devices signed in. The Core only lets a password session change these, never an API key, so each command signs
// in with your password (and two-step code when it is on), does the one thing, and signs that session out again.
const A = require('../admin');
const { openUrl } = require('../open');
const { usage } = require('../errors');

const ACTIONS = ['status', 'sessions', '2fa', 'recovery-codes', 'passkeys'];

// A fresh second factor for a change (codes work once, so the one used to sign in cannot be reused).
async function freshFactor(ctx) {
  let v = ctx.flags['confirm-code'];
  if (!v) v = await ctx.prompt.ask('A new code from your authenticator app (or a recovery code):', { required: true, need: '--confirm-code' });
  v = String(v).trim();
  return /^\d{6,8}$/.test(v.replace(/\s/g, '')) ? { code: v.replace(/\s/g, '') } : { recovery_code: v };
}

const security = {
  name: 'security',
  summary: 'Two-step sign-in, recovery codes, passkeys and signed-in devices',
  usage: 'teknik security [status|sessions|2fa|recovery-codes|passkeys] ...',
  help: `
  teknik security                       two-step sign-in, recovery codes left, passkeys and signed-in devices
  teknik security sessions              the browsers and apps signed in with your password
  teknik security sessions revoke <id>  sign one out
  teknik security 2fa on                turn on two-step sign-in with an authenticator app (shows the secret)
  teknik security 2fa off               turn it off (needs a code)
  teknik security recovery-codes        make new recovery codes (the old ones stop working)
  teknik security passkeys              your passkeys; passkeys remove <id>; passkeys add opens Teknik in your browser

Each of these asks for your Teknik password (from a prompt, or stdin with --password-stdin) and the two-step code
when it is on (--code or --recovery-code). The password signs in for this one command only.`,
  flags: {
    ...A.SIGN_IN_FLAGS,
    'confirm-code': { type: 'string', value: 'code', desc: 'the code (or recovery code) a change asks for' },
    open: { type: 'boolean', desc: 'passkeys add: open Teknik in your browser' },
    ...A.YES_FLAG,
  },
  features: ['settings.security'],
  async run(ctx) {
    const { profile } = A.coreFor(ctx, 'Security settings');
    const [act, rest] = A.action(ctx, ACTIONS, 'status');
    if (act === 'passkeys' && rest[0] === 'add') {
      // Passkeys are made by the browser (WebAuthn); the terminal cannot hold one.
      const opened = ctx.flags.open ? openUrl(`${profile.core}/`) : false;
      return { action: 'open_browser', url: `${profile.core}/`, opened, where: 'Settings > Security > Passkeys' };
    }
    return A.withSession(ctx, profile, async (s) => {
      switch (act) {
        case 'status': return s.get('/api/security');
        case 'sessions': {
          if (rest[0] === 'revoke') {
            const id = rest[1];
            if (!id || !/^\d+$/.test(id)) throw usage('Say which session by its id (from `teknik security sessions`).');
            await A.confirm(ctx, `Sign out session ${id}?`);
            return s.del(`/api/security/sessions/${id}`);
          }
          if (rest[0]) throw usage('Use: teknik security sessions [revoke <id>]');
          const st = await s.get('/api/security');
          return { data: st.sessions };
        }
        case '2fa': {
          const what = rest[0];
          if (what === 'on') {
            const st = await s.get('/api/security');
            if (st.totp && st.totp.enabled) return { enabled: true, already: true };
            if (!ctx.prompt.interactive) throw usage('Turning on two-step sign-in needs a terminal: you scan or type the secret, then type a code.');
            const setup = await s.post('/api/security/totp/setup', { password: s.password });
            ctx.note(`Add this to your authenticator app.\n  Secret: ${setup.secret}\n  Or open: ${setup.uri}`);
            const code = (await ctx.prompt.ask('The 6-digit code it shows now:', { required: true })).replace(/\s/g, '');
            return s.post('/api/security/totp/confirm', { code });
          }
          if (what === 'off') {
            await A.confirm(ctx, 'Turn off two-step sign-in?');
            return s.post('/api/security/totp/disable', { password: s.password, ...(await freshFactor(ctx)) });
          }
          throw usage('Use: teknik security 2fa on|off');
        }
        case 'recovery-codes': {
          await A.confirm(ctx, 'Make new recovery codes? The old ones stop working.');
          const st = await s.get('/api/security');
          return s.post('/api/security/recovery-codes', { password: s.password, ...(st.totp && st.totp.enabled ? await freshFactor(ctx) : {}) });
        }
        case 'passkeys': {
          if (rest[0] === 'remove') {
            const id = rest[1];
            if (!id) throw usage('Say which passkey by its id (from `teknik security passkeys`).');
            await A.confirm(ctx, `Remove passkey ${id}?`);
            // The Core asks for the password again in the body of this DELETE.
            return s.request('DELETE', `/api/security/passkeys/${encodeURIComponent(id)}`, { password: s.password });
          }
          if (rest[0]) throw usage('Use: teknik security passkeys [add|remove <id>]');
          const st = await s.get('/api/security');
          return { data: st.passkeys };
        }
        default: throw usage('unknown action');
      }
    }, { why: 'Security settings need your Teknik password' });
  },
  human(r, ctx) {
    const { paint, render } = ctx;
    const [act, sub] = ctx.args;
    if (!act || act === 'status') {
      const lines = [render.kv([['Two-step sign-in', r.two_factor ? paint.green('on') : paint.yellow('off')],
        ['Authenticator app', r.totp && r.totp.enabled ? `on since ${A.fmtDate(r.totp.enabled_at)}` : 'off'],
        ['Recovery codes left', r.two_factor ? r.recovery_codes_left : null],
        ['Passkeys', (r.passkeys || []).length ? r.passkeys.map((p) => p.name || `passkey ${p.id}`).join(', ') : 'none'],
        ['Signed in', `${(r.sessions || []).length} session(s)`]], paint)];
      return lines.join('\n');
    }
    if (act === 'sessions' && sub === 'revoke') return r.current ? 'That was this command\'s own session; it is signed out.' : 'Signed out.';
    if (act === 'sessions') {
      return render.table(r.data.map((x) => [String(x.id), render.short(x.user_agent || '', 50), A.fmtDate(x.created_at), A.fmtDate(x.last_seen_at), x.current ? paint.dim('this command (ends now)') : '']),
        ['id', 'browser or app', 'signed in', 'last seen', ''], paint);
    }
    if (act === '2fa') {
      if (r.already) return 'Two-step sign-in is already on.';
      if (r.disabled) return 'Two-step sign-in is off.';
      return `Two-step sign-in is on.${r.recovery_codes ? `\nRecovery codes (each works once; keep them somewhere safe):\n${r.recovery_codes.map((c) => `  ${c}`).join('\n')}` : ''}`;
    }
    if (act === 'recovery-codes') return `New recovery codes (each works once; the old ones no longer work):\n${r.recovery_codes.map((c) => `  ${c}`).join('\n')}`;
    if (act === 'passkeys' && sub === 'add') return `Passkeys are made in the browser. ${r.opened ? 'Opened' : 'Open'} ${r.url} and go to ${r.where}.`;
    if (act === 'passkeys' && sub === 'remove') return 'Removed.';
    if (act === 'passkeys') return r.data.length ? render.table(r.data.map((p) => [String(p.id), p.name || '', A.fmtDate(p.created_at), A.fmtDate(p.last_used_at)]), ['id', 'name', 'added', 'last used'], paint) : 'No passkeys. `teknik security passkeys add` tells you where to add one.';
    return JSON.stringify(r, null, 2);
  },
};

module.exports = security;
