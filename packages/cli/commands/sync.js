'use strict';
// teknik sync: own-AI sync and backup (the app's Settings > Sync and backup), and pushing own-AI history into a
// Teknik Core later. Nothing is preselected; every address is the user's. See local/sync.js.
const { CliError, EXIT, usage } = require('../errors');
const { checkUrl } = require('../config');
const { openLocal } = require('../local');
const S = require('../local/sync');

const WORDS = ['status', 'now', 'link', 'unlink', 'core', 'backups', 'restore'];

async function secret(ctx, envName, question, need) {
  if (ctx.env[envName]) return ctx.env[envName];
  return ctx.prompt.secret(question, { need: `${need} (or set ${envName})` });
}

// The store opens with whatever profile is active; own-AI chats live in one store on this computer.
async function localOf(ctx) {
  const profile = ctx.config.active(ctx.flags.profile);
  return openLocal({ config: ctx.config, profile, env: ctx.env, anyProfile: true });
}

function coreTarget(ctx) {
  const { config, flags } = ctx;
  const c = config.load().cli;
  const cores = Object.entries(c.profiles).filter(([, p]) => p.kind === 'core').map(([n]) => n);
  let name = flags.to;
  if (!name) {
    const cur = config.active(flags.profile);
    if (cur && cur.kind === 'core') return cur;
    if (cores.length === 1) name = cores[0];
    else if (!cores.length) throw new CliError('There is no Teknik Core profile to push to. Sign in to one with `teknik login --core <address> --profile <name>` first.', { type: 'not_set_up', exit: EXIT.setup });
    else throw usage(`Which Core? Pass --to <profile>: ${cores.join(', ')}.`);
  }
  const p = config.active(name);
  if (!p || p.kind !== 'core') throw usage(`Profile "${name}" is not a Teknik Core profile.`);
  if (!p.api_key) throw new CliError(`Profile "${name}" is not signed in. Run \`teknik login --profile ${name}\`.`, { type: 'not_set_up', exit: EXIT.setup });
  return p;
}

module.exports = {
  name: 'sync',
  summary: 'Sync and back up your own-AI chats (Teknik Cloud, WebDAV), or push them into a Teknik Core',
  usage: 'teknik sync [status | now | link (--cloud <address> | --webdav <address>) | unlink [cloud | webdav] | core [--to <profile>] | backups | restore <id>]',
  help: `
Without a word, \`teknik sync\` syncs with the linked Teknik Cloud server and backs up to the linked WebDAV folder,
or shows how to link one. Everything is encrypted on this computer with your sync passphrase before it leaves.

  link --cloud <address> --username <name> [--create]   sign in to (or create an account on) a Teknik Cloud server
  link --webdav <address> [--username <name>]           encrypted backups in a WebDAV folder (Nextcloud, a NAS, ...)
  unlink [cloud | webdav]                               forget the server or folder (both without a word)
  now                                                   sync and back up now
  core [--to <profile>] [--all]                         push your own-AI chats, memories and instructions into a
                                                        Teknik Core profile (pushing again only sends changes)
  backups                                               list the backups in the WebDAV folder
  restore <id>                                          restore one of them here (adds to what is here)
  status                                                what is linked and when it last ran

Passwords and passphrases are asked for in the terminal. Without one, set TEKNIK_CLOUD_PASSWORD (the server or
folder password) and TEKNIK_SYNC_PASSPHRASE.`,
  flags: {
    cloud: { type: 'string', value: 'address', desc: 'link: a Teknik Cloud server address' },
    webdav: { type: 'string', value: 'address', desc: 'link: a WebDAV folder address' },
    username: { type: 'string', value: 'name', desc: 'link: account or folder username' },
    create: { type: 'boolean', desc: 'link --cloud: create the account' },
    to: { type: 'string', value: 'profile', desc: 'core: the Core profile to push to' },
    all: { type: 'boolean', desc: 'core: send every conversation again' },
  },
  features: ['settings.sync'],
  async run(ctx) {
    const { args, flags, config } = ctx;
    const word = args[0] || '';
    if (word && !WORDS.includes(word)) throw usage(`teknik sync ${word}? Use one of: ${WORDS.join(', ')}.`);
    if (!['restore', 'unlink'].includes(word) && args.length > 1) throw usage(`teknik sync ${word} takes no more words.`);
    if (args.length > 2) throw usage('Too many words. Run `teknik sync --help`.');

    if (word === 'link') {
      if (!!flags.cloud === !!flags.webdav) throw usage('Link one place: --cloud <address> or --webdav <address>.');
      if (flags.cloud) {
        const url = checkUrl(flags.cloud, 'Teknik Cloud address');
        const username = flags.username || await ctx.prompt.ask('Username:', { required: true, need: '--username <name>' });
        const password = await secret(ctx, 'TEKNIK_CLOUD_PASSWORD', 'Password:', 'a password');
        const passphrase = await secret(ctx, 'TEKNIK_SYNC_PASSPHRASE', 'Sync passphrase (encrypts everything before it leaves):', 'a sync passphrase');
        if (flags.create) ctx.note('Creating the account (a short proof of work first)...');
        const r = await S.linkCloud({ config, url, username, password, passphrase, create: !!flags.create });
        return { linked: 'cloud', ...r };
      }
      const url = checkUrl(flags.webdav, 'WebDAV address');
      const username = flags.username || '';
      const password = ctx.env.TEKNIK_CLOUD_PASSWORD || (username ? await ctx.prompt.secret('Folder password:', { need: 'a password (or set TEKNIK_CLOUD_PASSWORD)' }) : '');
      const passphrase = await secret(ctx, 'TEKNIK_SYNC_PASSPHRASE', 'Backup passphrase (8 or more characters):', 'a backup passphrase');
      const r = await S.linkWebDav({ config, url, username, password, passphrase });
      return { linked: 'webdav', ...r };
    }

    const local = await localOf(ctx);
    if (word === 'unlink') {
      const which = args[1] || '';
      if (which && !['cloud', 'webdav'].includes(which)) throw usage('teknik sync unlink [cloud | webdav]');
      const out = {};
      if (!which || which === 'cloud') out.cloud = (await S.unlinkCloud({ config, store: local.store })).unlinked;
      if (!which || which === 'webdav') out.webdav = S.unlinkWebDav({ config }).unlinked;
      return { unlinked: out };
    }
    if (word === 'status') return S.status({ config, store: local.store });
    if (word === 'core') {
      const target = coreTarget(ctx);
      const core = require('../core').forProfile(target);
      const r = await S.pushToCore({ local, core, all: !!flags.all });
      return { pushed: true, core: target.core, profile: target.name, ...r };
    }
    if (word === 'backups') return S.webdavList({ config });
    if (word === 'restore') {
      if (!args[1]) throw usage('Name the backup: teknik sync restore <id> (see teknik sync backups).');
      const r = await S.webdavRestore({ config, local, id: args[1] });
      return { restored: args[1], ...r };
    }
    // now, or no word
    const st = S.status({ config, store: local.store });
    if (!st.cloud && !st.webdav) {
      if (word === 'now') throw new CliError('Nothing is linked. Run `teknik sync link --cloud <address>` or `teknik sync link --webdav <address>`.', { type: 'not_linked', exit: EXIT.setup });
      return { ...st, hint: 'link' };
    }
    const out = { ran: true };
    if (st.cloud) out.cloud = await S.syncCloud({ config, local });
    if (st.webdav) { const r = await S.webdavBackup({ config, local }); out.webdav = { name: r && (r.name || r.id) }; }
    return out;
  },
  human(r, ctx) {
    const { paint } = ctx;
    if (r.linked === 'cloud') return `${paint.green('Linked')}: Teknik Cloud at ${r.url} as ${r.username}. Run \`teknik sync\` to sync.`;
    if (r.linked === 'webdav') return `${paint.green('Linked')}: WebDAV folder ${r.url}. Run \`teknik sync\` to back up.`;
    if (r.unlinked) return `Forgot: ${Object.entries(r.unlinked).filter(([, v]) => v).map(([k]) => (k === 'cloud' ? 'Teknik Cloud' : 'WebDAV folder')).join(' and ') || 'nothing (nothing was linked)'}.`;
    if (r.pushed) return `${paint.green('Pushed')} to ${r.core}: ${r.conversations} conversation(s), ${r.messages} message(s), ${r.memories} new memory(ies)${r.skipped ? `; ${r.skipped} unchanged` : ''}${r.instructions ? '; instructions copied' : ''}.`;
    if (r.restored) return `${paint.green('Restored')} ${r.restored}: ${r.conversations} conversation(s), ${r.memories} new memory(ies).`;
    if (r.ran) {
      const lines = [];
      if (r.cloud) lines.push(`Teknik Cloud: ${r.cloud.pulled} in, ${r.cloud.pushed} out, ${r.cloud.deleted_here + r.cloud.deleted_there} deleted, ${r.cloud.conflicts} conflict(s).`);
      if (r.webdav) lines.push(`WebDAV: backed up${r.webdav.name ? ` (${r.webdav.name})` : ''}.`);
      return lines.join('\n');
    }
    if (Array.isArray(r.data)) {
      if (!r.data.length) return 'No backups in the WebDAV folder yet.';
      return ctx.render.table(r.data.map((b) => [b.id, b.created_at || '', String(b.size || '')]), ['Backup', 'Made', 'Bytes'], paint);
    }
    const lines = [];
    lines.push(`Teknik Cloud: ${r.cloud ? `${r.cloud.url} as ${r.cloud.username}${r.cloud.last_sync_at ? `, last sync ${r.cloud.last_sync_at}` : ''}${r.cloud.last_error ? ` (${paint.red(r.cloud.last_error)})` : ''}` : 'not linked'}`);
    lines.push(`WebDAV folder: ${r.webdav ? `${r.webdav.url}${r.webdav.last_backup_at ? `, last backup ${r.webdav.last_backup_at}` : ''}${r.webdav.last_error ? ` (${paint.red(r.webdav.last_error)})` : ''}` : 'not linked'}`);
    for (const c of r.core || []) lines.push(`Pushed to ${c.url}: ${c.conversations} conversation(s)`);
    lines.push(`Own-AI chats on this computer: ${r.store}`);
    if (r.hint) lines.push('', 'Link a place with `teknik sync link --cloud <address>` or `teknik sync link --webdav <address>`.');
    return lines.join('\n');
  },
  complete() { return WORDS; },
};
