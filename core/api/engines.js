'use strict';
// /api/engines: manage the models on your Teknik Engines from Core (owner only, scope 'engines').
// Each call becomes an engine_admin frame to that Engine (node/engine/admin.js); destructive ones need
// {confirm:true} and everything is audit-logged. Downloads run as jobs on the Engine: poll .../jobs/:id.
const nodes = require('../nodes');
const audit = require('../audit');
const { json, error, readJson } = require('../http');

const OWNER = () => process.env.TEKNIK_OWNER || 'owner';
const { COMPUTER_NAME: NAME_RE } = require('../computer-name');

function engineOr404(req, res, name) {
  if (!req.user || req.user.userName !== OWNER()) { error(res, 403, 'only the owner can manage computers', 'forbidden'); return null; }
  if (!NAME_RE.test(name)) { error(res, 400, 'bad computer name', 'invalid_request'); return null; }
  const n = nodes.byName(name, { userId: req.user.userId }); // only the owner's own computers (contracts section 31)
  if (!n) { error(res, 404, `the computer "${name}" is not connected`, 'not_found'); return null; }
  if (!n.capabilities.models_admin) { error(res, 409, 'Teknik Core on this computer does not allow remote model management (update it, or it was turned off with "admin": false)', 'not_supported'); return null; }
  return n;
}

async function call(req, res, name, op, args, { auditAction, timeoutS } = {}) {
  const n = engineOr404(req, res, name); if (!n) return;
  if (!n.capabilities.admin_ops.includes(op)) return error(res, 409, `Teknik Core on this computer does not support ${op} yet; update it`, 'not_supported');
  const r = await nodes.admin(n, op, args, timeoutS);
  if (auditAction) audit.event(req, auditAction, `engine:${name}`, { op, id: args.id || args.curated || args.repo || null, role: args.role || null, ok: r.ok });
  if (!r.ok) return error(res, r.code === 'confirm' ? 400 : r.code === 'in_use' ? 409 : 502, r.error || 'the computer refused', r.code || 'engine_error');
  json(res, 200, r.result);
}

const needConfirm = (b, res) => { if (b.confirm !== true) { error(res, 400, 'this changes that computer: send confirm:true', 'confirm'); return false; } return true; };

// Last update request per Engine name, so the app can show "restarting" while that Engine is offline.
const pending = new Map(); // name -> {phase, to, at}
function latestEngineVersion() { try { return require('./system').engineManifest().version; } catch { return null; } }
function cmpVersion(a, b) {
  const p = (v) => String(v || '').split(/[.-]/).map((x) => (/^\d+$/.test(x) ? Number(x) : -1));
  const x = p(a); const y = p(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) { const d = (x[i] ?? 0) - (y[i] ?? 0); if (d) return d > 0 ? 1 : -1; }
  return 0;
}
function engineView(n) {
  const latest = latestEngineVersion();
  const caps = n.capabilities || {}; const ops = caps.admin_ops || [];
  const reported = caps.update || null; const p = pending.get(n.name) || null;
  // A pending "restarting" is replaced by what the Engine reports once it is back.
  // A report that answers the pending request, or is newer than it, wins and clears it.
  if (p && reported && ((reported.to === p.to && reported.phase !== 'swapped') || Date.parse(reported.at || reported.finished_at || 0) > p.t)) pending.delete(n.name);
  const live = pending.get(n.name);
  const lastUpdate = live && Date.now() - live.t < 5 * 60 * 1000 ? { phase: live.phase, to: live.to, from: live.from, at: live.at } : reported;
  return { name: n.name, version: n.version, connected_at: n.connected_at, models: n.models, busy: n.busy, installed: caps.installed || null, local: caps.local === true,
    sandbox: caps.sandbox, models_admin: !!caps.models_admin, ops,
    latest_version: latest, update_available: !!(latest && n.version && cmpVersion(latest, n.version) > 0),
    can_update: ops.includes('engine.update'), last_update: lastUpdate };
}

function register(router) {
  router.add('GET', '/api/engines', async (req, res) => {
    if (req.user.userName !== OWNER()) return error(res, 403, 'only the owner can manage computers', 'forbidden');
    const online = nodes.list({ userId: req.user.userId }).map(engineView); // the owner's own computers, not other users'
    // Engines that are restarting after an update are briefly offline: keep them in the list.
    const away = [...pending.entries()].filter(([name, p]) => !online.some((e) => e.name === name) && Date.now() - p.t < 5 * 60 * 1000)
      .map(([name, p]) => ({ name, offline: true, version: p.from, models: [], ops: [], last_update: { phase: p.phase, to: p.to, from: p.from, at: p.at } }));
    json(res, 200, { data: [...online, ...away], latest_version: latestEngineVersion() });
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
  // ---------- lifecycle: status, updates, model server, autostart, logs, doctor, bench, bug report ----------
  router.add('GET', '/api/engines/:name/status', async (req, res, { name }) => call(req, res, name, 'engine.status', {}, { timeoutS: 30 }));
  router.add('GET', '/api/engines/:name/update', async (req, res, { name }, url) => call(req, res, name, 'engine.update.check', { components: url.searchParams.get('components') !== '0' }, { timeoutS: 90 }));
  router.add('POST', '/api/engines/:name/update', async (req, res, { name }) => {
    const b = await readJson(req); if (!needConfirm(b, res)) return;
    const n = engineOr404(req, res, name); if (!n) return;
    if (!(n.capabilities.admin_ops || []).includes('engine.update')) return error(res, 409, 'Teknik Core on this computer is too old to update from here: run its installer once on that computer', 'too_old');
    const r = await nodes.admin(n, 'engine.update', { confirm: true, force: b.force === true }, 300);
    audit.event(req, 'engine.update', `engine:${name}`, { ok: r.ok, from: n.version, to: r.result && r.result.to, phase: r.result && r.result.phase });
    if (!r.ok) return error(res, r.code === 'busy' ? 409 : r.code === 'not_supported' ? 409 : 502, r.error || 'the computer refused', r.code || 'engine_error');
    if (r.result.phase === 'restarting') pending.set(name, { phase: 'restarting', from: r.result.from, to: r.result.to, at: new Date().toISOString(), t: Date.now() });
    json(res, 200, r.result);
  });
  router.add('POST', '/api/engines/:name/update/rollback', async (req, res, { name }) => {
    const b = await readJson(req); if (!needConfirm(b, res)) return;
    pending.delete(name);
    return call(req, res, name, 'engine.update.rollback', { confirm: true }, { auditAction: 'engine.update.rollback', timeoutS: 60 });
  });
  router.add('POST', '/api/engines/:name/components/update', async (req, res, { name }) => {
    const b = await readJson(req); if (!needConfirm(b, res)) return;
    return call(req, res, name, 'components.update', { name: b.name ? String(b.name) : 'all', confirm: true }, { auditAction: 'engine.components.update', timeoutS: 60 });
  });
  router.add('POST', '/api/engines/:name/components/rollback', async (req, res, { name }) => {
    const b = await readJson(req); if (!needConfirm(b, res)) return;
    return call(req, res, name, 'components.rollback', { name: String(b.name || ''), confirm: true }, { auditAction: 'engine.components.rollback', timeoutS: 120 });
  });
  router.add('POST', '/api/engines/:name/model-server', async (req, res, { name }) => {
    const b = await readJson(req); if (!needConfirm(b, res)) return;
    const action = ['start', 'stop', 'restart'].includes(b.action) ? b.action : null;
    if (!action) return error(res, 400, 'action must be start, stop or restart', 'invalid_request');
    return call(req, res, name, `swap.${action}`, { confirm: true }, { auditAction: `engine.model_server.${action}`, timeoutS: 90 });
  });
  router.add('GET', '/api/engines/:name/autostart', async (req, res, { name }) => call(req, res, name, 'autostart.get', {}));
  router.add('POST', '/api/engines/:name/autostart', async (req, res, { name }) => {
    const b = await readJson(req); if (!needConfirm(b, res)) return;
    return call(req, res, name, 'autostart.set', { on: b.on !== false, confirm: true }, { auditAction: 'engine.autostart', timeoutS: 30 });
  });
  router.add('GET', '/api/engines/:name/logs', async (req, res, { name }, url) => call(req, res, name, 'logs.get', { unit: url.searchParams.get('unit') || 'engine', lines: Number(url.searchParams.get('lines')) || 200 }, { timeoutS: 30 }));
  router.add('GET', '/api/engines/:name/doctor', async (req, res, { name }) => call(req, res, name, 'doctor.run', {}, { timeoutS: 90 }));
  router.add('POST', '/api/engines/:name/doctor/fix', async (req, res, { name }) => {
    const b = await readJson(req); if (!needConfirm(b, res)) return;
    return call(req, res, name, 'doctor.fix', { id: String(b.id || ''), confirm: true }, { auditAction: 'engine.doctor.fix', timeoutS: 120 });
  });
  router.add('GET', '/api/engines/:name/bench', async (req, res, { name }) => call(req, res, name, 'bench.results', {}));
  router.add('POST', '/api/engines/:name/bench', async (req, res, { name }) => {
    const b = await readJson(req); if (!needConfirm(b, res)) return;
    return call(req, res, name, 'bench.run', { roles: Array.isArray(b.roles) ? b.roles.map(String) : undefined, confirm: true }, { auditAction: 'engine.bench', timeoutS: 30 });
  });
  // The bug report comes back as a .tar.gz download (secrets are removed on the Engine before it leaves).
  router.add('POST', '/api/engines/:name/bugreport', async (req, res, { name }) => {
    const n = engineOr404(req, res, name); if (!n) return;
    if (!(n.capabilities.admin_ops || []).includes('bugreport.create')) return error(res, 409, 'Teknik Core on this computer is too old for bug reports: run its installer once on that computer', 'too_old');
    const r = await nodes.admin(n, 'bugreport.create', {}, 120);
    audit.event(req, 'engine.bugreport', `engine:${name}`, { ok: r.ok });
    if (!r.ok) return error(res, 502, r.error || 'the computer refused', r.code || 'engine_error');
    if (!r.result.base64) return error(res, 413, `the report is too big to send (${r.result.size} bytes); it was saved on that computer at ${r.result.file}`, 'too_big');
    const buf = Buffer.from(r.result.base64, 'base64');
    res.writeHead(200, { 'content-type': 'application/gzip', 'content-length': buf.length, 'content-disposition': `attachment; filename="${String(r.result.name).replace(/[^\w.-]/g, '_')}"` });
    res.end(buf);
  });

  router.add('POST', '/api/engines/:name/restart', async (req, res, { name }) => {
    const b = await readJson(req); if (!needConfirm(b, res)) return;
    return call(req, res, name, 'engine.apply', { confirm: true }, { auditAction: 'engine.restart', timeoutS: 120 });
  });
}

module.exports = { register };
