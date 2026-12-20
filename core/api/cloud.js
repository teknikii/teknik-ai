'use strict';
// Settings > Backups: back up this Core, end-to-end encrypted, to the place its owner picks (a Teknik Cloud server
// at any address, or a WebDAV folder), or to a file they download; and restore. Contract section 24.4.
const audit = require('../audit');
const cb = require('../cloud-backup');
const { json, error, readJson, readBody } = require('../http');

function register(router) {
  router.add('GET', '/api/cloud', async (req, res) => {
    const view = cb.linkView(await cb.getLink(req.user.userId));
    json(res, 200, view);
  });

  // {kind: 'cloud'|'webdav', url, username, password, passphrase, create?}. Cloud: sign in (or create the account)
  // and unlock with the passphrase. WebDAV: check the folder (creating it if needed) and unlock its key file.
  router.add('POST', '/api/cloud/link', async (req, res) => {
    const b = await readJson(req);
    const kind = b.kind === 'webdav' ? 'webdav' : 'cloud';
    const out = await cb.link(req.user.userId, { kind, url: b.url, username: b.username, password: b.password, passphrase: b.passphrase, create: !!b.create, deviceName: String(b.device_name || 'Teknik Core').slice(0, 80) });
    audit.event(req, 'cloud.link', out.username, { kind, url: out.url, created: !!b.create });
    json(res, 200, out);
  });

  router.add('DELETE', '/api/cloud/link', async (req, res) => {
    const out = await cb.unlink(req.user.userId);
    audit.event(req, 'cloud.unlink', null, {});
    json(res, 200, out);
  });

  router.add('PATCH', '/api/cloud', async (req, res) => {
    const b = await readJson(req);
    const out = await cb.patchLink(req.user.userId, b);
    audit.event(req, 'cloud.update', null, { include_secrets: out.include_secrets, include_files: out.include_files, schedule: out.schedule });
    json(res, 200, out);
  });

  router.add('GET', '/api/cloud/backups', async (req, res) => json(res, 200, await cb.listBackups(req.user.userId)));

  router.add('POST', '/api/cloud/backups', async (req, res) => {
    const out = await cb.backupNow(req.user.userId, { reason: 'manual' });
    audit.event(req, 'cloud.backup', out && out.id, { size: out && out.size });
    json(res, 201, out);
  });

  // {mode: 'merge'|'replace', confirm: true}. replace deletes this Core's chats, memories, projects, Crew and
  // schedules first; the app asks before sending it.
  router.add('POST', '/api/cloud/backups/:id/restore', async (req, res, p) => {
    const b = await readJson(req);
    if (b.confirm !== true) return error(res, 400, 'Restoring changes your data here. Send confirm: true.', 'confirm_required');
    const mode = b.mode === 'replace' ? 'replace' : 'merge';
    const out = await cb.restoreBackup(req.user.userId, p.id, { mode });
    audit.event(req, 'cloud.restore', p.id, { mode, counts: out.counts });
    json(res, 200, out);
  });

  // A backup file to keep yourself. {passphrase?, include_secrets?, include_files?}: with a passphrase the file is
  // encrypted (.tkbackup), without one it is plain JSON.
  router.add('POST', '/api/cloud/export', async (req, res) => {
    const b = await readJson(req);
    const out = await cb.exportFile(req.user.userId, { passphrase: b.passphrase ? String(b.passphrase) : '', includeSecrets: b.include_secrets === true, includeFiles: b.include_files === true });
    audit.event(req, 'cloud.export', null, { encrypted: !!b.passphrase, include_secrets: b.include_secrets === true, include_files: b.include_files === true });
    res.writeHead(200, { 'content-type': out.type, 'content-length': out.bytes.length, 'content-disposition': `attachment; filename="${out.name}"`, 'cache-control': 'no-store', 'x-teknik-backup-name': out.name });
    res.end(out.bytes);
  });

  // Restore from a file: the raw file is the body; ?mode=merge|replace&confirm=1; an encrypted file's passphrase goes
  // in the x-teknik-backup-passphrase header (URL-encoded), never in the address.
  router.add('POST', '/api/cloud/import', async (req, res, p, url) => {
    if (url.searchParams.get('confirm') !== '1') return error(res, 400, 'Restoring changes your data here. Send confirm=1.', 'confirm_required');
    const mode = url.searchParams.get('mode') === 'replace' ? 'replace' : 'merge';
    let passphrase = '';
    try { passphrase = decodeURIComponent(String(req.headers['x-teknik-backup-passphrase'] || '')); } catch { passphrase = ''; }
    const bytes = await readBody(req);
    const out = await cb.restoreFile(req.user.userId, bytes, { passphrase, mode });
    audit.event(req, 'cloud.import', null, { mode, counts: out.counts });
    json(res, 200, out);
  });

  router.add('DELETE', '/api/cloud/backups/:id', async (req, res, p) => {
    await cb.deleteBackup(req.user.userId, p.id);
    audit.event(req, 'cloud.backup_delete', p.id, {});
    json(res, 200, { deleted: true });
  });
}

module.exports = { register };
