'use strict';
// /api/engines: manage the models on your Teknik Engines from Core (owner only, scope 'engines').
// Each call becomes an engine_admin frame to that Engine (node/engine/admin.js); destructive ones need
// {confirm:true} and everything is audit-logged. Downloads run as jobs on the Engine: poll .../jobs/:id.
const nodes = require('../nodes');
const audit = require('../audit');
const { json, error, readJson } = require('../http');

const OWNER = () => process.env.TEKNIK_OWNER || 'owner';
const NAME_RE = /^[\w.@-]{1,80}$/;

function engineOr404(req, res, name) {
  if (!req.user || req.user.userName !== OWNER()) { error(res, 403, 'only the owner can manage Engines', 'forbidden'); return null; }
  if (!NAME_RE.test(name)) { error(res, 400, 'bad Engine name', 'invalid_request'); return null; }
  const n = nodes.byName(name);
  if (!n) { error(res, 404, `the Engine "${name}" is not connected`, 'not_found'); return null; }
  if (!n.capabilities.models_admin) { error(res, 409, 'this Engine does not allow remote model management (update it, or it was turned off with "admin": false)', 'not_supported'); return null; }
  return n;
}

async function call(req, res, name, op, args, { auditAction, timeoutS } = {}) {
  const n = engineOr404(req, res, name); if (!n) return;
  if (!n.capabilities.admin_ops.includes(op)) return error(res, 409, `this Engine does not support ${op} yet; update it`, 'not_supported');
  const r = await nodes.admin(n, op, args, timeoutS);
  if (auditAction) audit.event(req, auditAction, `engine:${name}`, { op, id: args.id || args.curated || args.repo || null, role: args.role || null, ok: r.ok });
  if (!r.ok) return error(res, r.code === 'confirm' ? 400 : r.code === 'in_use' ? 409 : 502, r.error || 'the Engine refused', r.code || 'engine_error');
  json(res, 200, r.result);
}

const needConfirm = (b, res) => { if (b.confirm !== true) { error(res, 400, 'this changes the Engine: send confirm:true', 'confirm'); return false; } return true; };

function register(router) {
  router.add('GET', '/api/engines', async (req, res) => {
    if (req.user.userName !== OWNER()) return error(res, 403, 'only the owner can manage Engines', 'forbidden');
    json(res, 200, { data: nodes.list().map((n) => ({ name: n.name, version: n.version, connected_at: n.connected_at, models: n.models, busy: n.busy,
      sandbox: n.capabilities.sandbox, models_admin: !!n.capabilities.models_admin, ops: n.capabilities.admin_ops || [] })) });
  });
  router.add('GET', '/api/engines/:name/models', async (req, res, { name }) => call(req, res, name, 'models.list', {}));
  router.add('GET', '/api/engines/:name/search', async (req, res, { name }, url) => call(req, res, name, 'models.search', { query: url.searchParams.get('q') || '', next: url.searchParams.get('next') || undefined, uncensored: url.searchParams.get('uncensored') === '1' }, { timeoutS: 90 }));
  router.add('GET', '/api/engines/:name/repo', async (req, res, { name }, url) => call(req, res, name, 'models.describe', { repo: url.searchParams.get('repo') || '' }, { timeoutS: 120 }));
  router.add('GET', '/api/engines/:name/jobs/:id', async (req, res, { name, id }) => call(req, res, name, 'jobs.get', { id }));
  router.add('POST', '/api/engines/:name/models/assign', async (req, res, { name }) => {
    const b = await readJson(req); if (!needConfirm(b, res)) return;
    return call(req, res, name, 'models.assign', { id: b.id === null ? null : String(b.id || ''), role: String(b.role || ''), confirm: true }, { auditAction: 'engine.models.assign', timeoutS: 120 });
  });
  router.add('POST', '/api/engines/:name/models/swap', async (req, res, { name }) => {
    const b = await readJson(req); if (!needConfirm(b, res)) return;
    return call(req, res, name, 'models.swap', { a: String(b.a || ''), b: String(b.b || ''), confirm: true }, { auditAction: 'engine.models.swap', timeoutS: 120 });
  });
  router.add('PATCH', '/api/engines/:name/models/:id', async (req, res, { name, id }) => {
    const b = await readJson(req); if (!needConfirm(b, res)) return;
    return call(req, res, name, 'models.edit', { id, name: b.name, tuning: b.tuning || {}, confirm: true }, { auditAction: 'engine.models.edit', timeoutS: 120 });
  });
  // Replace / add: {repo, quant|file} or {curated}, optional role. Returns {job:{id}} to poll.
  router.add('POST', '/api/engines/:name/models', async (req, res, { name }) => {
    const b = await readJson(req); if (!needConfirm(b, res)) return;
    return call(req, res, name, 'models.add', { curated: b.curated, repo: b.repo, quant: b.quant, file: b.file, role: b.role, vision: b.vision, confirm: true }, { auditAction: b.role ? 'engine.models.replace' : 'engine.models.add', timeoutS: 120 });
  });
  router.add('DELETE', '/api/engines/:name/models/:id', async (req, res, { name, id }, url) => {
    const b = await readJson(req).catch(() => ({}));
    if (b.confirm !== true && url.searchParams.get('confirm') !== 'true') return error(res, 400, 'deleting needs confirm:true', 'confirm');
    return call(req, res, name, 'models.delete', { id, force: b.force === true || url.searchParams.get('force') === 'true', confirm: true }, { auditAction: 'engine.models.delete', timeoutS: 120 });
  });
  router.add('POST', '/api/engines/:name/restart', async (req, res, { name }) => {
    const b = await readJson(req); if (!needConfirm(b, res)) return;
    return call(req, res, name, 'engine.apply', { confirm: true }, { auditAction: 'engine.restart', timeoutS: 120 });
  });
}

module.exports = { register };
