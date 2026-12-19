'use strict';
// Image Studio API. The prompt goes straight to the Engine's image model: no chat model, no rewriting,
// no filtering. Scope: 'files' (images are files).
const images = require('../images');
const audit = require('../audit');
const { json, error, readJson } = require('../http');

function fail(res, e) {
  if (!e.status) throw e;
  return error(res, e.status, e.message, e.type || 'error');
}

function register(router) {
  router.add('GET', '/api/images/info', async (req, res) => json(res, 200, await images.info(req.user.userId)));

  router.add('POST', '/api/images/generate', async (req, res) => {
    let job; try { job = await images.create(req.user, 'generate', await readJson(req)); } catch (e) { return fail(res, e); }
    audit.event(req, 'images.generate', job.id, { n: job.n });
    json(res, 202, { job_id: job.id, ...job });
  });

  router.add('POST', '/api/images/edit', async (req, res) => {
    let job; try { job = await images.create(req.user, 'edit', await readJson(req)); } catch (e) { return fail(res, e); }
    audit.event(req, 'images.edit', job.id, { n: job.n });
    json(res, 202, { job_id: job.id, ...job });
  });

  router.add('GET', '/api/images/jobs/:id', async (req, res, { id }) => {
    const j = images.get(req.user.userId, id);
    if (!j) return error(res, 404, 'job not found (finished jobs are kept for an hour; the images stay in the gallery)', 'not_found');
    json(res, 200, j);
  });

  router.add('DELETE', '/api/images/jobs/:id', async (req, res, { id }) => {
    const j = images.cancel(req.user.userId, id);
    if (!j) return error(res, 404, 'job not found', 'not_found');
    json(res, 200, j);
  });

  router.add('GET', '/api/images', async (req, res, params, url) => {
    json(res, 200, await images.list(req.user.userId, { before: url.searchParams.get('before'), limit: url.searchParams.get('limit') }));
  });

  router.add('GET', '/api/images/:id', async (req, res, { id }) => {
    const img = await images.getImage(req.user.userId, id);
    if (!img) return error(res, 404, 'image not found', 'not_found');
    json(res, 200, img);
  });

  router.add('DELETE', '/api/images/:id', async (req, res, { id }) => {
    const img = await images.remove(req.user.userId, id);
    if (!img) return error(res, 404, 'image not found', 'not_found');
    audit.event(req, 'images.delete', id, {});
    json(res, 200, { deleted: true, id });
  });

  router.add('POST', '/api/images/:id/to-chat', async (req, res, { id }) => {
    const b = await readJson(req);
    let r; try { r = await images.toChat(req.user.userId, id, b.conversation_id); } catch (e) { return fail(res, e); }
    if (!r) return error(res, 404, 'image not found', 'not_found');
    json(res, 200, r);
  });
}

module.exports = { register };
