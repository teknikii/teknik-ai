'use strict';
// Settings > Backups: back up this Core to Teknik Cloud (end-to-end encrypted) and restore. Contract section 24.4.
const audit = require('../audit');
const cb = require('../cloud-backup');
const { json, error, readJson } = require('../http');

function register(router) {
  router.add('GET', '/api/cloud', async (req, res) => {
    const view = cb.linkView(await cb.getLink(req.user.userId));
    json(res, 200, view);
  });

  // {url?, username, password, passphrase, create?}: sign in (or create the account), unlock with the passphrase.
  router.add('POST', '/api/cloud/link', async (req, res) => {
    const b = await readJson(req);
    const out = await cb.link(req.user.userId, { url: b.url, username: b.username, password: b.password, passphrase: b.passphrase, create: !!b.create, deviceName: String(b.device_name || 'Teknik Core').slice(0, 80) });
    audit.event(req, 'cloud.link', out.username, { url: out.url, created: !!b.create });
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

  router.add('DELETE', '/api/cloud/backups/:id', async (req, res, p) => {
    await cb.deleteBackup(req.user.userId, p.id);
    audit.event(req, 'cloud.backup_delete', p.id, {});
    json(res, 200, { deleted: true });
  });
}

module.exports = { register };
