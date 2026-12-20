'use strict';
// teknik backup: Settings > Backups on a Teknik Core (docs/contracts.md section 24.5, core/api/cloud.js). Backups go
// where the owner chooses, from three equal places with nothing chosen for them: a Teknik Cloud server at any
// address, a WebDAV folder (Nextcloud, a NAS...), or a file they keep. Everything is encrypted with a passphrase that
// never leaves the Core. (Your-own-AI profiles back up with `teknik sync` and `teknik export`.)
const fs = require('fs');
const path = require('path');
const A = require('../admin');
const { usage, CliError, EXIT } = require('../errors');

const ACTIONS = ['status', 'setup', 'now', 'list', 'restore', 'delete', 'export', 'import', 'set', 'unlink'];
const PLACES = [
  { value: 'cloud', label: 'A Teknik Cloud server', hint: 'any address: your own, a friend\'s or a public one; backups every day if you like' },
  { value: 'webdav', label: 'A WebDAV folder', hint: 'Nextcloud, a NAS or any WebDAV server' },
  { value: 'file', label: 'A file you keep', hint: 'download a backup now and restore it later with `teknik backup import`' },
];
const PASS_WARNING = 'The passphrase encrypts every backup before it leaves your Core. Nobody can reset it: if you lose it, the backups cannot be opened. Write it down somewhere safe.';

// Public Teknik Cloud servers the app offers by name (app/js/cloud-servers.js), when this is a checkout that has
// that list. Each is one choice among others, never picked for you.
function publicServers(root = path.join(__dirname, '..', '..', '..')) {
  try {
    const src = fs.readFileSync(path.join(root, 'app', 'js', 'cloud-servers.js'), 'utf8');
    const out = [];
    for (const m of src.matchAll(/\{\s*url:\s*'([^']+)',\s*label:\s*'([^']*)'(?:,\s*note:\s*'([^']*)')?/g)) out.push({ url: m[1], label: m[2], note: m[3] || '' });
    return out;
  } catch { return []; }
}

// Secrets for setup: from prompts, or from stdin with --secrets-stdin (password on the first line, passphrase on the
// second). Never from the command line.
async function setupSecrets(ctx, kind) {
  if (ctx.flags['secrets-stdin']) { const [password, passphrase] = await A.stdinLines(ctx, 2); return { password, passphrase }; }
  const need = '--secrets-stdin (password, then passphrase, one per line)';
  const password = await ctx.prompt.secret(kind === 'webdav' ? 'WebDAV password (or app password):' : 'Teknik Cloud password (at least 10 characters for a new account):', { need });
  ctx.note(PASS_WARNING);
  const passphrase = await ctx.prompt.secret(kind === 'webdav' ? 'Backup passphrase (8+ characters):' : 'Sync passphrase (8+ characters):', { need });
  if (ctx.flags.create || kind === 'webdav') {
    const again = await ctx.prompt.secret('The passphrase again:', { need });
    if (again !== passphrase) throw usage('The two passphrases are not the same. Nothing was changed.');
  }
  return { password, passphrase };
}

async function filePassphrase(ctx, { forImport = false } = {}) {
  if (ctx.flags['passphrase-stdin']) return A.secret(ctx, { stdinFlag: 'passphrase-stdin', question: 'Passphrase:' });
  if (!forImport) ctx.note(PASS_WARNING);
  const p = await ctx.prompt.secret(forImport ? 'The file\'s passphrase:' : 'Passphrase for the file (8+ characters):', { need: '--passphrase-stdin' });
  if (!forImport) {
    if (p.length < 8) throw usage('The passphrase needs at least 8 characters.');
    const again = await ctx.prompt.secret('The passphrase again:', { need: '--passphrase-stdin' });
    if (again !== p) throw usage('The two passphrases are not the same.');
  }
  return p;
}

function modeOf(ctx) {
  const m = ctx.flags.mode;
  if (!m) throw usage('Say how to restore: --mode merge (add what is missing) or --mode replace (delete chats, memories, projects, Crew and schedules here first).');
  if (!['merge', 'replace'].includes(m)) throw usage('--mode is merge or replace');
  return m;
}
const restoreQuestion = (mode) => (mode === 'replace'
  ? 'Replace your chats, memories, projects, Crew and schedules here with the backup?'
  : 'Add what the backup has and this Core does not?');

async function exportFile(ctx, core) {
  const encrypt = ctx.flags.encrypt;
  if (encrypt === undefined && !ctx.flags['passphrase-stdin']) {
    if (!ctx.prompt.interactive) throw usage('Choose --encrypt (a passphrase protects the file) or --no-encrypt (plain JSON anyone with the file can read).');
  }
  let wantEncrypt = encrypt === undefined ? (ctx.flags['passphrase-stdin'] ? true : undefined) : encrypt;
  if (wantEncrypt === undefined) wantEncrypt = await ctx.prompt.choose('Protect the file with a passphrase?', [{ label: 'Yes, encrypt it', value: true }, { label: 'No, plain JSON', value: false }]);
  const body = { include_secrets: !!ctx.flags.secrets, include_files: !!ctx.flags.files };
  if (wantEncrypt) body.passphrase = await filePassphrase(ctx);
  else if (ctx.flags.secrets) ctx.note('Warning: the file is not encrypted and holds your provider keys. Keep it private.');
  const r = await A.bytes(core, 'POST', '/api/cloud/export', { body: Buffer.from(JSON.stringify(body)), type: 'application/json', timeoutMs: 600000, signal: ctx.signal });
  const name = r.headers.get('x-teknik-backup-name') || `teknik-core-backup${wantEncrypt ? '.tkbackup' : '.json'}`;
  const dest = ctx.args[1] ? (fs.existsSync(ctx.args[1]) && fs.statSync(ctx.args[1]).isDirectory() ? path.join(ctx.args[1], name) : ctx.args[1]) : name;
  const file = A.writeFile(dest, r.bytes, { force: ctx.flags.force, mode: 0o600 });
  return { file, bytes: r.bytes.length, encrypted: !!wantEncrypt, include_secrets: body.include_secrets, include_files: body.include_files };
}

const backup = {
  name: 'backup',
  summary: 'Back up and restore your Core: a Teknik Cloud server, a WebDAV folder, or a file',
  usage: 'teknik backup [status|setup|now|list|restore|delete|export|import|set|unlink] ...',
  help: `
  teknik backup                         where backups go, the last one and the schedule
  teknik backup setup                   choose where backups go: a Teknik Cloud server (any address), a WebDAV folder,
                                        or a file you keep. Nothing is chosen for you. For scripts: --to cloud|webdav
                                        --url <address> --username <name> [--create] --secrets-stdin
  teknik backup now                     back up now to the chosen place
  teknik backup list                    the backups there
  teknik backup restore <id> --mode merge|replace     restore one (asks, or --yes)
  teknik backup delete <id>             delete one there
  teknik backup export [file|folder]    a backup file to keep (--encrypt or --no-encrypt, --secrets, --files)
  teknik backup import <file> --mode merge|replace    restore from a file (--passphrase-stdin for encrypted ones)
  teknik backup set [--schedule daily|off] [--secrets on|off] [--files on|off]
  teknik backup unlink                  forget the place (backups already there stay)

Restore modes: merge adds what is missing here; replace deletes this Core's chats, memories, projects, Crew and
schedules first. Not in backups: passwords, API keys of this Core, sessions, two-step sign-in, computers, connector
sign-ins, MCP servers and plugins.`,
  flags: {
    to: { type: 'string', value: 'cloud|webdav|file', desc: 'setup: where backups go' },
    url: { type: 'string', value: 'address', desc: 'setup: the Teknik Cloud server or WebDAV folder address' },
    username: { type: 'string', value: 'name', desc: 'setup: account or WebDAV user name' },
    create: { type: 'boolean', desc: 'setup: make a new account on the Teknik Cloud server' },
    'secrets-stdin': { type: 'boolean', desc: 'setup: read the password and the passphrase from stdin, one per line' },
    'passphrase-stdin': { type: 'boolean', desc: 'export/import: read the file passphrase from stdin' },
    mode: { type: 'string', value: 'merge|replace', desc: 'restore/import: how to restore' },
    encrypt: { type: 'boolean', desc: 'export: protect the file with a passphrase (--no-encrypt for plain JSON)' },
    secrets: { type: 'string', value: 'on|off', desc: 'export: include provider keys (on); set: in scheduled backups' },
    files: { type: 'string', value: 'on|off', desc: 'export: include uploaded files and pictures (on); set: in scheduled backups' },
    schedule: { type: 'string', value: 'daily|off', desc: 'set: back up every day' },
    force: { type: 'boolean', desc: 'export: replace the file if it exists' },
    ...A.YES_FLAG,
  },
  features: ['settings.backups'],
  async run(ctx) {
    const { core } = A.coreFor(ctx, 'Core backups (your own AI backs up with `teknik sync` or `teknik export`)');
    const [act, rest] = A.action(ctx, ACTIONS, 'status');
    const f = ctx.flags;
    const onOff = (v, name) => { if (v === undefined) return undefined; if (v === true || /^(on|yes|true|1)$/i.test(v)) return true; if (/^(off|no|false|0)$/i.test(v)) return false; throw usage(`--${name} is on or off`); };
    if (['export', 'set'].includes(act)) { f.secrets = onOff(f.secrets, 'secrets'); f.files = onOff(f.files, 'files'); }
    switch (act) {
      case 'status': {
        const link = await core.get('/api/cloud');
        if (link.linked) { try { const l = await core.get('/api/cloud/backups'); link.backups = l.data; link.keep = l.keep; link.usage = l.usage; } catch (e) { link.backups_error = e.message; } }
        return link;
      }
      case 'setup': {
        let to = f.to;
        if (to && !PLACES.some((p) => p.value === to)) throw usage('--to is cloud, webdav or file');
        if (!to) {
          if (!ctx.prompt.interactive) throw usage('Choose where backups go: --to cloud, --to webdav or --to file.');
          to = await ctx.prompt.choose('Where should backups go?', PLACES);
        }
        if (to === 'file') {
          if (!ctx.prompt.interactive && f.encrypt === undefined && !f['passphrase-stdin']) return { kind: 'file', next: 'teknik backup export' };
          return { kind: 'file', ...(await exportFile(ctx, core)) };
        }
        let url = f.url;
        if (!url && to === 'cloud') {
          const servers = publicServers();
          if (!ctx.prompt.interactive) throw usage('Pass --url with the Teknik Cloud server address.');
          const pick = await ctx.prompt.choose('Which Teknik Cloud server?', [
            ...servers.map((s) => ({ label: s.label, value: s.url, hint: s.note })),
            { label: 'Another Teknik Cloud server', value: '', hint: 'your own (it is open source) or one a friend runs' },
          ]);
          url = pick || await ctx.prompt.ask('Its address:', { required: true });
        }
        if (!url) url = await ctx.prompt.ask('WebDAV folder address (e.g. https://cloud.example.net/remote.php/dav/files/me/teknik):', { required: true, need: '--url' });
        let create = !!f.create;
        if (to === 'cloud' && f.create === undefined && ctx.prompt.interactive) {
          create = await ctx.prompt.choose('Account on that server?', [{ label: 'Sign in to my account', value: false }, { label: 'Make a new account', value: true }]);
        }
        const username = f.username || await ctx.prompt.ask(to === 'webdav' ? 'WebDAV user name:' : 'Username:', { required: to === 'cloud', need: '--username' });
        const s = await setupSecrets(ctx, to);
        const out = await core.post('/api/cloud/link', { kind: to, url, username, password: s.password, passphrase: s.passphrase, create }, { timeoutMs: 180000 });
        return out;
      }
      case 'now': return core.post('/api/cloud/backups', {}, { timeoutMs: 600000 });
      case 'list': { const r = await core.get('/api/cloud/backups'); return { data: r.data, keep: r.keep, usage: r.usage }; }
      case 'restore': {
        const id = rest[0]; if (!id) throw usage('Say which backup (its id from `teknik backup list`).');
        const mode = modeOf(ctx);
        await A.confirm(ctx, restoreQuestion(mode));
        return core.post(`/api/cloud/backups/${encodeURIComponent(id)}/restore`, { mode, confirm: true }, { timeoutMs: 600000 });
      }
      case 'delete': {
        const id = rest[0]; if (!id) throw usage('Say which backup (its id from `teknik backup list`).');
        await A.confirm(ctx, `Delete backup ${id}?`);
        return core.del(`/api/cloud/backups/${encodeURIComponent(id)}`);
      }
      case 'export': return exportFile(ctx, core);
      case 'import': {
        const file = rest[0]; if (!file) throw usage('Say which backup file to restore.');
        const { bytes } = A.readFile(file);
        const mode = modeOf(ctx);
        const encrypted = bytes.subarray(0, 4).toString('latin1') === 'TKP1';
        const passphrase = encrypted ? await filePassphrase(ctx, { forImport: true }) : '';
        await A.confirm(ctx, restoreQuestion(mode));
        const r = await A.bytes(core, 'POST', `/api/cloud/import?mode=${mode}&confirm=1`, {
          body: bytes, type: 'application/octet-stream', timeoutMs: 600000, signal: ctx.signal,
          headers: passphrase ? { 'x-teknik-backup-passphrase': encodeURIComponent(passphrase) } : {},
        });
        return JSON.parse(r.bytes.toString('utf8'));
      }
      case 'set': {
        const b = {};
        if (f.schedule !== undefined) { if (!['daily', 'off'].includes(f.schedule)) throw usage('--schedule is daily or off'); b.schedule = f.schedule; }
        if (f.secrets !== undefined) b.include_secrets = f.secrets;
        if (f.files !== undefined) b.include_files = f.files;
        if (!Object.keys(b).length) throw usage('Nothing to change: pass --schedule, --secrets or --files.');
        return core.patch('/api/cloud', b);
      }
      case 'unlink': {
        await A.confirm(ctx, 'Stop backing up to this place? (Backups already there stay there.)');
        return core.del('/api/cloud/link');
      }
      default: throw new CliError('unknown action', { exit: EXIT.usage });
    }
  },
  human(r, ctx) {
    const { paint, render } = ctx;
    const act = ctx.args[0] || 'status';
    const where = (l) => `${l.kind === 'webdav' ? 'WebDAV folder' : 'Teknik Cloud server'} ${l.url}${l.username ? ` (${l.username})` : ''}`;
    const list = (data) => (data && data.length ? render.table(data.map((b) => [b.id, A.fmtDate(b.created_at), A.fmtBytes(b.size), b.name || '']), ['id', 'made', 'size', 'name'], paint) : 'No backups there yet.');
    if (act === 'status' || (act === 'setup' && r.linked)) {
      if (!r.linked) return 'Backups are not set up. Choose where they go with `teknik backup setup`, or keep a file with `teknik backup export`.';
      const head = render.kv([['Backups go to', where(r)], ['Schedule', r.schedule === 'daily' ? `every day${r.next_run_at ? ` (next ${A.fmtDate(r.next_run_at)})` : ''}` : 'off (back up with `teknik backup now`)'],
        ['Last backup', `${A.fmtDate(r.last_backup_at)}${r.last_status && r.last_status !== 'ok' ? paint.red(` (${r.last_status})`) : ''}`], ['Running', r.running ? 'yes' : null],
        ['Provider keys', r.include_secrets ? 'included' : 'left out'], ['Files and pictures', r.include_files ? 'included' : 'left out']], paint);
      return act === 'setup' ? `${paint.green('Backups are set up.')}\n${head}` : `${head}${r.backups ? `\n\n${list(r.backups)}` : r.backups_error ? `\n${paint.yellow(r.backups_error)}` : ''}`;
    }
    if (act === 'setup' && r.next) return `To keep a backup file, run \`${r.next}\` (with --encrypt or --no-encrypt).`;
    if (act === 'export' || (act === 'setup' && r.file)) return `Saved ${r.file} (${A.fmtBytes(r.bytes)}, ${r.encrypted ? 'encrypted' : paint.yellow('not encrypted')}).`;
    if (act === 'now') return `Backed up (${A.fmtBytes(r.size)}).`;
    if (act === 'list') return list(r.data);
    if (act === 'restore' || act === 'import') return `Restored (${r.mode}): ${Object.entries(r.counts || {}).filter(([, n]) => n).map(([k, n]) => `${n} ${k.replace(/_/g, ' ')}`).join(', ') || 'nothing new'}.`;
    if (act === 'delete') return 'Deleted.';
    if (act === 'set') return 'Saved.';
    if (act === 'unlink') return 'Backups are no longer sent there.';
    return JSON.stringify(r, null, 2);
  },
};

module.exports = backup;
module.exports.publicServers = publicServers;
module.exports.PLACES = PLACES;
