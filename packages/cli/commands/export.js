'use strict';
// teknik export / teknik import: a portable file of everything (the app's Settings > Your data, and Core's backup
// file). With an own-AI profile the file is the app's export (format teknik-local-export: conversations, memories,
// projects, instructions), so it opens in the app's own-AI mode too; encrypted, it is the app's .tkbackup file
// (docs/contracts.md 24.4). With a Core profile it is the Core's backup file (/api/cloud/export, /api/cloud/import).
const fs = require('fs');
const path = require('path');
const { CliError, usage, EXIT } = require('../errors');
const { openLocal } = require('../local');
const { loadCloudClient } = require('../local/sync');

const AAD = 'teknik-app-backup';

async function passphrase(ctx, { confirmLength = true } = {}) {
  const p = ctx.env.TEKNIK_BACKUP_PASSPHRASE || await ctx.prompt.secret('Passphrase for the file:', { need: 'a passphrase (set TEKNIK_BACKUP_PASSPHRASE)' });
  if (confirmLength && String(p).length < 8) throw usage('Use a passphrase of at least 8 characters, or leave out --encrypt.');
  return p;
}

// Which side: the own-AI store on this computer, or the Core of a Core profile.
function sideOf(ctx) {
  const profile = ctx.config.active(ctx.flags.profile);
  if (ctx.flags.local || !profile || profile.kind === 'local') return { kind: 'local', profile };
  if (!profile.api_key) throw new CliError(`Profile "${profile.name}" is not signed in. Run \`teknik login\`, or pass --local for this computer's own-AI chats.`, { type: 'not_set_up', exit: EXIT.setup });
  return { kind: 'core', profile };
}

function writeOut(ctx, out, name, bytes) {
  if (out === '-') {
    if (ctx.json) throw usage('--out - writes the file to stdout, which --json needs for itself. Pick one.');
    process.stdout.write(Buffer.from(bytes));
    return '-';
  }
  const file = path.resolve(out || name);
  if (fs.existsSync(file) && !ctx.flags.force) throw usage(`${file} is already there. Pass --force to replace it, or --out <file>.`);
  fs.writeFileSync(file, Buffer.from(bytes), { mode: 0o600 });
  return file;
}

const exportCmd = {
  name: 'export',
  summary: 'Write everything to one portable file (own-AI chats, or your Core\'s backup)',
  usage: 'teknik export [--out <file> | --out -] [--encrypt] [--local] [--force]',
  help: `
With your own AI, the file has your conversations, memories, projects and instructions in the same format as the
app's Settings > Your data, so the app (or \`teknik import\`) can read it anywhere. With a Teknik Core profile it is
the Core's backup file (needs an admin key). --encrypt protects it with a passphrase (asked, or
TEKNIK_BACKUP_PASSPHRASE); everything needed to open it except the passphrase is in the file.`,
  flags: {
    out: { type: 'string', short: 'o', value: 'file', desc: 'where to write it (default: a dated name in this folder; - for stdout)' },
    encrypt: { type: 'boolean', desc: 'protect the file with a passphrase' },
    local: { type: 'boolean', desc: 'export this computer\'s own-AI chats even when the profile is a Core' },
    'include-secrets': { type: 'boolean', desc: 'Core backups: include provider keys (encrypted files only)' },
    force: { type: 'boolean', short: 'f', desc: 'replace a file that is already there' },
  },
  features: ['settings.data'],
  async run(ctx) {
    const side = sideOf(ctx);
    const day = new Date().toISOString().slice(0, 10);
    const pass = ctx.flags.encrypt ? await passphrase(ctx) : '';
    if (side.kind === 'local') {
      const local = await openLocal({ config: ctx.config, profile: side.profile, env: ctx.env, anyProfile: true });
      const data = await local.exportAll();
      let bytes = new TextEncoder().encode(JSON.stringify(data, null, 1));
      let name = `teknik-backup-${day}.json`;
      if (pass) {
        const C = await loadCloudClient();
        bytes = await C.encryptWithPassphrase(pass, bytes, AAD);
        name = `teknik-backup-${day}.tkbackup`;
      }
      const file = writeOut(ctx, ctx.flags.out, name, bytes);
      return { file, kind: 'local', encrypted: !!pass, bytes: bytes.length, conversations: data.conversations.length, memories: data.memories.length, projects: data.projects.length };
    }
    const core = require('../core').forProfile(side.profile, { timeoutMs: 600000 });
    if (ctx.flags['include-secrets'] && !pass) throw usage('--include-secrets needs --encrypt.');
    const r = await core.raw('POST', '/api/cloud/export', { body: { passphrase: pass || undefined, include_secrets: !!ctx.flags['include-secrets'] } });
    if (!r.ok) {
      let msg = `The Core answered ${r.status}`; try { const j = JSON.parse(await r.text()); if (j && j.error) msg = j.error.message || msg; } catch { /* not json */ }
      throw new CliError(msg, { type: r.status === 401 || r.status === 403 ? 'refused' : 'core_error', exit: r.status === 401 || r.status === 403 ? EXIT.refused : EXIT.failed, status: r.status });
    }
    const bytes = new Uint8Array(await r.arrayBuffer());
    const name = r.headers.get('x-teknik-backup-name') || `teknik-core-backup-${day}${pass ? '.tkbackup' : '.json'}`;
    const file = writeOut(ctx, ctx.flags.out, path.basename(name), bytes);
    return { file, kind: 'core', core: side.profile.core, encrypted: !!pass, bytes: bytes.length };
  },
  human(r) {
    if (r.file === '-') return '';
    if (r.kind === 'local') return `Wrote ${r.file}${r.encrypted ? ' (encrypted)' : ''}: ${r.conversations} conversation(s), ${r.memories} memory(ies), ${r.projects} project(s).`;
    return `Wrote ${r.file}${r.encrypted ? ' (encrypted)' : ''}: the backup of ${r.core}.`;
  },
};

const importCmd = {
  name: 'import',
  summary: 'Read a file from teknik export (or the app) back in',
  usage: 'teknik import <file | -> [--local] [--mode merge|replace] [--yes]',
  help: `
With your own AI, conversations from the file replace ones with the same id, memories are added when their text is
new, and instructions are filled only when you have none. With a Teknik Core profile the file is restored into the
Core: merge (default) adds what is missing; replace deletes your data there first and needs --yes. An encrypted
file asks for its passphrase (or TEKNIK_BACKUP_PASSPHRASE).`,
  flags: {
    local: { type: 'boolean', desc: 'import into this computer\'s own-AI chats even when the profile is a Core' },
    mode: { type: 'string', value: 'merge|replace', desc: 'Core: how to restore (default merge)' },
    yes: { type: 'boolean', short: 'y', desc: 'confirm --mode replace' },
  },
  features: ['settings.data'],
  async run(ctx) {
    const src = ctx.args[0];
    if (!src || ctx.args.length > 1) throw usage('teknik import takes one file (or - for stdin).');
    let bytes;
    if (src === '-') { const parts = []; for await (const c of ctx.stdin) parts.push(Buffer.from(c)); bytes = new Uint8Array(Buffer.concat(parts)); }
    else {
      try { bytes = new Uint8Array(fs.readFileSync(src)); } catch (e) { throw usage(`Could not read ${src} (${e.code || e.message}).`); }
    }
    if (!bytes.length) throw usage('That file is empty.');
    const C = await loadCloudClient();
    const encrypted = C.isPassphraseFile(bytes);
    const side = sideOf(ctx);
    if (side.kind === 'local') {
      if (ctx.flags.mode) throw usage('--mode is for restoring into a Teknik Core.');
      let text;
      if (encrypted) {
        try { text = new TextDecoder().decode(await C.decryptWithPassphrase(await passphrase(ctx, { confirmLength: false }), bytes, AAD)); }
        catch (e) { throw new CliError('Could not open the file: wrong passphrase, or not a Teknik own-AI backup.', { type: 'wrong_passphrase' }); }
      } else text = new TextDecoder().decode(bytes);
      let data; try { data = JSON.parse(text); } catch { throw usage('That file is not a Teknik backup.'); }
      const local = await openLocal({ config: ctx.config, profile: side.profile, env: ctx.env, anyProfile: true });
      try { return { kind: 'local', ...(await local.importAll(data)) }; } catch (e) {
        throw usage(data && data.format === 'teknik-core-backup' ? 'That is a Teknik Core backup. Import it with a Core profile (teknik import --profile <core profile>).' : e.message);
      }
    }
    const mode = ctx.flags.mode || 'merge';
    if (!['merge', 'replace'].includes(mode)) throw usage('--mode is merge or replace.');
    if (mode === 'replace' && !ctx.flags.yes) {
      const ok = await ctx.prompt.confirm(`Replace your data on ${side.profile.core} with this file? This deletes what is there first.`, { need: '--yes' });
      if (!ok) throw new CliError('Nothing changed.', { type: 'cancelled', exit: EXIT.failed });
    }
    const core = require('../core').forProfile(side.profile, { timeoutMs: 600000 });
    const headers = core.headers({ 'content-type': 'application/octet-stream' });
    if (encrypted) headers['x-teknik-backup-passphrase'] = encodeURIComponent(await passphrase(ctx, { confirmLength: false }));
    let r;
    try { r = await core.fetch(`${core.base}/api/cloud/import?mode=${mode}&confirm=1`, { method: 'POST', headers, body: bytes }); }
    catch (e) { throw new CliError(`Could not reach the Teknik Core at ${core.base} (${(e.cause && e.cause.code) || e.message}).`, { type: 'unreachable' }); }
    const text = await r.text();
    let j = null; try { j = JSON.parse(text); } catch { /* not json */ }
    if (!r.ok) {
      const refused = r.status === 401 || r.status === 403;
      throw new CliError((j && j.error && j.error.message) || `The Core answered ${r.status}`, { type: (j && j.error && j.error.type) || (refused ? 'refused' : 'core_error'), exit: refused ? EXIT.refused : EXIT.failed, status: r.status });
    }
    return { kind: 'core', core: side.profile.core, ...(j || {}) };
  },
  human(r) {
    if (r.kind === 'local') return `Imported ${r.conversations} conversation(s) and ${r.memories} new memory(ies).`;
    const counts = r.counts ? Object.entries(r.counts).map(([k, v]) => `${v} ${k}`).join(', ') : '';
    return `Restored into ${r.core} (${r.mode || 'merge'})${counts ? `: ${counts}` : ''}.`;
  },
};

module.exports = [exportCmd, importCmd];
